import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { WorkspaceGraph, buildExecuteStepNodeId } from '../../graph';
import { SymbolCache, StepDefinition } from '../../cache';
import { featureDiscoveryService } from '../../featureDiscovery';
import { compileBehavePatternDetails } from '../../stepMatcher';
import { ResourceIdentity } from '../../utils/resourceIdentity';

function makeStepDef(
    uri: vscode.Uri,
    decoratorLine: number,
    functionLine: number,
    pattern: string,
    type: 'given' | 'when' | 'then' | 'step' = 'given'
): StepDefinition {
    const compiled = compileBehavePatternDetails(pattern, 'parse');
    const regex = compiled.ok && compiled.regexSource
        ? new RegExp(compiled.regexSource, compiled.flags)
        : undefined;
    return {
        id: `${uri.toString()}:${decoratorLine}`,
        type,
        rawPattern: pattern,
        matcherType: 'parse',
        isRawString: true,
        regex,
        requiredLiterals: [],
        unboundedWildcardCount: 0,
        evaluable: Boolean(regex),
        uri,
        decoratorRange: new vscode.Range(decoratorLine, 0, decoratorLine, 25),
        functionRange: new vscode.Range(functionLine, 0, functionLine, 25),
        functionName: `step_fn_${functionLine}`
    };
}

suite('WorkspaceGraph Deterministic execute_steps() Identities Test Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tmpDir: string;
    let symbolCache: SymbolCache;
    let graph: WorkspaceGraph;

    setup(() => {
        sandbox = sinon.createSandbox();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-exec-steps-id-'));
        symbolCache = new SymbolCache();
        graph = new WorkspaceGraph(symbolCache);
    });

    teardown(() => {
        graph.dispose();
        symbolCache.dispose();
        sandbox.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('buildExecuteStepNodeId formats stable scope-qualified identities for step defs and module-level calls', () => {
        const uriStr = 'file:///workspace/steps/auth_steps.py';
        assert.strictEqual(
            buildExecuteStepNodeId({
                uriStr,
                parentDefId: `${uriStr}:4`,
                line: 7,
                blockIndex: 0,
                stepIndex: 1
            }),
            `${uriStr}:execute_steps:def:4:7:0:1`
        );
        assert.strictEqual(
            buildExecuteStepNodeId({
                uriStr,
                parentDefId: uriStr,
                line: 20,
                blockIndex: 1,
                stepIndex: 0
            }),
            `${uriStr}:execute_steps:module:20:1:0`
        );
    });

    test('produces identical execute_steps() node IDs across incremental re-indexing and full rebuilds', async () => {
        const stepsPath = path.join(tmpDir, 'steps.py');
        const stepsUri = vscode.Uri.file(stepsPath);
        const canonicalUri = ResourceIdentity.getCanonicalUriString(stepsUri);

        const pySource = [
            'from behave import given, when',
            "@given('base setup')",
            'def step_base(context):',
            '    pass',
            "@when('composite flow')",
            'def step_composite(context):',
            '    context.execute_steps("""',
            '        Given base setup',
            '        And base setup',
            '    """)',
            'def helper(context):',
            "    context.execute_steps('Given base setup')"
        ].join('\n');
        fs.writeFileSync(stepsPath, pySource, 'utf8');

        const defs = [
            makeStepDef(stepsUri, 1, 2, 'base setup', 'given'),
            makeStepDef(stepsUri, 4, 5, 'composite flow', 'when')
        ];
        sandbox.stub(symbolCache, 'getAllStepDefinitions').resolves(defs);
        sandbox.stub(symbolCache, 'getStepDefinitions').callsFake(async (text: string) =>
            defs.filter(d => d.regex?.test(text))
        );
        sandbox.stub(symbolCache, 'getUnsupportedStepDefinitions').resolves([]);
        sandbox.stub(featureDiscoveryService, 'getFeatureFiles').resolves([]);

        await graph.initialize();
        const idsGen1 = graph.currentGeneration
            .getAllStepNodes()
            .map(n => n.id)
            .sort();

        assert.deepStrictEqual(idsGen1, [
            `${canonicalUri}:execute_steps:def:4:7:0:0`,
            `${canonicalUri}:execute_steps:def:4:8:0:1`,
            `${canonicalUri}:execute_steps:module:11:0:0`
        ]);

        // Incremental re-index must produce exact same identities
        await (graph as unknown as { indexPythonFile: (u: vscode.Uri) => Promise<void> }).indexPythonFile(stepsUri);
        const idsGen2 = graph.currentGeneration
            .getAllStepNodes()
            .map(n => n.id)
            .sort();
        assert.deepStrictEqual(idsGen2, idsGen1, 'Incremental re-index must preserve exact execute_steps() node IDs');

        // Full atomic rebuild must produce exact same identities
        await graph.rebuildGraph();
        const idsGen3 = graph.currentGeneration
            .getAllStepNodes()
            .map(n => n.id)
            .sort();
        assert.deepStrictEqual(idsGen3, idsGen1, 'Full rebuildGraph() must preserve exact execute_steps() node IDs');
    });

    test('handles multiple execute_steps() calls on the same line without collisions and links all usages', async () => {
        const stepsPath = path.join(tmpDir, 'same_line_steps.py');
        const stepsUri = vscode.Uri.file(stepsPath);
        const canonicalUri = ResourceIdentity.getCanonicalUriString(stepsUri);

        const pySource = [
            'from behave import given, when',
            "@given('shared step')",
            'def step_shared(context):',
            '    pass',
            "@when('inline double call')",
            'def step_double(context):',
            "    context.execute_steps('Given shared step'); context.execute_steps('Given shared step')",
            "context.execute_steps('Given shared step'); context.execute_steps('Given shared step')"
        ].join('\n');
        fs.writeFileSync(stepsPath, pySource, 'utf8');

        const defs = [
            makeStepDef(stepsUri, 1, 2, 'shared step', 'given'),
            makeStepDef(stepsUri, 4, 5, 'inline double call', 'when')
        ];
        sandbox.stub(symbolCache, 'getAllStepDefinitions').resolves(defs);
        sandbox.stub(symbolCache, 'getStepDefinitions').callsFake(async (text: string) =>
            defs.filter(d => d.regex?.test(text))
        );
        sandbox.stub(symbolCache, 'getUnsupportedStepDefinitions').resolves([]);
        sandbox.stub(featureDiscoveryService, 'getFeatureFiles').resolves([]);

        await graph.initialize();

        const stepIds = graph.currentGeneration
            .getAllStepNodes()
            .map(n => n.id)
            .sort();
        assert.deepStrictEqual(stepIds, [
            `${canonicalUri}:execute_steps:def:4:6:0:0`,
            `${canonicalUri}:execute_steps:def:4:6:1:0`,
            `${canonicalUri}:execute_steps:module:7:0:0`,
            `${canonicalUri}:execute_steps:module:7:1:0`
        ]);

        const sharedDef = graph.currentGeneration.getNode(`${canonicalUri}:1`);
        assert.ok(sharedDef && sharedDef.type === 'StepDefinition');
        assert.strictEqual(
            graph.currentGeneration.getUsages(sharedDef.id).length,
            4,
            'All 4 same-line execute_steps usages must remain distinct and linked'
        );
    });

    test('scoping block ordinals per enclosing step definition isolates sibling definitions from unrelated edits', async () => {
        const stepsPath = path.join(tmpDir, 'scoped_ordinals.py');
        const stepsUri = vscode.Uri.file(stepsPath);
        const canonicalUri = ResourceIdentity.getCanonicalUriString(stepsUri);

        const initialSource = [
            'from behave import given, when',
            "@given('leaf')",
            'def step_leaf(context):',
            '    pass',
            "@when('first caller')",
            'def step_first(context):',
            "    context.execute_steps('Given leaf')",
            '    # placeholder line',
            "@when('second caller')",
            'def step_second(context):',
            "    context.execute_steps('Given leaf')"
        ].join('\n');
        fs.writeFileSync(stepsPath, initialSource, 'utf8');

        const defs = [
            makeStepDef(stepsUri, 1, 2, 'leaf', 'given'),
            makeStepDef(stepsUri, 4, 5, 'first caller', 'when'),
            makeStepDef(stepsUri, 8, 9, 'second caller', 'when')
        ];
        sandbox.stub(symbolCache, 'getAllStepDefinitions').resolves(defs);
        sandbox.stub(symbolCache, 'getStepDefinitions').callsFake(async (text: string) =>
            defs.filter(d => d.regex?.test(text))
        );
        sandbox.stub(symbolCache, 'getUnsupportedStepDefinitions').resolves([]);
        sandbox.stub(featureDiscoveryService, 'getFeatureFiles').resolves([]);

        await graph.initialize();
        const secondCallerIdBefore = `${canonicalUri}:execute_steps:def:8:10:0:0`;
        assert.ok(graph.currentGeneration.getNode(secondCallerIdBefore));

        // Add a second execute_steps() block inside first caller without shifting second caller's lines
        const updatedSource = initialSource.replace(
            '    # placeholder line',
            "    context.execute_steps('Given leaf')"
        );
        fs.writeFileSync(stepsPath, updatedSource, 'utf8');

        await (graph as unknown as { indexPythonFile: (u: vscode.Uri) => Promise<void> }).indexPythonFile(stepsUri);
        assert.ok(
            graph.currentGeneration.getNode(secondCallerIdBefore),
            'Adding an execute_steps() block in an earlier definition must not alter sibling definition node IDs'
        );
        assert.ok(graph.currentGeneration.getNode(`${canonicalUri}:execute_steps:def:4:7:1:0`));
    });
});
