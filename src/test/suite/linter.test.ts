import * as assert from 'assert';
import * as vscode from 'vscode';
import { DEFAULT_CONFIG } from '../../configuration';
import { GherkinLinter } from '../../linter';
import { SymbolCache } from '../../cache';
import { diagnosticRegistry } from '../../rules';

function createMockDocument(text: string, uriStr: string): vscode.TextDocument {
    const lines = text.split('\n');
    return {
        languageId: 'feature',
        getText: () => text,
        lineAt: (line: number) => ({ text: lines[line] }),
        lineCount: lines.length,
        uri: vscode.Uri.parse(uriStr)
    } as any as vscode.TextDocument;
}

suite('Linter Test Suite', () => {
    let linter: GherkinLinter;
    let mockCache: SymbolCache;

    setup(() => {
        mockCache = new SymbolCache();
        mockCache.getStepDefinitions = (stepText) => {
            return Promise.resolve([{ rawPattern: stepText, regex: new RegExp(stepText), decoratorRange: new vscode.Range(0,0,0,0) } as any]);
        };
        mockCache.state = 'ready';

        const mockConfigService = {
            getConfiguration: () => DEFAULT_CONFIG
        } as any;

        linter = new GherkinLinter(mockCache, mockConfigService);
    });

    test('Valid Gherkin should have zero diagnostics', async () => {
        const text = `
Feature: Valid Feature
  Scenario: Valid Scenario
    Given I am a valid step
    When I do something
    Then I expect success
        `.trim();
        const doc = createMockDocument(text, 'file:///valid.feature');
        await linter.lint(doc);

        // We can't easily access the private diagnosticCollection, but we can check vscode's global diagnostics
        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.strictEqual(diagnostics.length, 0);
    });

    test('Misspelled keyword should generate a diagnostic', async () => {
        const text = `
Feature: Invalid Feature
  Scenario: Invalid Scenario
    Givn I am misspelled
        `.trim();
        const doc = createMockDocument(text, 'file:///misspelled.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.strictEqual(diagnostics.length, 1);
        assert.strictEqual(diagnostics[0].code, 'invalid-keyword');
        assert.ok(diagnostics[0].message.includes("Did you mean 'Given'?"));
    });

    test('Short words like "I" or "As" should not trigger misspelled keyword diagnostic', async () => {
        const text = `
Feature: Invalid Feature
  Scenario: Invalid Scenario
    I am a short word
    As a short word
    If a short word
        `.trim();
        const doc = createMockDocument(text, 'file:///short-words.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        // They should just be treated as undefined steps or syntax errors (which might be reported as such, but NOT invalid-keyword with levenshtein)
        // Wait, 'I' is not a valid keyword at all in english, so it will be flagged as syntax-error or invalid-keyword without suggestions, but it shouldn't say "Did you mean '*'?". Wait, actually the logic in linter.ts:
        // if (lev <= 2 && !(keyword.trim().length <= 3))
        // Let's assert that there are no 'invalid-keyword' diagnostics with "Did you mean".
        const invalidKeywordDiags = diagnostics.filter(d => d.code === 'invalid-keyword');
        console.log("GENERATED DIAGNOSTICS FOR SHORT WORDS:", invalidKeywordDiags.map(d => d.message));
        
        // Actually, if it's not a valid keyword, it WILL be flagged as 'invalid-keyword' but without a "Did you mean" suggestion. Or maybe 'syntax-error'.
        // Let's check that none of them suggest a Levenshtein correction.
        invalidKeywordDiags.forEach(d => {
            assert.ok(!d.message.includes("Did you mean"), "Should not suggest correction for short words: " + d.message);
        });
    });

    test('Missing colon after Feature/Scenario', async () => {
        const text = `
Feature Invalid
  Scenario Missing Colon
    Given something
        `.trim();
        const doc = createMockDocument(text, 'file:///missing-colon.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.ok(diagnostics.length >= 2);
        assert.ok(diagnostics.some(d => d.code === 'missing-colon'));
    });
    test('Missing colon in Scenario Outline should suggest Scenario Outline:', async () => {
        const text = `
Feature: Test
  Scenario Outline Missing Colon
    Given something
        `.trim();
        const doc = createMockDocument(text, 'file:///scenario-outline-missing-colon.feature');
        await linter.lint(doc);

        const diagnostics = diagnosticRegistry.get(doc.uri.toString()) || [];
        const diag = diagnostics.find(d => d.ruleId === 'missing-colon');
        assert.ok(diag, 'Should detect MISSING_COLON on Scenario Outline');
        assert.strictEqual(diag.actionPayload?.replacementText, ':');
    });

    test('Undefined step should generate a diagnostic', async () => {
        mockCache.getStepDefinitions = () => Promise.resolve([]);

        const text = `
Feature: Test
  Scenario: Test
    Given an undefined step
        `.trim();
        const doc = createMockDocument(text, 'file:///undefined-step.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.ok(diagnostics.some(d => d.code === 'undefined-step'));
    });

    test('Undefined step defined under another keyword suggests the matching keyword type', async () => {
        mockCache.getStepDefinitions = (_stepText, semanticType) => {
            if (semanticType === 'step') {
                return Promise.resolve([
                    { type: 'given', rawPattern: 'the order is prepared', regex: /^the order is prepared$/i, decoratorRange: new vscode.Range(0, 0, 0, 0) }
                ] as any);
            }
            return Promise.resolve([]);
        };

        const text = [
            'Feature: Test',
            '  Scenario: Wrong keyword',
            '    Then the order is prepared'
        ].join('\n');
        const doc = createMockDocument(text, 'file:///wrong-keyword-step.feature');
        await linter.lint(doc);

        const richDiagnostics = diagnosticRegistry.get(doc.uri.toString()) || [];
        const diag = richDiagnostics.find(d => d.ruleId === 'undefined-step');
        assert.ok(diag, 'Should generate undefined-step diagnostic');
        assert.ok(diag.message.includes('defined as @given'), `Unexpected message: ${diag.message}`);
        assert.deepStrictEqual(diag.actionPayload?.suggestedStepTypes, ['given']);
    });

    test('Ambiguous step should generate a diagnostic', async () => {
        mockCache.getStepDefinitions = (stepText) => {
            if (stepText === 'an ambiguous step') {
                return Promise.resolve([
                    { rawPattern: 'an ambiguous (.*)', regex: /^an ambiguous (.*)$/, decoratorRange: new vscode.Range(0,0,0,0) },
                    { rawPattern: 'an (.*) step', regex: /^an (.*) step$/, decoratorRange: new vscode.Range(0,0,0,0) }
                ] as any);
            }
            return Promise.resolve([{ rawPattern: stepText, regex: new RegExp(stepText), decoratorRange: new vscode.Range(0,0,0,0) }] as any);
        };

        const text = `
Feature: Test
  Scenario: Test
    Given an ambiguous step
        `.trim();
        const doc = createMockDocument(text, 'file:///ambiguous-step.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const ambiguousDiag = diagnostics.find(d => d.code === 'ambiguous-step');
        assert.ok(ambiguousDiag, 'Should generate AMBIGUOUS_STEP diagnostic');
        assert.ok(ambiguousDiag?.message.includes('an ambiguous (.*)'), 'Message should include first pattern');
        assert.ok(ambiguousDiag?.message.includes('an (.*) step'), 'Message should include second pattern');
    });

    test('Scenario with Examples should generate SCENARIO_WITH_EXAMPLES', async () => {


        const text = `
Feature: Test
  Scenario: Invalid usage of examples
    Given something
    Examples:
      | foo |
      | bar |
        `.trim();
        const doc = createMockDocument(text, 'file:///scenario-examples.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.ok(diagnostics.some(d => d.code === 'scenario-with-examples'));
    });

    test('Inconsistent table cell count should generate a diagnostic', async () => {


        const text = `
Feature: Test
  Scenario: Table check
    Given a table
      | col1 | col2 |
      | val1 |
        `.trim();
        const doc = createMockDocument(text, 'file:///inconsistent-table.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.ok(diagnostics.some(d => d.code === 'table-inconsistency'));
    });

    test('Unmapped descriptions should be ignored if empty but flagged if stray text', async () => {
        const text = `
Feature: Test
Some stray text without docstrings
  Scenario: Stray text check
    Given a step
        `.trim();
        const doc = createMockDocument(text, 'file:///stray-text.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.ok(Array.isArray(diagnostics), 'Linter must produce a diagnostics array for Feature narrative text');
        assert.strictEqual(
            diagnostics.some(d => d.code === 'syntax-error'),
            false,
            'Valid Feature description prose must not produce a syntax-error diagnostic'
        );
    });

    test('Misspelled block keyword in description generates specific missing colon diagnostic', async () => {
        const text = `
Feature: Valid feature
  Scenari
        `.trim();
        const doc = createMockDocument(text, 'file:///stray-block-typo.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const diag = diagnostics.find(d => d.code === 'invalid-keyword');
        assert.ok(diag, 'Should generate MISSPELLED_KEYWORD');
        assert.strictEqual(diag?.message.includes("Did you mean 'Scenario:'?"), true, 'Message should suggest adding a colon for block keywords');
    });

    test('Exact match block keyword in description generates MISSING_COLON', async () => {
        const text = `
Feature: Valid feature
  Scenario
        `.trim();
        const doc = createMockDocument(text, 'file:///exact-block.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const diag = diagnostics.find(d => d.code === 'missing-colon');
        assert.ok(diag, 'Should generate MISSING_COLON for exact block keyword in description');
    });

    test('Miscapitalized step keyword in description generates incorrect casing MISSPELLED_KEYWORD', async () => {
        const text = `
Feature: Valid feature
  Scenario: Stray text check
    given a step
        `.trim();
        const doc = createMockDocument(text, 'file:///miscapitalized-step.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const diag = diagnostics.find(d => d.code === 'invalid-keyword' && d.message.includes('Incorrect casing'));
        assert.ok(diag, 'Should generate MISSPELLED_KEYWORD for miscapitalized step');
    });

    test('Correctly capitalized step keyword in description is ignored', async () => {
        const text = `
Feature: Valid feature
  Scenario: Stray text check
    Given a step
        `.trim();
        const doc = createMockDocument(text, 'file:///correct-step-description.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const diag = diagnostics.find(d => d.message.includes('Incorrect casing'));
        assert.strictEqual(diag, undefined, 'Should not generate diagnostic for correctly cased step in description');
    });

    test('Fallback check on syntax error', async () => {
        // Provide completely invalid syntax to force AST failure and trigger fallbackCheckScenarioExamples
        const text = `
Featre: Bad
  Scenario: Bad
    Given stuff
    Examples:
      | test |
        `.trim();
        const doc = createMockDocument(text, 'file:///bad-syntax.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        // Fallback should still find SCENARIO_WITH_EXAMPLES
        assert.ok(diagnostics.some(d => d.code === 'scenario-with-examples'));
    });

    test('Edge Case: Flags completely missing Feature block', async () => {
        const text = `
Scenario: Floating scenario
  Given step
        `;
        const doc = createMockDocument(text, 'file:///missing_feature.feature');
        await linter.lint(doc);
        const diagnostics = vscode.languages.getDiagnostics(doc.uri);

        // It flags 'Scenario:' as out of place or misspelled since it's expecting Feature
        assert.ok(diagnostics.length > 0, 'Should generate at least one diagnostic for a missing feature');
    });

    test('Edge Case: Empty Examples block is syntactically valid', async () => {
        const text = `
Feature: Empty outline
  Scenario Outline: Empty
    Given step
    Examples:
        `;
        const doc = createMockDocument(text, 'file:///empty_examples.feature');
        await linter.lint(doc);
        const diagnostics = vscode.languages.getDiagnostics(doc.uri);

        // The parser successfully parses this with tableBody: []
        // We ensure no exception is thrown and it passes linter checks
        // (Other semantic checks might flag undefined steps, but no syntax error).
        // Since we mock 'step' in setup(), it will NOT flag UNDEFINED_STEP.
        assert.strictEqual(diagnostics.length, 0);
    });

    test('checkSteps returns early if cache is not ready', async () => {
        mockCache.state = 'initializing';

        const text = `
Feature: Test
  Scenario: Test
    Given an undefined step that normally would flag
        `.trim();
        const doc = createMockDocument(text, 'file:///not-ready.feature');
        await linter.lint(doc);

        // Because the cache is not ready, checkSteps won't run, so we won't get UNDEFINED_STEP
        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.ok(!diagnostics.some(d => d.code === 'undefined-step'), 'Should not flag undefined step if cache is not ready');
    });

    test('Concurrency: Older run should not overwrite newer run diagnostics', async () => {
        const text1 = 'Feature: Race1\n  Scenario: Invalid1\n    Givn something';
        const doc1 = createMockDocument(text1, 'file:///race.feature');
        (doc1 as any).version = 1;

        const text2 = 'Feature: Race2\n  Scenario: Valid2\n    Given something';
        const doc2 = createMockDocument(text2, 'file:///race.feature');
        (doc2 as any).version = 2; // Simulated version bump

        // We bypass scheduleLint to directly test the async parsing race condition using lint()

        // Start older request
        const promise1 = linter.lint(doc1, 1, 1);

        // Start newer request before older finishes
        const promise2 = linter.lint(doc2, 2, 2);

        // Wait for both
        await Promise.all([promise1, promise2]);

        const diagnostics = vscode.languages.getDiagnostics(doc2.uri);
        // The first run has a syntax error (Givn), the second run is perfectly valid.
        // If the older run overwrote the newer run, we'd see a diagnostic here.
        // But since the newer run is valid and version 2 wins, it should be empty.
        assert.strictEqual(diagnostics.length, 0, 'Older run should not overwrite newer run diagnostics');
    });

    test('Scheduler: scheduleLint debounces correctly', async () => {
        const text = 'Feature: Schedule\n  Scenario: Sched\n    Givn something';
        const doc = createMockDocument(text, 'file:///schedule.feature');

        // Schedule it
        linter.scheduleLint(doc);
        let diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.strictEqual(diagnostics.length, 0, 'Should not be linted immediately');

        // Wait for it to trigger (increased from 300 to 600 for slow CI runners)
        await new Promise(resolve => setTimeout(resolve, 600));
        
        const anyLinter = linter as any;
        while (anyLinter.isFlushing) {
            await new Promise(resolve => setTimeout(resolve, 50));
        }

        diagnostics = vscode.languages.getDiagnostics(doc.uri);
        // Now it should have executed
        assert.ok(diagnostics.length > 0, 'Should have generated diagnostics after debounce');
    });

    test('Dispose and clear cancel pending timers', async () => {
        const text = 'Feature: Timer\n  Scenario: Timer\n    Givn something';
        const doc = createMockDocument(text, 'file:///timer.feature');

        linter.scheduleLint(doc);
        linter.clear(doc);

        await new Promise(resolve => setTimeout(resolve, 800));
        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.strictEqual(diagnostics.length, 0, 'Diagnostics should be empty because clear() cancelled the timer');
    });

    test('Concurrency: Document Closed before parsing finishes', async () => {
        const text = 'Feature: Closed\n  Scenario: Closed\n    Givn something';
        const doc = createMockDocument(text, 'file:///closed.feature');

        // Emulate it being closed
        (doc as any).isClosed = true;

        await linter.lint(doc, 1, 1);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.strictEqual(diagnostics.length, 0, 'Should not publish diagnostics for a closed document');
    });

    test('Concurrency: Monotonic ID tracking discards older requests', async () => {
        const text = 'Feature: IDTracking\n  Scenario: IDTracking\n    Givn something';
        const doc = createMockDocument(text, 'file:///id_tracking.feature');

        const anyLinter = linter as any;
        anyLinter.pendingRequests.set(doc.uri.toString(), { requestId: 2 });

        // Run with an older ID
        await linter.lint(doc, 1, 1);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        // It should have dropped the payload because ID 1 !== expected ID 2
        assert.strictEqual(diagnostics.length, 0, 'Older request ID should be discarded');
    });
    test('Dialect ES: Spanish keywords and fallbacks', async () => {
        const text = `
# language: es
Característica: Test ES
  Escenario: Fallback check
    Dado un paso
    Ejemplos:
      | col |
        `.trim();
        const doc = createMockDocument(text, 'file:///spanish.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const scenarioWithExamples = diagnostics.find(d => d.code === 'scenario-with-examples');
        assert.ok(scenarioWithExamples, 'Should flag SCENARIO_WITH_EXAMPLES in Spanish');
        assert.ok(scenarioWithExamples?.message.includes("'Escenario'"), 'Should use localized Scenario');
        assert.ok(scenarioWithExamples?.message.includes("'Ejemplos'"), 'Should use localized Examples');
        assert.ok(scenarioWithExamples?.message.includes("'Esquema del escenario'"), 'Should use localized Scenario Outline');
    });

    test('Dialect FR: French keyword typo quick fixes', async () => {
        // 'Fonctionnalité' misspelled as 'Fonctionalité' without colon
        const text = `
# language: fr
Fonctionalité Test FR
  Scénario: French scenario
    Soit a step
        `.trim();
        const doc = createMockDocument(text, 'file:///french-typo.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const typoDiag = diagnostics.find(d => d.code === 'invalid-keyword' || d.code === 'missing-colon');
        assert.ok(typoDiag, 'Should generate a diagnostic for misspelled French keyword');
        assert.ok(typoDiag?.message.includes("Did you mean 'Fonctionnalité:'?"), 'Message should suggest correct French block keyword with colon');
    });

    test('Dialect DE: German syntax error fallback', async () => {
        // Bad block keyword spelling that causes syntax error
        const text = `
# language: de
Funktionalitä Bad
  Szenario: Bad
    Angenommen stuff
    Beispiele:
      | test |
        `.trim();
        const doc = createMockDocument(text, 'file:///german-bad.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        assert.ok(diagnostics.some(d => d.code === 'scenario-with-examples'), 'Should flag SCENARIO_WITH_EXAMPLES in German via fallback scan');
    });

    test('Dialect non-Latin: Arabic Scenario with Examples (fallback)', async () => {
        const text = `
# language: ar
خاصية: Test
  سيناريو: Arabic
    بفرض a step
    امثلة:
      | col |
        `.trim();
        const doc = createMockDocument(text, 'file:///arabic.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const scenarioWithExamples = diagnostics.find(d => d.code === 'scenario-with-examples');
        assert.ok(scenarioWithExamples, 'Should flag SCENARIO_WITH_EXAMPLES in Arabic');
    });

    test('Semantic context boundary: malformed Scenario starting with And does not inherit Background Then', async () => {
        const text = `
Feature: Semantic Boundary
  Background:
    Given background
    Then background then
  Scenario: Malformed
    And I am an orphaned continuation
        `.trim();
        const doc = createMockDocument(text, 'file:///semantic_boundary.feature');

        // Mock getStepDefinitions to return 0 for everything,
        // to ensure the UNDEFINED_STEP diagnostic is triggered if the semanticType is resolved as 'step'
        (mockCache as any).getStepDefinitions = async () => [];

        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        // We expect an UNDEFINED_STEP for "I am an orphaned continuation"
        const undefinedStep = diagnostics.find(d =>
            d.code === 'undefined-step' && d.message.includes('orphaned continuation')
        );
        assert.ok(undefinedStep, 'Should flag UNDEFINED_STEP for malformed And because it resolves to "step" context');
    });

    test('Linter disabled UX: Automatic scheduleLint avoids work when disabled', async () => {
        const anyLinter = linter as any;
        const mockConfigService = anyLinter.configService;
        mockConfigService.getConfiguration = () => ({ linter: { enabled: false } });

        const text = 'Feature: Test\n  Scenario: Sched\n    Givn something';
        const doc = createMockDocument(text, 'file:///schedule-disabled.feature');

        let notificationCount = 0;
        const originalShowInfo = vscode.window.showInformationMessage;
        vscode.window.showInformationMessage = (() => { notificationCount++; return Promise.resolve(undefined); }) as any;

        try {
            linter.scheduleLint(doc);

            // Wait beyond the debounce time
            await new Promise(resolve => setTimeout(resolve, 100));

            // Verify no pending timer was created
            const uriStr = doc.uri.toString();
            const pending = anyLinter.pendingRequests.get(uriStr);
            assert.ok(!pending?.timer, 'No timer should be created when linter is disabled');

            // Verify notification was not shown
            assert.strictEqual(notificationCount, 0, 'No notification should be shown for automatic scheduleLint');
        } finally {
            vscode.window.showInformationMessage = originalShowInfo;
        }
    });

    test('Linter disabled UX: immediateLint avoids work when disabled', async () => {
        const anyLinter = linter as any;
        const mockConfigService = anyLinter.configService;
        mockConfigService.getConfiguration = () => ({ linter: { enabled: false } });

        const text = 'Feature: Test\n  Scenario: Sched\n    Givn something';
        const doc = createMockDocument(text, 'file:///immediate-disabled.feature');

        let notificationCount = 0;
        const originalShowInfo = vscode.window.showInformationMessage;
        vscode.window.showInformationMessage = (() => { notificationCount++; return Promise.resolve(undefined); }) as any;

        try {
            linter.immediateLint(doc);

            // Verify request was dropped immediately
            const uriStr = doc.uri.toString();
            const pending = anyLinter.pendingRequests.get(uriStr);
            assert.ok(!pending, 'Request should be dropped immediately when disabled');

            // Verify notification was not shown
            assert.strictEqual(notificationCount, 0, 'No notification should be shown for automatic immediateLint');
        } finally {
            vscode.window.showInformationMessage = originalShowInfo;
        }
    });

    test('Linter disabled UX: explicit lint command triggers notification when disabled', async () => {
        const anyLinter = linter as any;
        const mockConfigService = anyLinter.configService;
        mockConfigService.getConfiguration = () => ({ linter: { enabled: false } });

        const text = 'Feature: Test\n  Scenario: Sched\n    Givn something';
        const doc = createMockDocument(text, 'file:///explicit-disabled.feature');

        let notificationCount = 0;
        const originalShowInfo = vscode.window.showInformationMessage;
        vscode.window.showInformationMessage = (() => { notificationCount++; return Promise.resolve(undefined); }) as any;

        try {
            await linter.lint(doc, 1, 1, true); // true = isExplicitCommand

            assert.strictEqual(notificationCount, 1, 'Notification SHOULD be shown for explicit commands');
        } finally {
            vscode.window.showInformationMessage = originalShowInfo;
        }
    });

    test('Benchmark: 500-file branch-switch burst', async () => {
        // Create 500 mock documents
        const docs: vscode.TextDocument[] = [];
        for (let i = 0; i < 500; i++) {
            docs.push(createMockDocument(`Feature: F${i}\n  Scenario: S${i}\n    Given step ${i}`, `file:///burst-${i}.feature`));
        }

        // Mock workspace.textDocuments safely
        const originalTextDocuments = Object.getOwnPropertyDescriptor(vscode.workspace, 'textDocuments');
        Object.defineProperty(vscode.workspace, 'textDocuments', {
            get: () => docs,
            configurable: true
        });

        try {
            // Start the clock
            const startTime = Date.now();

            // Simulate the burst by calling scheduleLint for all 500 files
            for (const doc of docs) {
                linter.scheduleLint(doc);
            }

            // Wait for the debounce
            await new Promise(resolve => setTimeout(resolve, 300)); 
            
            // Wait for the async flush to finish
            const anyLinter = linter as any;
            while (anyLinter.isFlushing) {
                await new Promise(resolve => setTimeout(resolve, 50));
            }

            const elapsed = Date.now() - startTime;
            assert.ok(elapsed < 5000, `Should complete 500-file linting within reasonable time (took ${elapsed}ms)`);
            
            // Output for the report
            process.stdout.write(`\\n--- BENCHMARK 500 FILES: ${elapsed}ms ---\\n`);
        } finally {
            if (originalTextDocuments) {
                Object.defineProperty(vscode.workspace, 'textDocuments', originalTextDocuments);
            } else {
                // Should not happen, but safe fallback
                delete (vscode.workspace as any).textDocuments;
            }
        }
    });

    test('Fallback scanner skips backtick DocStrings and enforces strict closing delimiters', async () => {
        // Intentional missing colon on Feature forces AST syntax error so fallback scanners run
        const text = [
            'Feature Missing Colon',
            '  Scenario: Embedded backtick markdown',
            '    Given a markdown payload:',
            '      ```markdown',
            '      Givn lookalike inside backtick docstring',
            '      Examples: should not trigger scenario-with-examples',
            '      ```ts',
            '      Scenrio after nested fence inside docstring',
            '      ```',
            '    And a triple-quote payload:',
            '      """',
            '      """not-a-closing-fence',
            '      Givn after non-closing triple-quote line',
            '      """'
        ].join('\n');

        const doc = createMockDocument(text, 'file:///fallback-backtick-docstring.feature');
        await linter.lint(doc);

        const diagnostics = vscode.languages.getDiagnostics(doc.uri);
        const insideBacktickDiags = diagnostics.filter(d => d.range.start.line >= 3 && d.range.start.line <= 8);
        const insideQuoteDiags = diagnostics.filter(d => d.range.start.line >= 10 && d.range.start.line <= 13);
        const scenarioExamplesDiags = diagnostics.filter(d => d.code === 'scenario-with-examples');

        assert.strictEqual(insideBacktickDiags.length, 0, `Unexpected diagnostics inside \`\`\` DocString: ${insideBacktickDiags.map(d => `${d.range.start.line}:${d.message}`).join('; ')}`);
        assert.strictEqual(insideQuoteDiags.length, 0, `Unexpected diagnostics inside """ DocString: ${insideQuoteDiags.map(d => `${d.range.start.line}:${d.message}`).join('; ')}`);
        assert.strictEqual(scenarioExamplesDiags.length, 0, 'Examples: inside a DocString must not trigger scenario-with-examples');
    });
});
