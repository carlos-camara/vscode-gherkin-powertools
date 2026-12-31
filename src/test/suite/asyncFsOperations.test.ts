import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    InvalidExecutionExecutableError,
    clearAllExecutionReservations,
    clearExecutionProbeCaches,
    isDeletedWorkspaceFeatureFile,
    resolveBehaveExecutionDetails
} from '../../execution';
import {
    clearBehaveProjectConfigCache,
    loadBehaveProjectConfigAsync
} from '../../behaveConfig';
import { ConfigurationService } from '../../configuration';
import { BehaveDetector } from '../../onboarding';
import { DiagnosticEngine } from '../../diagnostics';
import {
    BoundedAsyncProbeCache,
    probeFileStat,
    readFileBufferAsync,
    readTextFileAsync,
    resetAsyncFsAdapter,
    setAsyncFsAdapterForTesting
} from '../../utils/asyncFs';

function makeFsError(code: string, message: string): NodeJS.ErrnoException {
    const err = new Error(message) as NodeJS.ErrnoException;
    err.code = code;
    return err;
}

function makeMockConfigService(overrides: Partial<{
    localExecutable: string | undefined;
    executable: string;
    arguments: string[];
}> = {}): ConfigurationService {
    return {
        getConfiguration: () => ({
            behave: {
                stepGlobs: ['**/steps/**/*.py'],
                ignoreGlobs: ['**/node_modules/**', '**/.venv/**', '**/venv/**', '**/env/**', '**/.git/**'],
                additionalArguments: [],
                localExecutable: overrides.localExecutable,
                execution: {
                    executable: overrides.executable ?? 'behave',
                    arguments: overrides.arguments ?? []
                }
            }
        })
    } as unknown as ConfigurationService;
}

suite('Async Filesystem & Non-Blocking Probe Hardening Suite', () => {
    let tmpDir: string;
    let origGetWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder;
    let origGetExtension: typeof vscode.extensions.getExtension;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-async-fs-'));
        origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        origGetExtension = vscode.extensions.getExtension;
        resetAsyncFsAdapter();
        clearAllExecutionReservations();
        clearExecutionProbeCaches();
        clearBehaveProjectConfigCache();
    });

    teardown(() => {
        resetAsyncFsAdapter();
        clearAllExecutionReservations();
        clearExecutionProbeCaches();
        clearBehaveProjectConfigCache();
        (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
        (vscode.extensions as any).getExtension = origGetExtension;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: preserves interpreter & behave.ini precedence while deduplicating repeated async probes', async () => {
        const wsRoot = vscode.Uri.file(path.join(tmpDir, 'ws-normal')).fsPath;
        const dotVenvBin = process.platform === 'win32'
            ? path.join(wsRoot, '.venv', 'Scripts', 'python.exe')
            : path.join(wsRoot, '.venv', 'bin', 'python');
        const secondVenvBin = process.platform === 'win32'
            ? path.join(wsRoot, 'venv', 'Scripts', 'python.exe')
            : path.join(wsRoot, 'venv', 'bin', 'python');
        const featurePath = path.join(wsRoot, 'features', 'login.feature');

        fs.mkdirSync(path.dirname(dotVenvBin), { recursive: true });
        fs.mkdirSync(path.dirname(secondVenvBin), { recursive: true });
        fs.mkdirSync(path.dirname(featurePath), { recursive: true });
        fs.writeFileSync(dotVenvBin, '#!/usr/bin/env python\n', 'utf8');
        fs.writeFileSync(secondVenvBin, '#!/usr/bin/env python\n', 'utf8');
        fs.writeFileSync(featurePath, 'Feature: Login\n  Scenario: Ok\n    Given user\n', 'utf8');
        fs.writeFileSync(path.join(wsRoot, 'behave.ini'), '[behave]\npaths = custom_features\nlang = en\n', 'utf8');
        fs.writeFileSync(path.join(wsRoot, 'pyproject.toml'), '[tool.behave]\npaths = ["ignored_toml"]\n', 'utf8');
        fs.writeFileSync(path.join(wsRoot, 'requirements.txt'), 'behave==1.2.6\n', 'utf8');

        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'ws-normal', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;
        (vscode.extensions as any).getExtension = () => undefined;

        const statCalls: string[] = [];
        const readCalls: string[] = [];
        setAsyncFsAdapterForTesting({
            stat: async (p: string) => {
                statCalls.push(p);
                return fs.promises.stat(p);
            },
            readFileBuffer: (p: string) => fs.promises.readFile(p),
            readFileUtf8: async (p: string) => {
                readCalls.push(p);
                return fs.promises.readFile(p, 'utf8');
            }
        });

        const cfgSvc = makeMockConfigService();
        const featureUri = vscode.Uri.file(featurePath);

        // 5 concurrent + 2 sequential calls must coalesce and reuse the cached .venv probe
        const concurrent = await Promise.all([
            resolveBehaveExecutionDetails(featureUri, undefined, cfgSvc),
            resolveBehaveExecutionDetails(featureUri, undefined, cfgSvc),
            resolveBehaveExecutionDetails(featureUri, undefined, cfgSvc),
            resolveBehaveExecutionDetails(featureUri, undefined, cfgSvc),
            resolveBehaveExecutionDetails(featureUri, undefined, cfgSvc)
        ]);
        const seq1 = await resolveBehaveExecutionDetails(featureUri, undefined, cfgSvc);
        const seq2 = await resolveBehaveExecutionDetails(featureUri, undefined, cfgSvc);

        for (const res of [...concurrent, seq1, seq2]) {
            assert.strictEqual(res?.source, 'localVenv');
            assert.strictEqual(res?.executable, dotVenvBin, 'Must preserve .venv > venv precedence');
            assert.deepStrictEqual(res?.args.slice(0, 2), ['-m', 'behave']);
        }
        assert.strictEqual(statCalls.length, 1, `Expected 1 coalesced/cached stat probe for .venv hit, got ${statCalls.length}`);

        // behave.ini > pyproject.toml precedence with coalesced async probe cache
        const [cfg1, cfg2, cfg3] = await Promise.all([
            loadBehaveProjectConfigAsync(wsRoot),
            loadBehaveProjectConfigAsync(wsRoot),
            loadBehaveProjectConfigAsync(wsRoot)
        ]);
        assert.deepStrictEqual(cfg1?.paths, ['custom_features']);
        assert.strictEqual(cfg2?.sourceFile, cfg1?.sourceFile);
        assert.strictEqual(cfg3?.sourceFile, cfg1?.sourceFile);
        assert.strictEqual(readCalls.length, 1, `Expected 1 coalesced read for behave.ini, got ${readCalls.length}`);

        // Async BehaveDetector detects manifest without sync calls
        const detection = await BehaveDetector.detectBehaveUsage(wsFolder.uri);
        assert.strictEqual(detection.isBehaveProject, true);
        assert.strictEqual(detection.hasManifest, true);
    });

    test('Remote and slow filesystems: remote URIs skip local fs probes and slow local probes do not block the event loop', async () => {
        const remoteRoot = vscode.Uri.parse('vscode-remote://ssh-remote+devbox/home/dev/project');
        const remoteFeature = vscode.Uri.parse('vscode-remote://ssh-remote+devbox/home/dev/project/features/a.feature');
        const remoteFolder: vscode.WorkspaceFolder = { uri: remoteRoot, name: 'remote-project', index: 0 };

        (vscode.workspace as any).getWorkspaceFolder = () => remoteFolder;
        (vscode.extensions as any).getExtension = () => undefined;

        let localStatCount = 0;
        setAsyncFsAdapterForTesting({
            stat: async () => {
                localStatCount++;
                throw makeFsError('ENOENT', 'Should never be called for remote URI');
            },
            readFileBuffer: async () => {
                throw makeFsError('ENOENT', 'Should never be called for remote URI');
            },
            readFileUtf8: async () => {
                throw makeFsError('ENOENT', 'Should never be called for remote URI');
            }
        });

        // Remote explicit executable is preserved without local fs.stat probes
        const remoteExplicit = await resolveBehaveExecutionDetails(
            remoteFeature,
            undefined,
            makeMockConfigService({ localExecutable: '/opt/remote-venv/bin/python' })
        );
        assert.strictEqual(remoteExplicit?.executable, '/opt/remote-venv/bin/python');
        assert.strictEqual(remoteExplicit?.source, 'localExecutable');
        assert.strictEqual(localStatCount, 0, 'Remote explicit executable must trigger 0 local fs probes');

        // Remote fallback skips local .venv probing and falls back cleanly to behave
        const remoteFallback = await resolveBehaveExecutionDetails(remoteFeature, undefined, makeMockConfigService());
        assert.strictEqual(remoteFallback?.executable, 'behave');
        assert.strictEqual(remoteFallback?.source, 'pathFallback');
        assert.strictEqual(localStatCount, 0, 'Remote venv fallback must trigger 0 local fs probes');

        // Remote feature deletion check skips local fs probes
        assert.strictEqual(await isDeletedWorkspaceFeatureFile(remoteFeature, remoteFolder), false);
        assert.strictEqual(localStatCount, 0);

        // Slow local filesystem (35ms per async stat): event loop stays responsive and concurrent probes coalesce
        const slowRoot = vscode.Uri.file(path.join(tmpDir, 'ws-slow')).fsPath;
        const slowVenv = process.platform === 'win32'
            ? path.join(slowRoot, '.venv', 'Scripts', 'python.exe')
            : path.join(slowRoot, '.venv', 'bin', 'python');
        const slowFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(slowRoot), name: 'ws-slow', index: 0 };
        const slowFeature = vscode.Uri.file(path.join(slowRoot, 'features', 'slow.feature'));
        (vscode.workspace as any).getWorkspaceFolder = () => slowFolder;

        let slowStatCalls = 0;
        let releaseSlowStat: (() => void) | undefined;
        let markSlowStatStarted: (() => void) | undefined;
        const slowStatStarted = new Promise<void>(resolve => {
            markSlowStatStarted = resolve;
        });
        setAsyncFsAdapterForTesting({
            stat: async (p: string) => {
                slowStatCalls++;
                markSlowStatStarted?.();
                await new Promise<void>(done => {
                    releaseSlowStat = done;
                });
                if (p === slowVenv) {
                    return { isDirectory: () => false, size: 128, mtimeMs: Date.now() };
                }
                throw makeFsError('ENOENT', `ENOENT: ${p}`);
            },
            readFileBuffer: (p: string) => fs.promises.readFile(p),
            readFileUtf8: (p: string) => fs.promises.readFile(p, 'utf8')
        });

        let timerTicksDuringProbe = 0;
        let ticker: NodeJS.Timeout | undefined;
        try {
            const pendingResults = Promise.all([
                resolveBehaveExecutionDetails(slowFeature, undefined, makeMockConfigService()),
                resolveBehaveExecutionDetails(slowFeature, undefined, makeMockConfigService()),
                resolveBehaveExecutionDetails(slowFeature, undefined, makeMockConfigService()),
                resolveBehaveExecutionDetails(slowFeature, undefined, makeMockConfigService())
            ]);
            await slowStatStarted;
            ticker = setInterval(() => {
                timerTicksDuringProbe++;
                if (timerTicksDuringProbe >= 2) {
                    releaseSlowStat?.();
                }
            }, 5);
            const results = await pendingResults;
            for (const r of results) {
                assert.strictEqual(r?.executable, slowVenv);
                assert.strictEqual(r?.source, 'localVenv');
            }
        } finally {
            if (ticker) {
                clearInterval(ticker);
            }
            releaseSlowStat?.();
        }

        assert.strictEqual(slowStatCalls, 1, `Concurrent probes on slow FS must coalesce to 1 call, got ${slowStatCalls}`);
        assert.ok(timerTicksDuringProbe >= 2, `Event loop must stay responsive during slow async probe (ticks=${timerTicksDuringProbe})`);
    });

    test('Missing paths and directory paths preserve explicit error distinctions without silent fallback', async () => {
        const wsRoot = path.join(tmpDir, 'ws-missing');
        fs.mkdirSync(wsRoot, { recursive: true });
        const existingDir = path.join(wsRoot, 'not-a-binary');
        fs.mkdirSync(existingDir, { recursive: true });
        const missingBin = path.join(wsRoot, 'missing', 'python');
        const missingFeature = vscode.Uri.file(path.join(wsRoot, 'features', 'gone.feature'));
        const existingFeaturePath = path.join(wsRoot, 'features', 'present.feature');
        fs.mkdirSync(path.dirname(existingFeaturePath), { recursive: true });
        fs.writeFileSync(existingFeaturePath, 'Feature: Present\n', 'utf8');

        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'ws-missing', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;

        // 1. Missing explicit executable -> explicit InvalidExecutionExecutableError ("does not exist")
        await assert.rejects(
            () => resolveBehaveExecutionDetails(
                vscode.Uri.file(existingFeaturePath),
                undefined,
                makeMockConfigService({ localExecutable: missingBin })
            ),
            (err: unknown) =>
                err instanceof InvalidExecutionExecutableError &&
                err.source === 'localExecutable' &&
                err.message.includes('does not exist')
        );

        // 2. Directory passed as executable -> explicit directory error
        await assert.rejects(
            () => resolveBehaveExecutionDetails(
                vscode.Uri.file(existingFeaturePath),
                undefined,
                makeMockConfigService({ executable: existingDir, arguments: ['-m', 'behave'] })
            ),
            (err: unknown) =>
                err instanceof InvalidExecutionExecutableError &&
                err.source === 'behaveExecution' &&
                err.message.includes('points to a directory')
        );

        // 3. isDeletedWorkspaceFeatureFile distinguishes missing vs existing accurately
        assert.strictEqual(await isDeletedWorkspaceFeatureFile(missingFeature, wsFolder), true);
        assert.strictEqual(await isDeletedWorkspaceFeatureFile(vscode.Uri.file(existingFeaturePath), wsFolder), false);

        // 4. Low-level helpers classify ENOENT cleanly
        const statMissing = await probeFileStat(missingBin);
        assert.strictEqual(statMissing.kind, 'missing');
        const readMissing = await readTextFileAsync(missingBin);
        assert.strictEqual(readMissing.ok, false);
        if (!readMissing.ok) {
            assert.strictEqual(readMissing.kind, 'missing');
        }
        const bufMissing = await readFileBufferAsync(missingBin);
        assert.strictEqual(bufMissing.ok, false);
        if (!bufMissing.ok) {
            assert.strictEqual(bufMissing.kind, 'missing');
        }
    });

    test('Permissions (EACCES/EPERM) and transient I/O errors are distinguished cleanly and leave consistent state', async () => {
        const wsRoot = vscode.Uri.file(path.join(tmpDir, 'ws-perms')).fsPath;
        const lockedBin = path.join(wsRoot, 'locked-python');
        const lockedFeature = vscode.Uri.file(path.join(wsRoot, 'features', 'locked.feature'));
        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'ws-perms', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;
        (vscode.extensions as any).getExtension = () => undefined;

        setAsyncFsAdapterForTesting({
            stat: async (p: string) => {
                if (p === wsRoot) {
                    return { isDirectory: () => true, size: 0, mtimeMs: Date.now() };
                }
                if (p === lockedBin || p === lockedFeature.fsPath) {
                    throw makeFsError('EACCES', `EACCES: permission denied, stat '${p}'`);
                }
                throw makeFsError('ENOENT', `ENOENT: '${p}'`);
            },
            readFileBuffer: async (p: string) => {
                throw makeFsError('EACCES', `EACCES: permission denied, open '${p}'`);
            },
            readFileUtf8: async (p: string) => {
                if (p.endsWith('.gherkin-powertoolsrc.json')) {
                    throw makeFsError('EACCES', `EACCES: permission denied, open '${p}'`);
                }
                throw makeFsError('ENOENT', `ENOENT: '${p}'`);
            }
        });

        // 1. Permission-denied explicit executable throws distinct permission message (not "does not exist")
        await assert.rejects(
            () => resolveBehaveExecutionDetails(
                lockedFeature,
                undefined,
                makeMockConfigService({ localExecutable: lockedBin })
            ),
            (err: unknown) =>
                err instanceof InvalidExecutionExecutableError &&
                err.message.includes('insufficient permissions (EACCES)') &&
                !err.message.includes('does not exist')
        );

        // 2. Permission-denied feature file is NOT misclassified as deleted
        assert.strictEqual(await isDeletedWorkspaceFeatureFile(lockedFeature, wsFolder), false);

        // 3. DiagnosticEngine reports permission denial cleanly instead of "Not present"
        const origFolders = vscode.workspace.workspaceFolders;
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            value: [wsFolder],
            configurable: true
        });
        try {
            const diag = new DiagnosticEngine();
            const report = await diag.collectDiagnostics();
            assert.strictEqual(report.projectConfigStatus, 'Present & Unreadable (EACCES)');
        } finally {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', {
                value: origFolders,
                configurable: true
            });
        }

        // 4. Transient ETIMEDOUT during venv probe must NOT poison cache; next call recovers cleanly
        clearExecutionProbeCaches();
        const recoveryVenv = process.platform === 'win32'
            ? path.join(wsRoot, '.venv', 'Scripts', 'python.exe')
            : path.join(wsRoot, '.venv', 'bin', 'python');
        let attempt = 0;
        setAsyncFsAdapterForTesting({
            stat: async (p: string) => {
                attempt++;
                if (attempt <= 6) {
                    throw makeFsError('ETIMEDOUT', 'Network share temporarily timed out');
                }
                if (p === recoveryVenv) {
                    return { isDirectory: () => false, size: 64, mtimeMs: Date.now() };
                }
                throw makeFsError('ENOENT', `ENOENT: ${p}`);
            },
            readFileBuffer: (p: string) => fs.promises.readFile(p),
            readFileUtf8: (p: string) => fs.promises.readFile(p, 'utf8')
        });

        const degraded = await resolveBehaveExecutionDetails(lockedFeature, undefined, makeMockConfigService());
        assert.strictEqual(degraded?.source, 'pathFallback', 'Transient stat error should fall back cleanly to PATH');

        const recovered = await resolveBehaveExecutionDetails(lockedFeature, undefined, makeMockConfigService());
        assert.strictEqual(recovered?.source, 'localVenv', 'Transient error must not poison cache; next call must recover .venv');
        assert.strictEqual(recovered?.executable, recoveryVenv);

        // 5. BoundedAsyncProbeCache enforces maxEntries and cleans inFlight on rejection
        const cache = new BoundedAsyncProbeCache<string>(5_000, 2);
        await assert.rejects(
            () => cache.getOrProbe('fail-key', async () => { throw new Error('boom'); }),
            /boom/
        );
        assert.strictEqual(cache.getStats().inFlightCount, 0, 'Rejected probe must never strand inFlight entry');
        assert.strictEqual(cache.getStats().size, 0, 'Rejected probe must never pollute cache');

        await cache.getOrProbe('k1', async () => 'v1');
        await cache.getOrProbe('k2', async () => 'v2');
        await cache.getOrProbe('k3', async () => 'v3');
        assert.strictEqual(cache.getStats().size, 2, 'Cache must enforce maxEntries bound');
        assert.strictEqual(cache.getCached('k1').hit, false, 'Oldest entry must be evicted FIFO');
        assert.strictEqual(cache.getCached('k3').hit, true);
    });
});
