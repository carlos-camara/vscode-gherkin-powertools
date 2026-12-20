import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    TypedWorkspaceEventBus,
    WorkspaceEvent,
    WorkspaceEventBus,
    WorkspaceEventOf
} from '../../eventBus';
import { BootstrapComponents } from '../../bootstrap';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';

suite('WorkspaceEventBus Test Suite', () => {
    test('Normal success case: subscribes, narrows payloads without casts, and supports typed onEventType', () => {
        const eventBus = new WorkspaceEventBus();
        const receivedEvents: WorkspaceEvent[] = [];
        const createdUris: vscode.Uri[] = [];
        const trackedDisposables: vscode.Disposable[] = [];

        const dAll = eventBus.onEvent((e) => {
            receivedEvents.push(e);
        }, undefined, trackedDisposables);
        const dCreated = eventBus.onEventType('featureFileCreated', (e: WorkspaceEventOf<'featureFileCreated'>) => {
            // Narrowed directly to { type: 'featureFileCreated'; uri: vscode.Uri } without any cast
            createdUris.push(e.uri);
        }, undefined, trackedDisposables);

        assert.strictEqual(eventBus.listenerCount, 2);
        assert.strictEqual(trackedDisposables.length, 2);

        const testUri = vscode.Uri.file('/path/to/test.feature');
        eventBus.publish({ type: 'featureFileCreated', uri: testUri });
        eventBus.publish({ type: 'featureFileDeleted', uri: testUri });
        eventBus.publish({ type: 'suppressionsChanged' });
        eventBus.publish({ type: 'activeEditorChanged', editor: undefined });

        assert.strictEqual(receivedEvents.length, 4);
        assert.strictEqual(receivedEvents[0].type, 'featureFileCreated');
        if (receivedEvents[0].type === 'featureFileCreated') {
            assert.strictEqual(receivedEvents[0].uri.toString(), testUri.toString());
        } else {
            assert.fail('Expected featureFileCreated event');
        }
        assert.strictEqual(createdUris.length, 1);
        assert.strictEqual(createdUris[0].toString(), testUri.toString());

        dAll.dispose();
        dCreated.dispose();
        assert.strictEqual(eventBus.listenerCount, 0);
        eventBus.dispose();
    });

    test('Compile-time wrong payload fixture: TypeScript compiler rejects invalid event types and payloads on both WorkspaceEventBus and BootstrapComponents', () => {
        // 1. Compile-time @ts-expect-error assertions enforced on every `tsc --noEmit` / `npm run compile`:
        const verifyCompileTimeRejections = (bus: TypedWorkspaceEventBus, bootstrapBus: BootstrapComponents['eventBus']) => {
            const uri = vscode.Uri.file('/a.feature');
            // @ts-expect-error missing required `uri` payload
            bus.publish({ type: 'featureFileCreated' });
            // @ts-expect-error wrong payload type (`string` instead of `vscode.Uri`)
            bus.publish({ type: 'featureFileCreated', uri: '/not-a-vscode-uri' });
            // @ts-expect-error unknown event type not in WorkspaceEventMap
            bus.publish({ type: 'unknownEventType', uri });
            // @ts-expect-error wrong payload property on BootstrapComponents.eventBus (no longer `any`)
            bootstrapBus.publish({ type: 'textDocumentOpened', uri });
            // @ts-expect-error wrong payload property on suppressionsChanged
            bus.publish({ type: 'suppressionsChanged', uri });
        };
        assert.strictEqual(typeof verifyCompileTimeRejections, 'function');

        // 2. Real TypeScript compiler CLI verification against a wrong-payload fixture file
        const repoRoot = path.resolve(__dirname, '../../..');
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-eventbus-typecheck-'));
        const fixturePath = path.join(tempDir, 'invalidEventPayloads.ts');
        const fixtureTsconfigPath = path.join(tempDir, 'tsconfig.json');
        try {
            const eventBusImport = path.join(repoRoot, 'src', 'eventBus').replace(/\\/g, '/');
            const bootstrapImport = path.join(repoRoot, 'src', 'bootstrap').replace(/\\/g, '/');
            fs.writeFileSync(
                fixturePath,
                [
                    `import { WorkspaceEventBus } from '${eventBusImport}';`,
                    `import { BootstrapComponents } from '${bootstrapImport}';`,
                    `declare const bus: WorkspaceEventBus;`,
                    `declare const bootstrapBus: BootstrapComponents['eventBus'];`,
                    `bus.publish({ type: 'featureFileCreated', uri: 'wrong-type' });`,
                    `bus.publish({ type: 'nonExistentEvent' });`,
                    `bootstrapBus.publish({ type: 'stepFileChanged' });`,
                    `bus.onEventType('suppressionsChanged', (e) => { void e.uri; });`
                ].join('\n'),
                'utf8'
            );
            fs.writeFileSync(
                fixtureTsconfigPath,
                JSON.stringify({
                    compilerOptions: {
                        module: 'commonjs',
                        target: 'ES2022',
                        lib: ['ES2022'],
                        strict: true,
                        noEmit: true,
                        skipLibCheck: true,
                        typeRoots: [path.join(repoRoot, 'node_modules', '@types')]
                    },
                    files: [fixturePath]
                }),
                'utf8'
            );

            const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
            const result = spawnSync(process.execPath, [tscBin, '--noEmit', '-p', fixtureTsconfigPath], {
                cwd: repoRoot,
                encoding: 'utf8'
            });
            const output = `${result.stdout || ''}\n${result.stderr || ''}`;
            assert.notStrictEqual(result.status, 0, 'TypeScript compiler must reject invalid Event Bus payloads');
            const tsErrors = output.match(/error TS\d+:/g) || [];
            assert.ok(
                tsErrors.length >= 4,
                `Expected at least 4 TypeScript compile errors for invalid event payloads, got ${tsErrors.length}:\n${output}`
            );
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test('Duplicate subscriptions prevent duplicate delivery while preserving independent idempotent unsubscribe', () => {
        const eventBus = new WorkspaceEventBus();
        let callCount = 0;
        const handler = (_e: WorkspaceEvent) => {
            callCount++;
        };

        const d1 = eventBus.onEvent(handler);
        const d2 = eventBus.onEvent(handler);
        assert.strictEqual(eventBus.listenerCount, 2);

        const uri = vscode.Uri.file('/dup.feature');
        eventBus.publish({ type: 'featureFileChanged', uri });
        assert.strictEqual(callCount, 1, 'Duplicate handler registration must not fire twice for the same event');

        // Disposing d1 twice is idempotent and leaves d2 active
        d1.dispose();
        d1.dispose();
        assert.strictEqual(eventBus.listenerCount, 1);

        eventBus.publish({ type: 'featureFileChanged', uri });
        assert.strictEqual(callCount, 2, 'Remaining subscription d2 must continue receiving events');

        // Disposing d2 removes the last active registration
        d2.dispose();
        assert.strictEqual(eventBus.listenerCount, 0);
        eventBus.publish({ type: 'featureFileChanged', uri });
        assert.strictEqual(callCount, 2, 'Handler must receive zero events once all subscriptions are disposed');

        eventBus.dispose();
    });

    test('Disposal blocks late publishes and late subscriptions, isolates throwing listeners, and cleans up subscriber managers', () => {
        const eventBus = new WorkspaceEventBus();
        const received: string[] = [];

        // Listener A throws; Listener B must still receive the event without corrupting bus state
        eventBus.onEvent(() => {
            throw new Error('Listener boom');
        });
        eventBus.onEvent((e) => {
            received.push(e.type);
        });

        // Self-unsubscribing listener mid-dispatch must not disrupt sibling delivery
        let selfHits = 0;
        const selfSub = eventBus.onEvent(() => {
            selfHits++;
            selfSub.dispose();
        });

        const uri = vscode.Uri.file('/resilient.feature');
        assert.doesNotThrow(() => {
            eventBus.publish({ type: 'featureFileCreated', uri });
            eventBus.publish({ type: 'stepFileChanged', uri });
        });
        assert.deepStrictEqual(received, ['featureFileCreated', 'stepFileChanged']);
        assert.strictEqual(selfHits, 1);

        // Verify AntiPatternDiagnosticsManager properly unsubscribes on dispose
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const beforeCount = eventBus.listenerCount;
        const manager = new AntiPatternDiagnosticsManager(graph, symbolCache, eventBus);
        assert.strictEqual(eventBus.listenerCount, beforeCount + 1);
        manager.dispose();
        assert.strictEqual(eventBus.listenerCount, beforeCount, 'AntiPatternDiagnosticsManager.dispose() must unsubscribe from eventBus');
        graph.dispose();
        symbolCache.dispose();

        // Dispose bus: idempotent, clears all listeners, rejects late publishes & subscriptions
        eventBus.dispose();
        eventBus.dispose();
        assert.strictEqual(eventBus.isDisposed, true);
        assert.strictEqual(eventBus.listenerCount, 0);

        let lateCalls = 0;
        const lateSub = eventBus.onEvent(() => { lateCalls++; });
        const lateTypedSub = eventBus.onEventType('featureFileCreated', () => { lateCalls++; });
        assert.strictEqual(eventBus.listenerCount, 0, 'Subscribing after dispose must not register late listeners');

        eventBus.publish({ type: 'featureFileCreated', uri });
        assert.strictEqual(received.length, 2);
        assert.strictEqual(lateCalls, 0);

        lateSub.dispose();
        lateTypedSub.dispose();
    });
});
