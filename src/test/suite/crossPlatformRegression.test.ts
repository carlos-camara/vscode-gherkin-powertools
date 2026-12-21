import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import {
    ProcessFailureDiagnostic,
    activeExecutions,
    clearAllExecutionReservations,
    clearMemoryArgs,
    formatArgsVectorForPrompt,
    parseArgsStringToVector,
    runBehaveForTestRun
} from '../../execution';
import { BEHAVE_CAPABILITIES, BehaveEventNormalizer } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { GherkinFormattingEditProvider } from '../../formatter';
import { parseGherkin } from '../../parser';
import { SuppressionEngine } from '../../suppressions';
import { isCrossPlatformPathMismatch } from '../../utils/remoteEnvironment';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import {
    areResourcesEqual,
    canonicalizeResourceUri,
    clearCaseSensitivityCache,
    getRelativePathWithinRoot,
    isCanonicalUriUnderRoot,
    isResourceUriCaseSensitive,
    probeFilesystemCaseSensitivity
} from '../../utils/uriCanonicalizer';

function createMockTextDocument(
    uri: vscode.Uri,
    content: string,
    eol: vscode.EndOfLine
): vscode.TextDocument {
    const lines = content.split(/\r?\n/);
    return {
        uri,
        fileName: uri.fsPath,
        languageId: 'feature',
        version: 1,
        isDirty: false,
        isUntitled: false,
        isClosed: false,
        eol,
        lineCount: lines.length,
        getText: (range?: vscode.Range) => {
            if (!range) {
                return content;
            }
            const sep = eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
            const slice = lines.slice(range.start.line, range.end.line + 1);
            if (slice.length === 0) {
                return '';
            }
            if (slice.length === 1) {
                return slice[0].slice(range.start.character, range.end.character);
            }
            slice[0] = slice[0].slice(range.start.character);
            slice[slice.length - 1] = slice[slice.length - 1].slice(0, range.end.character);
            return slice.join(sep);
        },
        lineAt: (lineOrPos: number | vscode.Position) => {
            const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const text = lines[idx] ?? '';
            const firstNonWs = text.search(/\S/);
            return {
                lineNumber: idx,
                text,
                range: new vscode.Range(idx, 0, idx, text.length),
                rangeIncludingLineBreak: new vscode.Range(idx, 0, idx, text.length),
                firstNonWhitespaceCharacterIndex: firstNonWs === -1 ? text.length : firstNonWs,
                isEmptyOrWhitespace: text.trim().length === 0
            };
        },
        positionAt: (offset: number) => {
            let remaining = Math.max(0, offset);
            const eolLen = eol === vscode.EndOfLine.CRLF ? 2 : 1;
            for (let i = 0; i < lines.length; i++) {
                if (remaining <= lines[i].length) {
                    return new vscode.Position(i, remaining);
                }
                remaining -= lines[i].length + eolLen;
            }
            const last = Math.max(0, lines.length - 1);
            return new vscode.Position(last, (lines[last] ?? '').length);
        }
    } as unknown as vscode.TextDocument;
}

function applyTextEdits(original: string, edits: vscode.TextEdit[], eol: vscode.EndOfLine): string {
    if (edits.length === 0) {
        return original;
    }
    const sep = eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const lines = original.split(/\r?\n/);
    const sorted = [...edits].sort((a, b) =>
        b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character
    );
    let result = original;
    for (const edit of sorted) {
        const lineOffsets: number[] = [];
        let acc = 0;
        for (let i = 0; i < lines.length; i++) {
            lineOffsets.push(acc);
            acc += lines[i].length + sep.length;
        }
        const startOffset = (lineOffsets[edit.range.start.line] ?? result.length) + edit.range.start.character;
        const endOffset = (lineOffsets[edit.range.end.line] ?? result.length) + edit.range.end.character;
        result = result.slice(0, startOffset) + edit.newText + result.slice(endOffset);
    }
    return result;
}

suite('Cross-Platform Regression Test Suite (ARC-004, SEC-005)', () => {
    let tempRoot: string;
    let echoArgvScript: string;
    let originalWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder;
    let originalAsRelativePath: typeof vscode.workspace.asRelativePath;
    let originalShowErrorMessage: typeof vscode.window.showErrorMessage;

    setup(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-xplat-'));
        echoArgvScript = path.join(tempRoot, 'echo_argv.js');
        fs.writeFileSync(
            echoArgvScript,
            'process.stdout.write("XPLAT_ARGV:" + JSON.stringify(process.argv.slice(2)) + "\\n");\n',
            'utf8'
        );

        originalWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        originalAsRelativePath = vscode.workspace.asRelativePath;
        originalShowErrorMessage = vscode.window.showErrorMessage;
        (vscode.window as unknown as { showErrorMessage: () => Promise<undefined> }).showErrorMessage = async () => undefined;

        clearCaseSensitivityCache();
        clearAllExecutionReservations();
        clearMemoryArgs();
    });

    teardown(() => {
        (vscode.workspace as unknown as { getWorkspaceFolder: typeof originalWorkspaceFolder }).getWorkspaceFolder = originalWorkspaceFolder;
        (vscode.workspace as unknown as { asRelativePath: typeof originalAsRelativePath }).asRelativePath = originalAsRelativePath;
        (vscode.window as unknown as { showErrorMessage: typeof originalShowErrorMessage }).showErrorMessage = originalShowErrorMessage;
        clearCaseSensitivityCache();
        clearAllExecutionReservations();
        clearMemoryArgs();
        try {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } catch {
            // Best-effort temp directory cleanup
        }
    });

    test('Normal success case: real host OS Unicode path, CRLF formatting, cp.spawn argv delivery, and Inspector normalization succeed end-to-end', async () => {
        const unicodeDir = path.join(tempRoot, 'features', 'módulo café 日本語');
        fs.mkdirSync(unicodeDir, { recursive: true });
        const unicodeFeature = path.join(unicodeDir, 'acceso usuario.feature');
        const crlfFeatureText = [
            'Feature: Acceso Internacional',
            '  Scenario: Usuario con acentos',
            '  Given   un usuario "José" en "東京"',
            '    | clave   | valor |',
            '    | región | café  |',
            '  Then accede correctamente',
            ''
        ].join('\r\n');
        fs.writeFileSync(unicodeFeature, crlfFeatureText, 'utf8');

        const rootUri = vscode.Uri.file(tempRoot);
        const featureUri = vscode.Uri.file(unicodeFeature);

        // 1. Canonical resource identity & relative path on the real host OS
        assert.strictEqual(ResourceIdentity.isUriUnderRoot(featureUri, rootUri), true);
        assert.strictEqual(
            ResourceIdentity.getRelativePath(featureUri, rootUri),
            'features/módulo café 日本語/acceso usuario.feature'
        );
        assert.strictEqual(
            ResourceIdentity.areEqual(featureUri, unicodeFeature),
            true,
            'vscode.Uri.file and raw host filesystem path must canonicalize identically for Unicode paths'
        );

        // 2. Formatter preserves CRLF EOL cleanly on Unicode feature text
        const configService = {
            getConfiguration: () => ({
                formatter: { enabled: true },
                indentation: { steps: 4 },
                tables: { alignToKeyword: true },
                tags: { format: 'wrap', sort: 'preserve' },
                emptyLines: { betweenScenarios: 1 },
                behave: {
                    execution: { executable: process.execPath, arguments: [echoArgvScript] },
                    additionalArguments: ['--tags=@café', '-D', 'greeting=hola "mundo" 日本語']
                }
            })
        } as unknown as ConfigurationService;

        const formatter = new GherkinFormattingEditProvider(configService);
        const crlfDoc = createMockTextDocument(featureUri, crlfFeatureText, vscode.EndOfLine.CRLF);
        const tokenSource = new vscode.CancellationTokenSource();
        try {
            const edits = await formatter.provideDocumentFormattingEdits(
                crlfDoc,
                { tabSize: 2, insertSpaces: true },
                tokenSource.token
            );
            assert.strictEqual(edits.length, 1);
            const formatted = applyTextEdits(crlfFeatureText, edits, vscode.EndOfLine.CRLF);
            assert.ok(formatted.includes('\r\n'), 'Formatted CRLF document must retain CRLF line endings');
            assert.strictEqual(formatted.replace(/\r\n/g, '').includes('\n'), false, 'CRLF output must not contain bare LF');
            assert.ok(formatted.includes('café') && formatted.includes('東京'), 'Unicode cells must remain intact');

            // 3. Real process execution delivers quoted Unicode args & Unicode relative path unchanged
            (vscode.workspace as unknown as { getWorkspaceFolder: () => vscode.WorkspaceFolder }).getWorkspaceFolder = () => ({
                uri: rootUri,
                name: 'xplat-root',
                index: 0
            });
            (vscode.workspace as unknown as { asRelativePath: (u: vscode.Uri) => string }).asRelativePath = (u: vscode.Uri) =>
                path.relative(tempRoot, u.fsPath).replace(/\\/g, '/');

            let output = '';
            const diagnostics: ProcessFailureDiagnostic[] = [];
            const exitCode = await runBehaveForTestRun(
                featureUri,
                2,
                configService,
                chunk => { output += chunk; },
                tokenSource.token,
                undefined,
                undefined,
                diag => diagnostics.push(diag)
            );
            assert.strictEqual(exitCode, 0, `Expected exit 0, got ${exitCode}. Output: ${output}`);
            assert.strictEqual(diagnostics.length, 0);
            assert.strictEqual(activeExecutions.size, 0);

            const argvLine = output.split(/\r?\n/).find(l => l.startsWith('XPLAT_ARGV:'));
            assert.ok(argvLine, `Expected XPLAT_ARGV line in output: ${output}`);
            const argv = JSON.parse(argvLine.slice('XPLAT_ARGV:'.length)) as string[];
            assert.ok(argv.includes('--tags=@café'));
            assert.ok(argv.includes('greeting=hola "mundo" 日本語'));
            assert.ok(argv.includes('./features/módulo café 日本語/acceso usuario.feature:2'));

            // 4. ExecutionResultStore & BehaveEventNormalizer handle the Unicode feature URI cleanly
            const store = new ExecutionResultStore();
            try {
                const runId = 'xplat-norm-1';
                store.applyEvent({
                    type: 'run_started',
                    runId,
                    name: 'Cross-Platform Baseline',
                    framework: 'Behave',
                    mode: 'run',
                    workspaceId: ResourceIdentity.getCanonicalUriString(rootUri),
                    capabilities: BEHAVE_CAPABILITIES,
                    totalSelected: 1,
                    timestamp: 1700060000000
                });
                const normalizer = new BehaveEventNormalizer(runId, rootUri);
                const scenarioKey = `${ResourceIdentity.getCanonicalUriString(featureUri)}:2`;
                const evs = normalizer.normalize(
                    {
                        event: 'feature',
                        data: { name: 'Acceso Internacional', filename: 'features/módulo café 日本語/acceso usuario.feature' }
                    },
                    () => ({
                        id: scenarioKey,
                        scenarioId: scenarioKey,
                        scenarioName: 'Usuario con acentos',
                        featureId: `${ResourceIdentity.getCanonicalUriString(featureUri)}#feature`,
                        featureName: 'Acceso Internacional',
                        featureUri: featureUri.toString(),
                        line: 2,
                        isOutlineExample: false
                    })
                );
                assert.strictEqual(Array.isArray(evs), true);
                store.applyEvent({
                    type: 'scenario_started',
                    runId,
                    scenarioId: `${ResourceIdentity.getCanonicalUriString(featureUri)}:2`,
                    testItemId: `${ResourceIdentity.getCanonicalUriString(featureUri)}:2`,
                    featureId: `${ResourceIdentity.getCanonicalUriString(featureUri)}#feature`,
                    featureName: 'Acceso Internacional',
                    featureUri: featureUri.toString(),
                    scenarioName: 'Usuario con acentos',
                    isOutlineExample: false,
                    line: 2,
                    timestamp: 1700060000010
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: `${ResourceIdentity.getCanonicalUriString(featureUri)}:2`,
                    status: 'passed',
                    durationMs: 12,
                    endTime: 1700060000022
                });
                store.applyEvent({ type: 'run_finished', runId, timestamp: 1700060000030 });

                const snap = buildInspectorSnapshot(store);
                assert.strictEqual(snap.selectedRun?.status, 'passed');
                assert.strictEqual(snap.selectedRun?.scenarios.length, 1);
                assert.strictEqual(snap.selectedRun?.scenarios[0].featureUri, featureUri.toString());
            } finally {
                store.dispose();
            }
        } finally {
            tokenSource.dispose();
        }
    });

    test('Windows drive letters, backslashes, UNC hosts, and Unicode case folding normalize consistently without cross-drive collisions', () => {
        const winOpts = { platform: 'win32' as NodeJS.Platform };

        const winUnicodeVariants = [
            'C:\\Proyectos\\Café\\Login 日本語.feature',
            'c:/proyectos/café/login 日本語.feature',
            'C:\\PROYECTOS\\CAFÉ\\LOGIN 日本語.FEATURE',
            'file:///C:/Proyectos/Café/Login%20日本語.feature',
            'file:///C%3A/Proyectos/Caf%C3%A9/Login%20%E6%97%A5%E6%9C%AC%E8%AA%9E.feature',
            'file:///c%3a/PROYECTOS/CAF%C3%89/Other/../LOGIN%20%E6%97%A5%E6%9C%AC%E8%AA%9E.FEATURE'
        ];
        const expectedWin = 'file:///c%3A/proyectos/caf%C3%A9/login%20%E6%97%A5%E6%9C%AC%E8%AA%9E.feature';

        for (const variant of winUnicodeVariants) {
            assert.strictEqual(
                canonicalizeResourceUri(variant, winOpts),
                expectedWin,
                `Windows variant "${variant}" must canonicalize to "${expectedWin}"`
            );
        }

        // Distinct drives must never collide
        const driveD = canonicalizeResourceUri('D:\\Proyectos\\Café\\Login 日本語.feature', winOpts);
        assert.strictEqual(driveD, 'file:///d%3A/proyectos/caf%C3%A9/login%20%E6%97%A5%E6%9C%AC%E8%AA%9E.feature');
        assert.notStrictEqual(driveD, expectedWin);

        // Relative path under root preserves original case and handles Unicode case-folding byte-length shifts (Turkish İ)
        assert.strictEqual(
            getRelativePathWithinRoot(
                'file:///C:/%C4%B0stanbul/Features/Login%20Caf%C3%A9.feature',
                'file:///c:/i%CC%87stanbul',
                winOpts
            ),
            'Features/Login Café.feature'
        );
        assert.strictEqual(
            getRelativePathWithinRoot('file:///C:/Features/Login.feature', 'file:///c:/', winOpts),
            'Features/Login.feature'
        );

        // UNC hosts unify case-insensitively on Windows while keeping distinct hosts isolated
        assert.strictEqual(
            areResourcesEqual('\\\\BuildSrv\\QA\\Café.feature', 'file://buildsrv/qa/CAF%C3%89.feature', winOpts),
            true
        );
        assert.strictEqual(
            areResourcesEqual('\\\\BuildSrv\\QA\\Café.feature', '\\\\OtherSrv\\QA\\Café.feature', winOpts),
            false
        );

        // Windows drive executable path is flagged as a mismatch on POSIX/WSL targets
        assert.strictEqual(isCrossPlatformPathMismatch('C:\\venv\\Scripts\\python.exe', undefined, 'linux', undefined), true);
        assert.strictEqual(isCrossPlatformPathMismatch('C:\\venv\\Scripts\\python.exe', undefined, 'darwin', undefined), true);
        assert.strictEqual(isCrossPlatformPathMismatch('C:\\venv\\Scripts\\python.exe', undefined, 'win32', 'wsl'), true);
        assert.strictEqual(isCrossPlatformPathMismatch('C:\\venv\\Scripts\\python.exe', undefined, 'win32', undefined), false);
    });

    test('macOS APFS case-sensitive and case-insensitive volumes behave distinctly for ASCII and Unicode paths', () => {
        const resolver = (fsPath: string): boolean | undefined => {
            if (fsPath.startsWith('/Volumes/APFS_Sensitive')) {
                return true;
            }
            if (fsPath.startsWith('/Users/Developer')) {
                return false;
            }
            return undefined;
        };
        const darwinOpts = { platform: 'darwin' as NodeJS.Platform, caseSensitivityResolver: resolver };

        // Case-sensitive APFS volume preserves ASCII and Unicode case distinctions
        assert.strictEqual(isResourceUriCaseSensitive('file:///Volumes/APFS_Sensitive/Café.feature', darwinOpts), true);
        const csLower = canonicalizeResourceUri('file:///Volumes/APFS_Sensitive/Caf%C3%A9/login.feature', darwinOpts);
        const csUpper = canonicalizeResourceUri('file:///Volumes/APFS_Sensitive/CAF%C3%89/Login.feature', darwinOpts);
        const csUnencoded = canonicalizeResourceUri('file:///Volumes/APFS_Sensitive/Café/login.feature', darwinOpts);
        assert.strictEqual(csLower, csUnencoded, 'Unencoded and percent-encoded identical-case Unicode URIs must unify');
        assert.notStrictEqual(csLower, csUpper, 'Case-sensitive APFS volume must keep Café and CAFÉ distinct');
        assert.strictEqual(
            isCanonicalUriUnderRoot('file:///Volumes/APFS_Sensitive/CAF%C3%89/a.feature', 'file:///Volumes/APFS_Sensitive/Caf%C3%A9', darwinOpts),
            false
        );

        // Case-insensitive macOS volume unifies ASCII and Unicode case variants
        assert.strictEqual(isResourceUriCaseSensitive('file:///Users/Developer/Café.feature', darwinOpts), false);
        assert.strictEqual(
            areResourcesEqual(
                'file:///Users/Developer/Café/Login.feature',
                'file:///users/developer/CAF%C3%89/login.feature',
                darwinOpts
            ),
            true
        );

        // Unknown macOS path (resolver returns undefined) falls back safely to case-insensitive
        assert.strictEqual(isResourceUriCaseSensitive('file:///tmp/nonexistent/Login.feature', darwinOpts), false);

        // Read-only host probe works cleanly without mutating disk
        const hostProbe = probeFilesystemCaseSensitivity(tempRoot);
        assert.ok(hostProbe === true || hostProbe === false || hostProbe === undefined);
    });

    test('Linux case variants remain strictly distinct while raw paths, unencoded Unicode URIs, and percent-encoded URIs unify', () => {
        const linuxOpts = { platform: 'linux' as NodeJS.Platform };

        const rawPath = canonicalizeResourceUri('/home/ci/workspace/Café 日本語/Login.feature', linuxOpts);
        const unencodedUri = canonicalizeResourceUri('file:///home/ci/workspace/Café 日本語/Login.feature', linuxOpts);
        const encodedUri = canonicalizeResourceUri('file:///home/ci/workspace/Caf%C3%A9%20%E6%97%A5%E6%9C%AC%E8%AA%9E/Login.feature', linuxOpts);
        const lowerCaseVariant = canonicalizeResourceUri('/home/ci/workspace/Café 日本語/login.feature', linuxOpts);
        const upperUnicodeVariant = canonicalizeResourceUri('/home/ci/workspace/CAFÉ 日本語/Login.feature', linuxOpts);

        assert.strictEqual(rawPath, encodedUri);
        assert.strictEqual(unencodedUri, encodedUri);
        assert.notStrictEqual(rawPath, lowerCaseVariant, 'Linux must preserve Login.feature vs login.feature');
        assert.notStrictEqual(rawPath, upperUnicodeVariant, 'Linux must preserve Café vs CAFÉ');
        assert.strictEqual(
            isCanonicalUriUnderRoot('/home/ci/Workspace/a.feature', '/home/ci/workspace', linuxOpts),
            false
        );
        assert.strictEqual(
            getRelativePathWithinRoot(encodedUri, '/home/ci/workspace', linuxOpts),
            'Café 日本語/Login.feature'
        );

        // Remote URIs stay strictly case-sensitive on every platform (win32, darwin, linux)
        for (const platform of ['win32', 'darwin', 'linux'] as NodeJS.Platform[]) {
            const opts = { platform };
            const upperRemote = canonicalizeResourceUri('vscode-remote://ssh-remote+LinuxBox/srv/Café/Login.feature', opts);
            const lowerRemote = canonicalizeResourceUri('vscode-remote://ssh-remote+LinuxBox/srv/café/login.feature', opts);
            assert.notStrictEqual(upperRemote, lowerRemote, `Remote URI case must stay distinct on ${platform}`);
        }

        // Suppressions respect remote case sensitivity without cross-matching
        const engine = new SuppressionEngine();
        const remoteUpper = vscode.Uri.parse('vscode-remote://ssh-remote+LinuxBox/srv/Login.feature');
        const remoteLower = vscode.Uri.parse('vscode-remote://ssh-remote+LinuxBox/srv/login.feature');
        (engine as unknown as { suppressions: Array<{ ruleId: string; uri: string }> }).suppressions = [
            { ruleId: 'undefined-steps', uri: remoteUpper.toString() }
        ];
        assert.strictEqual(engine.isSuppressed('undefined-steps', remoteUpper), true);
        assert.strictEqual(engine.isSuppressed('undefined-steps', remoteLower), false);
    });

    test('Argv quoting preserves Windows paths, trailing backslashes, embedded quotes, metacharacters, and Unicode across parse/format and spawn', async () => {
        const trickyVector = [
            '--tags=@smoke and not @wip',
            '-D',
            'win_path=C:\\Users\\my dev\\features\\',
            '-D',
            'quoted=say "hello" and \'world\'',
            '-D',
            'unicode=café 日本語 🚀',
            '-D',
            'meta=a;b&&c|d$HOME%PATH%'
        ];

        const formattedPrompt = formatArgsVectorForPrompt(trickyVector);
        const reparsed = parseArgsStringToVector(formattedPrompt);
        assert.deepStrictEqual(
            reparsed,
            trickyVector,
            'formatArgsVectorForPrompt -> parseArgsStringToVector must round-trip losslessly across platforms'
        );

        // Verify live OS process delivery via cp.spawn (shell: false)
        const featurePath = path.join(tempRoot, 'quoting test.feature');
        fs.writeFileSync(featurePath, 'Feature: Quoting\n  Scenario: S1\n    Given ok\n', 'utf8');
        const rootUri = vscode.Uri.file(tempRoot);
        const featureUri = vscode.Uri.file(featurePath);

        (vscode.workspace as unknown as { getWorkspaceFolder: () => vscode.WorkspaceFolder }).getWorkspaceFolder = () => ({
            uri: rootUri,
            name: 'xplat-quote',
            index: 0
        });
        (vscode.workspace as unknown as { asRelativePath: (u: vscode.Uri) => string }).asRelativePath = (u: vscode.Uri) =>
            path.relative(tempRoot, u.fsPath).replace(/\\/g, '/');

        const configService = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: process.execPath, arguments: [echoArgvScript] },
                    additionalArguments: trickyVector
                }
            })
        } as unknown as ConfigurationService;

        const tokenSource = new vscode.CancellationTokenSource();
        let output = '';
        try {
            const code = await runBehaveForTestRun(
                featureUri,
                2,
                configService,
                chunk => { output += chunk; },
                tokenSource.token
            );
            assert.strictEqual(code, 0);
            const argvLine = output.split(/\r?\n/).find(l => l.startsWith('XPLAT_ARGV:'));
            assert.ok(argvLine);
            const received = JSON.parse(argvLine.slice('XPLAT_ARGV:'.length)) as string[];
            for (const expected of trickyVector) {
                assert.ok(received.includes(expected), `Spawned process must receive exact argument: ${expected}`);
            }
            assert.ok(received.includes('./quoting test.feature:2'));
        } finally {
            tokenSource.dispose();
        }
    });

    test('CRLF, LF, and UTF-8 BOM documents produce identical AST line numbers and preserve exact EOL idempotently', async () => {
        const baseLines = [
            'Feature: EOL Parity',
            '  Scenario: DocString and DataTable',
            '  Given payload:',
            '    """json',
            '    {"region":"café","ok":true}',
            '    """',
            '  Then table matches:',
            '    | key | value |',
            '    | lang | 日本語 |',
            ''
        ];
        const lfContent = baseLines.join('\n');
        const crlfContent = baseLines.join('\r\n');
        const bomCrlfContent = `\uFEFF${crlfContent}`;

        const parsedLf = await parseGherkin(lfContent);
        const parsedCrlf = await parseGherkin(crlfContent);
        const parsedBomCrlf = await parseGherkin(bomCrlfContent);

        assert.strictEqual(parsedLf.errors.length, 0);
        assert.strictEqual(parsedCrlf.errors.length, 0);
        assert.strictEqual(parsedBomCrlf.errors.length, 0);
        assert.strictEqual(
            parsedLf.document?.feature?.children[0]?.scenario?.location.line,
            parsedCrlf.document?.feature?.children[0]?.scenario?.location.line,
            'CRLF and LF documents must report identical AST line numbers'
        );
        assert.strictEqual(
            parsedLf.document?.feature?.children[0]?.scenario?.location.line,
            parsedBomCrlf.document?.feature?.children[0]?.scenario?.location.line,
            'UTF-8 BOM + CRLF must report identical AST line numbers'
        );

        const configService = {
            getConfiguration: () => ({
                formatter: { enabled: true },
                indentation: { steps: 4 },
                tables: { alignToKeyword: true },
                docStrings: { alignToKeyword: true, formatJson: 'auto' },
                tags: { format: 'wrap', sort: 'preserve' },
                emptyLines: { betweenScenarios: 1 }
            })
        } as unknown as ConfigurationService;
        const formatter = new GherkinFormattingEditProvider(configService);
        const tokenSource = new vscode.CancellationTokenSource();

        try {
            for (const [label, raw, eol, expectBom] of [
                ['LF', lfContent, vscode.EndOfLine.LF, false],
                ['CRLF', crlfContent, vscode.EndOfLine.CRLF, false],
                ['BOM+CRLF', bomCrlfContent, vscode.EndOfLine.CRLF, true]
            ] as const) {
                const uri = vscode.Uri.file(path.join(tempRoot, `eol_${label}.feature`));
                const doc1 = createMockTextDocument(uri, raw, eol);
                const edits1 = await formatter.provideDocumentFormattingEdits(
                    doc1,
                    { tabSize: 2, insertSpaces: true },
                    tokenSource.token
                );
                const formatted = applyTextEdits(raw, edits1, eol);

                if (eol === vscode.EndOfLine.CRLF) {
                    assert.ok(formatted.includes('\r\n'), `${label} must retain CRLF`);
                    assert.strictEqual(formatted.replace(/\r\n/g, '').includes('\n'), false, `${label} must have no bare LF`);
                } else {
                    assert.strictEqual(formatted.includes('\r'), false, `${label} must have no CR`);
                }
                assert.strictEqual(formatted.startsWith('\uFEFF'), expectBom, `${label} BOM preservation failed`);

                // Second pass must be strictly idempotent (zero edits)
                const doc2 = createMockTextDocument(uri, formatted, eol);
                const edits2 = await formatter.provideDocumentFormattingEdits(
                    doc2,
                    { tabSize: 2, insertSpaces: true },
                    tokenSource.token
                );
                assert.strictEqual(edits2.length, 0, `${label} formatting must be idempotent on second pass`);
            }
        } finally {
            tokenSource.dispose();
        }
    });

    test('Failure paths: malformed URIs, missing executable spawn, and invalid CRLF Gherkin fail safely with zero leaked state', async () => {
        // 1. Malformed percent-encoding and empty inputs never throw or poison subsequent lookups
        assert.doesNotThrow(() => {
            const badWin = canonicalizeResourceUri('file:///C:/Repo/%ZZ/bad.feature', { platform: 'win32' });
            assert.strictEqual(badWin, 'file:///c%3A/repo/%zz/bad.feature');
            const badLinux = canonicalizeResourceUri('file:///repo/%E0%A4%A/bad.feature', { platform: 'linux' });
            assert.ok(badLinux.includes('%E0%A4%A'));
        });
        assert.strictEqual(getRelativePathWithinRoot('file:///other/a.feature', 'file:///repo', { platform: 'linux' }), undefined);
        assert.strictEqual(
            canonicalizeResourceUri('C:\\Repo\\Valid.feature', { platform: 'win32' }),
            'file:///c%3A/repo/valid.feature'
        );

        // 2. Syntax-broken CRLF Gherkin returns zero edits without throwing or corrupting formatter state
        const configService = {
            getConfiguration: () => ({
                formatter: { enabled: true },
                behave: {
                    execution: { executable: path.join(tempRoot, 'missing_binary_xyz_999'), arguments: [] },
                    additionalArguments: []
                }
            })
        } as unknown as ConfigurationService;
        const formatter = new GherkinFormattingEditProvider(configService);
        const tokenSource = new vscode.CancellationTokenSource();
        try {
            const brokenCrlf = 'NotAKeyword: broken\r\n  Given orphan step\r\n';
            const brokenUri = vscode.Uri.file(path.join(tempRoot, 'broken_crlf.feature'));
            const brokenDoc = createMockTextDocument(brokenUri, brokenCrlf, vscode.EndOfLine.CRLF);
            const brokenEdits = await formatter.provideDocumentFormattingEdits(
                brokenDoc,
                { tabSize: 2, insertSpaces: true },
                tokenSource.token
            );
            assert.strictEqual(brokenEdits.length, 0, 'Broken CRLF Gherkin must abort non-destructively');

            // 3. Failing spawn on missing executable releases reservations cleanly and emits failure diagnostic
            const rootUri = vscode.Uri.file(tempRoot);
            (vscode.workspace as unknown as { getWorkspaceFolder: () => vscode.WorkspaceFolder }).getWorkspaceFolder = () => ({
                uri: rootUri,
                name: 'xplat-fail',
                index: 0
            });
            (vscode.workspace as unknown as { asRelativePath: (u: vscode.Uri) => string }).asRelativePath = (u: vscode.Uri) =>
                path.relative(tempRoot, u.fsPath).replace(/\\/g, '/');

            fs.writeFileSync(brokenUri.fsPath, 'Feature: Ok\r\n  Scenario: Run\r\n    Given ok\r\n', 'utf8');
            const diagnostics: ProcessFailureDiagnostic[] = [];
            const code = await runBehaveForTestRun(
                brokenUri,
                2,
                configService,
                () => {},
                tokenSource.token,
                undefined,
                undefined,
                diag => diagnostics.push(diag)
            );
            assert.notStrictEqual(code, 0, 'Missing executable must fail cleanly with non-zero exit code');
            assert.ok(diagnostics.length >= 1, 'Missing executable must report structured failure diagnostic');
            assert.strictEqual(activeExecutions.size, 0, 'Failed spawn must never leave leaked active execution reservations');
        } finally {
            tokenSource.dispose();
        }
    });
});
