import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { GherkinFormattingEditProvider } from '../../formatter';
import { astRepository } from '../../ast';
import { ConfigurationService } from '../../configuration';
import { parseGherkin } from '../../parser';
import {
    compareSemanticGherkinAst,
    isLosslessJsonForFormatting,
    projectSemanticGherkinAst
} from '../../utils/gherkinSemanticEquivalence';

let nextDocVersion = 1;

function createFakeDoc(text: string, eol: '\n' | '\r\n' = '\n', uriPath = '/fmt-sem/sample.feature'): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri: vscode.Uri.file(uriPath),
        version: nextDocVersion++,
        eol: eol === '\r\n' ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF,
        lineCount: lines.length,
        getText: (range?: vscode.Range) => {
            if (!range) {
                return text;
            }
            const sliced = lines.slice(range.start.line, range.end.line + 1);
            if (sliced.length === 1) {
                return sliced[0].slice(range.start.character, range.end.character);
            }
            sliced[0] = sliced[0].slice(range.start.character);
            sliced[sliced.length - 1] = sliced[sliced.length - 1].slice(0, range.end.character);
            return sliced.join(eol);
        },
        lineAt: (lineOrPos: number | vscode.Position) => {
            const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const lineText = lines[idx] ?? '';
            return {
                lineNumber: idx,
                text: lineText,
                range: new vscode.Range(idx, 0, idx, lineText.length),
                rangeIncludingLineBreak: new vscode.Range(idx, 0, idx, lineText.length),
                firstNonWhitespaceCharacterIndex: Math.max(0, lineText.search(/\S/)),
                isEmptyOrWhitespace: lineText.trim().length === 0
            };
        }
    } as unknown as vscode.TextDocument;
}

function createProvider(overrides?: Partial<{
    stepIndentation: number;
    alignTableToKeyword: boolean;
    formatJson: 'tagged' | 'auto' | 'off';
    tagsFormat: 'wrap' | 'singleLine';
    tagsSort: 'preserve' | 'alphabetical';
    emptyLinesBetweenScenarios: number;
    formatterEnabled: boolean;
}>): GherkinFormattingEditProvider {
    const configService = {
        getConfiguration: () => ({
            indentation: { steps: overrides?.stepIndentation ?? 4 },
            tables: { alignToKeyword: overrides?.alignTableToKeyword ?? true },
            docStrings: {
                alignToKeyword: true,
                formatJson: overrides?.formatJson ?? 'auto'
            },
            tags: {
                format: overrides?.tagsFormat ?? 'wrap',
                sort: overrides?.tagsSort ?? 'preserve'
            },
            emptyLines: { betweenScenarios: overrides?.emptyLinesBetweenScenarios ?? 1 },
            formatter: { enabled: overrides?.formatterEnabled ?? true }
        })
    } as unknown as ConfigurationService;
    return new GherkinFormattingEditProvider(configService);
}

const ACTIVE_TOKEN = { isCancellationRequested: false } as vscode.CancellationToken;

suite('Formatter Semantic Content Preservation Test Suite', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Normal success case: semantic AST before and after formatting is strictly equivalent (layout-only changes)', async () => {
        const provider = createProvider({ tagsSort: 'preserve', formatJson: 'auto' });
        const input = [
            '# Header comment',
            '@billing @priority',
            'Feature: Invoice Processing',
            '  Generates and validates customer invoices.',
            '  Background:',
            '    Given the ledger is initialized',
            '  # Rule section',
            '  @tax',
            '  Rule: Tax calculation',
            '    Scenario Outline: Regional VAT',
            '      When an invoice is generated for "<region>"',
            '        | field | value |',
            '        | currency | EUR |',
            '      Then the VAT rate is "<rate>"',
            '      Examples:',
            '        | region | rate |',
            '        | ES | 21% |',
            ''
        ].join('\n');

        const doc = createFakeDoc(input);
        const edits = await provider.provideDocumentFormattingEdits(doc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(edits.length, 1);
        const formatted = edits[0].newText;

        const beforeAst = await parseGherkin(input);
        const afterAst = await parseGherkin(formatted);
        assert.strictEqual(beforeAst.errors.length, 0);
        assert.strictEqual(afterAst.errors.length, 0);

        const comparison = compareSemanticGherkinAst(beforeAst.document!, afterAst.document!, {
            tagsSort: 'preserve',
            formatJson: 'auto'
        });
        assert.strictEqual(comparison.equivalent, true, `Unexpected semantic drift: ${comparison.reason}`);

        // Second pass returns zero edits
        const pass2 = await provider.provideDocumentFormattingEdits(createFakeDoc(formatted), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(pass2.length, 0);
    });

    test('Multiline DocStrings preserve exact text, indentation, Markdown hashes/pipes, and unsafe JSON numbers or duplicate keys', async () => {
        const provider = createProvider({ formatJson: 'auto' });

        assert.strictEqual(isLosslessJsonForFormatting('{"ok": true, "count": 42}'), true);
        assert.strictEqual(isLosslessJsonForFormatting('{"id": 9007199254740993}'), false, '64-bit integer must not lose precision');
        assert.strictEqual(isLosslessJsonForFormatting('{"price": 10.00}'), false, 'Trailing decimal zero must be preserved');
        assert.strictEqual(isLosslessJsonForFormatting('{"a": 1, "a": 2}'), false, 'Duplicate JSON keys must not be dropped');

        const input = [
            'Feature: Multiline DocStrings',
            '  Scenario: Preserve payloads',
            '    Given a markdown document:',
            '      """markdown',
            '      # Heading inside DocString',
            '      | not | a | gherkin table |',
            '        indented line',
            '      trailing spaces   ',
            '      """',
            '    And a 64-bit JSON payload:',
            '      """json',
            '      {"id": 9007199254740993, "price": 10.00}',
            '      """',
            '    And a duplicate-key JSON payload:',
            '      """json',
            '      {"a": 1, "a": 2}',
            '      """',
            '    And a normal lossless JSON payload:',
            '      """json',
            '      {"b":2,"a":1}',
            '      """',
            ''
        ].join('\n');

        const edits = await provider.provideDocumentFormattingEdits(createFakeDoc(input), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(edits.length, 1);
        const formatted = edits[0].newText;

        assert.ok(formatted.includes('9007199254740993'), 'Unsafe 64-bit integer must not be corrupted to ...992');
        assert.ok(formatted.includes('10.00'), 'Decimal literal formatting must be preserved');
        assert.ok(formatted.includes('{"a": 1, "a": 2}'), 'Duplicate JSON keys must not be silently dropped');
        assert.ok(formatted.includes('"b": 2,\n'), 'Normal lossless JSON should still be pretty-printed');

        const beforeAst = await parseGherkin(input);
        const afterAst = await parseGherkin(formatted);
        const check = compareSemanticGherkinAst(beforeAst.document!, afterAst.document!, { formatJson: 'auto' });
        assert.strictEqual(check.equivalent, true, `Multiline DocString semantic mismatch: ${check.reason}`);

        const beforeSteps = projectSemanticGherkinAst(beforeAst.document!, { formatJson: 'off' }).feature!.children[0].scenario!.steps;
        const afterSteps = projectSemanticGherkinAst(afterAst.document!, { formatJson: 'off' }).feature!.children[0].scenario!.steps;
        assert.strictEqual(afterSteps[0].docString!.content, beforeSteps[0].docString!.content, 'Markdown DocString must match verbatim');
        assert.strictEqual(afterSteps[1].docString!.content, beforeSteps[1].docString!.content, '64-bit JSON DocString must match verbatim');
        assert.strictEqual(afterSteps[2].docString!.content, beforeSteps[2].docString!.content, 'Duplicate-key JSON DocString must match verbatim');
    });

    test('Escaped pipes, backslashes, Unicode/CJK/emoji, UTF-8 BOM, and inline tag/table comments are preserved losslessly', async () => {
        const provider = createProvider({ tagsSort: 'preserve' });

        const input = [
            '\uFEFF# language: es',
            '@humo # ticket-101',
            '@regresion # ticket-102',
            'Característica: Internacionalización y Escapes 🌍',
            '  Escenario: Valores Unicode y pipes escapados',
            '    Dado los siguientes registros:',
            '      | clave | valor | icono | # fila de cabecera',
            '      | pipe | a\\|b\\|c | 🚀 | # con pipes escapados',
            '      | ruta | C:\\\\Users\\\\café | 🔥 |',
            '      | salto | línea 1\\nlínea 2 | ✅ |',
            '      | cjk | 日本語テスト | 🧪 |',
            '      | barra_n | foo\\\\nbar | ok |',
            ''
        ].join('\r\n');

        const edits = await provider.provideDocumentFormattingEdits(createFakeDoc(input, '\r\n'), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(edits.length, 1);
        const formatted = edits[0].newText;

        assert.strictEqual(formatted.startsWith('\uFEFF'), true, 'Leading UTF-8 BOM must be preserved');
        assert.ok(formatted.includes('# ticket-101'), 'Inline comment from first tag line must be preserved');
        assert.ok(formatted.includes('# ticket-102'), 'Inline comment from second tag line must be preserved');
        assert.ok(formatted.includes('# fila de cabecera'), 'Inline comment on table header row must be preserved');
        assert.ok(formatted.includes('# con pipes escapados'), 'Inline comment on table body row must be preserved');

        const beforeAst = await parseGherkin(input);
        const afterAst = await parseGherkin(formatted);
        assert.strictEqual(afterAst.errors.length, 0);
        const check = compareSemanticGherkinAst(beforeAst.document!, afterAst.document!, { tagsSort: 'preserve' });
        assert.strictEqual(check.equivalent, true, `Unicode/escape semantic drift: ${check.reason}`);

        // Verify exact unescaped cell values match before and after
        const beforeRows = beforeAst.document!.feature!.children[0].scenario!.steps[0].dataTable!.rows.map(r => r.cells.map(c => c.value));
        const afterRows = afterAst.document!.feature!.children[0].scenario!.steps[0].dataTable!.rows.map(r => r.cells.map(c => c.value));
        assert.deepStrictEqual(afterRows, beforeRows);

        // Second pass must be strictly idempotent
        const pass2 = await provider.provideDocumentFormattingEdits(createFakeDoc(formatted, '\r\n'), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(pass2.length, 0, 'Preserved inline comments and BOM must remain idempotent on pass 2');
    });

    test('Failure paths: semantic AST guard detects regressions and aborts non-destructively, and malformed input leaves no inconsistent state', async () => {
        const provider = createProvider();

        // 1. Direct AST semantic mismatch detection
        const docA = (await parseGherkin('Feature: Demo\n  @smoke\n  Scenario: One\n    Given user enters "hello"\n')).document!;
        const docModifiedStep = (await parseGherkin('Feature: Demo\n  @smoke\n  Scenario: One\n    Given user enters "changed"\n')).document!;
        const docDroppedTag = (await parseGherkin('Feature: Demo\n  Scenario: One\n    Given user enters "hello"\n')).document!;
        const docAddedComment = (await parseGherkin('# extra\nFeature: Demo\n  @smoke\n  Scenario: One\n    Given user enters "hello"\n')).document!;

        assert.strictEqual(compareSemanticGherkinAst(docA, docModifiedStep).equivalent, false);
        assert.strictEqual(compareSemanticGherkinAst(docA, docDroppedTag).equivalent, false);
        assert.strictEqual(compareSemanticGherkinAst(docA, docAddedComment).equivalent, false);

        // 2. If semantic verification ever fails, provideDocumentFormattingEdits & range formatting abort non-destructively (return [])
        const verifyStub = sandbox.stub(provider, 'verifyFormattedDocumentSemantics').resolves({
            equivalent: false,
            reason: 'Simulated semantic regression'
        });

        const validMessy = 'Feature: Guard\nScenario: S\nGiven step\n';
        const docGuard = createFakeDoc(validMessy, '\n', '/fmt-sem/guard.feature');
        const abortedDocEdits = await provider.provideDocumentFormattingEdits(docGuard, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        const abortedRangeEdits = await provider.provideDocumentRangeFormattingEdits(
            docGuard,
            new vscode.Range(0, 0, 2, 10),
            {} as vscode.FormattingOptions,
            ACTIVE_TOKEN
        );
        assert.strictEqual(abortedDocEdits.length, 0, 'Document formatter must abort with 0 edits when semantic guard fails');
        assert.strictEqual(abortedRangeEdits.length, 0, 'Range formatter must abort with 0 edits when semantic guard fails');
        verifyStub.restore();

        // 3. Malformed Gherkin inputs do not trigger destructive recovery and leave clean state for later valid formatting
        const malformedInputs = [
            'Feature Missing Colon\n  Scenario: S\n    Given step\n',
            'Feature: Unclosed\n  Scenario: S\n    Given text:\n      """\n      unterminated',
            'Feature: Broken Table\n  Scenario: S\n    Given data:\n      | a | b |\n      | only_one |\n',
            'Feature: Broken\n  Given orphan step outside scenario\n'
        ];
        for (const bad of malformedInputs) {
            const badDoc = createFakeDoc(bad, '\n', '/fmt-sem/guard.feature');
            const edits = await provider.provideDocumentFormattingEdits(badDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
            assert.strictEqual(edits.length, 0, 'Malformed input must never be destructively rewritten');
        }

        // Valid formatting on the same URI still succeeds cleanly afterwards
        const recoveredEdits = await provider.provideDocumentFormattingEdits(
            createFakeDoc(validMessy, '\n', '/fmt-sem/guard.feature'),
            {} as vscode.FormattingOptions,
            ACTIVE_TOKEN
        );
        assert.strictEqual(recoveredEdits.length, 1);
        assert.strictEqual(recoveredEdits[0].newText, 'Feature: Guard\n\n  Scenario: S\n      Given step\n');
    });

    test('formatDocumentWithResult distinguishes unchanged, changed, disabled, parse_error, semantic_rejected, and cancelled while keeping VS Code API conservative', async () => {
        const provider = createProvider();
        const getAstSpy = sandbox.spy(astRepository, 'getAST');

        const cleanDoc = createFakeDoc(
            'Feature: Clean\n\n  Scenario: Ok\n      Given a step\n',
            '\n',
            '/fmt-sem/result-clean.feature'
        );
        const unchangedRes = await provider.formatDocumentWithResult(cleanDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(unchangedRes.status, 'unchanged');
        assert.strictEqual(unchangedRes.edits.length, 0);
        assert.strictEqual(getAstSpy.callCount, 1, 'formatDocumentWithResult must reuse astRepository.getAST once per call');

        const messyDoc = createFakeDoc(
            'Feature: Messy\nScenario: Bad indent\nGiven a step\n',
            '\n',
            '/fmt-sem/result-messy.feature'
        );
        const changedRes = await provider.formatDocumentWithResult(messyDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(changedRes.status, 'changed');
        assert.strictEqual(changedRes.edits.length, 1);

        const disabledProvider = createProvider({ formatterEnabled: false });
        const disabledRes = await disabledProvider.formatDocumentWithResult(messyDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(disabledRes.status, 'disabled');
        assert.strictEqual(disabledRes.edits.length, 0);
        assert.ok(disabledRes.reason && disabledRes.reason.toLowerCase().includes('disabled'));
        assert.strictEqual(
            (await disabledProvider.provideDocumentFormattingEdits(messyDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN)).length,
            0
        );

        const unclosedDoc = createFakeDoc(
            'Feature: Broken\n  Scenario: Unclosed\n    Given payload:\n      """json\n      {"a": 1}',
            '\n',
            '/fmt-sem/result-unclosed.feature'
        );
        const parseErrRes = await provider.formatDocumentWithResult(unclosedDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(parseErrRes.status, 'parse_error');
        assert.strictEqual(parseErrRes.edits.length, 0);
        assert.ok(parseErrRes.reason && /parse error/i.test(parseErrRes.reason));
        assert.strictEqual(
            (await provider.provideDocumentFormattingEdits(unclosedDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN)).length,
            0,
            'VS Code provideDocumentFormattingEdits must stay conservative and return [] on parse errors'
        );

        const verifyStub = sandbox.stub(provider, 'verifyFormattedDocumentSemantics').resolves({
            equivalent: false,
            reason: 'Simulated AST drift'
        });
        const semanticRejRes = await provider.formatDocumentWithResult(messyDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(semanticRejRes.status, 'semantic_rejected');
        assert.strictEqual(semanticRejRes.edits.length, 0);
        assert.ok(semanticRejRes.reason && semanticRejRes.reason.includes('Simulated AST drift'));
        assert.strictEqual(
            (await provider.provideDocumentFormattingEdits(messyDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN)).length,
            0,
            'VS Code provideDocumentFormattingEdits must stay conservative and return [] on semantic rejection'
        );
        verifyStub.restore();

        const cancelledRes = await provider.formatDocumentWithResult(
            messyDoc,
            {} as vscode.FormattingOptions,
            { isCancellationRequested: true } as vscode.CancellationToken
        );
        assert.strictEqual(cancelledRes.status, 'cancelled');
        assert.strictEqual(cancelledRes.edits.length, 0);
    });

    test('CLI format --check distinguishes clean, reformat-needed, unparseable, disabled, and mixed batches without modifying files', () => {
        const repoRoot = path.resolve(__dirname, '../../..');
        const buildScript = path.join(repoRoot, 'scripts', 'build-npm-cli.js');
        const distCliJs = path.join(repoRoot, 'dist-cli', 'cli.js');
        const nodeExecutable = process.env.npm_node_execpath || 'node';
        cp.execFileSync(nodeExecutable, [buildScript], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
        assert.ok(fs.existsSync(distCliJs), `Expected built CLI bundle at ${distCliJs}`);

        const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-fmt-check-')));
        const runCliCheck = (args: string[], cwd: string): cp.SpawnSyncReturns<string> =>
            cp.spawnSync(nodeExecutable, [distCliJs, ...args], {
                cwd,
                encoding: 'utf8',
                shell: false,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            });

        try {
            const featuresDir = path.join(tempRoot, 'features');
            fs.mkdirSync(featuresDir, { recursive: true });

            const cleanContent = [
                'Feature: Clean formatting',
                '',
                '  Scenario: Already aligned',
                '      Given a valid step',
                ''
            ].join('\n');
            const messyContent = [
                'Feature: Needs formatting',
                'Scenario: Tight layout',
                'Given a step with wrong indentation',
                ''
            ].join('\n');
            const invalidContent = [
                'Feature: Unclosed DocString',
                '  Scenario: Broken payload',
                '    Given a JSON body:',
                '      """json',
                '      {"ok": true}'
            ].join('\n');

            const cleanFile = path.join(featuresDir, 'clean.feature');
            const messyFile = path.join(featuresDir, 'messy.feature');
            const invalidFile = path.join(featuresDir, 'invalid.feature');

            fs.writeFileSync(cleanFile, cleanContent, 'utf8');
            fs.writeFileSync(messyFile, messyContent, 'utf8');
            fs.writeFileSync(invalidFile, invalidContent, 'utf8');

            const cleanBytesBefore = fs.readFileSync(cleanFile);
            const messyBytesBefore = fs.readFileSync(messyFile);
            const invalidBytesBefore = fs.readFileSync(invalidFile);

            // 1. Clean file -> exit 0, untouched bytes
            const cleanRes = runCliCheck(['format', '--check', 'features/clean.feature'], tempRoot);
            assert.strictEqual(cleanRes.status, 0, `Clean file should exit 0, got ${cleanRes.status} stderr=${cleanRes.stderr}`);
            assert.ok(cleanRes.stdout.includes('All files are properly formatted.'), `Expected compliant summary, got: ${cleanRes.stdout}`);
            assert.strictEqual(Buffer.compare(fs.readFileSync(cleanFile), cleanBytesBefore), 0, 'Clean file bytes must not change');

            // 2. Reformat-needed file -> exit 1, never writes
            const messyRes = runCliCheck(['format', '--check', 'features/messy.feature'], tempRoot);
            assert.strictEqual(messyRes.status, 1, `Unformatted file should exit 1, got ${messyRes.status}`);
            assert.ok(messyRes.stdout.includes('features/messy.feature needs formatting.'), `Expected relative path on stdout, got: ${messyRes.stdout}`);
            assert.strictEqual(Buffer.compare(fs.readFileSync(messyFile), messyBytesBefore), 0, 'format --check must never modify messy file');

            // 3. Invalid file (unclosed """json DocString) -> non-zero exit 1, relative path + reason on stderr, exact bytes preserved
            const invalidRes = runCliCheck(['format', '--check', 'features/invalid.feature'], tempRoot);
            assert.strictEqual(
                invalidRes.status,
                1,
                `Unparseable file must exit 1, got ${invalidRes.status} stdout=${invalidRes.stdout} stderr=${invalidRes.stderr}`
            );
            assert.strictEqual(
                invalidRes.stdout.includes('All files are properly formatted.'),
                false,
                `Unparseable file must never be reported as compliant: ${invalidRes.stdout}`
            );
            assert.ok(
                invalidRes.stderr.includes('features/invalid.feature'),
                `Expected relative path in stderr, got: ${invalidRes.stderr}`
            );
            assert.match(
                invalidRes.stderr,
                /parse error|unexpected end of file|eof/i,
                `Expected parse failure reason in stderr, got: ${invalidRes.stderr}`
            );
            assert.strictEqual(Buffer.compare(fs.readFileSync(invalidFile), invalidBytesBefore), 0, 'Invalid file bytes must remain intact');

            // 4. Mixed batch (clean + messy + invalid) -> exit 1, differentiates verified/unformatted/skipped/failed, zero writes
            const mixedRes = runCliCheck(
                ['format', '--check', 'features/clean.feature', 'features/messy.feature', 'features/invalid.feature'],
                tempRoot
            );
            assert.strictEqual(mixedRes.status, 1, `Mixed batch must exit 1, got ${mixedRes.status}`);
            assert.ok(mixedRes.stdout.includes('features/messy.feature needs formatting.'), `Expected unformatted file notice: ${mixedRes.stdout}`);
            assert.ok(mixedRes.stderr.includes('features/invalid.feature'), `Expected invalid file path on stderr: ${mixedRes.stderr}`);
            assert.ok(mixedRes.stderr.includes('1 verified'), `Expected verified count in summary: ${mixedRes.stderr}`);
            assert.ok(mixedRes.stderr.includes('1 unformatted'), `Expected unformatted count in summary: ${mixedRes.stderr}`);
            assert.ok(mixedRes.stderr.includes('0 skipped'), `Expected skipped count in summary: ${mixedRes.stderr}`);
            assert.ok(mixedRes.stderr.includes('1 failed'), `Expected failed count in summary: ${mixedRes.stderr}`);
            assert.strictEqual(Buffer.compare(fs.readFileSync(cleanFile), cleanBytesBefore), 0);
            assert.strictEqual(Buffer.compare(fs.readFileSync(messyFile), messyBytesBefore), 0);
            assert.strictEqual(Buffer.compare(fs.readFileSync(invalidFile), invalidBytesBefore), 0);

            // 5. Formatter disabled via config -> skipped files are never reported as compliant
            const disabledRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-fmt-disabled-')));
            try {
                fs.mkdirSync(path.join(disabledRoot, 'features'), { recursive: true });
                fs.writeFileSync(
                    path.join(disabledRoot, '.gherkin-powertoolsrc.json'),
                    JSON.stringify({ formatter: { enabled: false } }, null, 2),
                    'utf8'
                );
                const disabledFeature = path.join(disabledRoot, 'features', 'skipped.feature');
                fs.writeFileSync(disabledFeature, messyContent, 'utf8');
                const skippedBytesBefore = fs.readFileSync(disabledFeature);

                const disabledRes = runCliCheck(['format', '--check', 'features/skipped.feature'], disabledRoot);
                assert.strictEqual(disabledRes.status, 0, `Disabled formatter skip should not crash, got ${disabledRes.status} stderr=${disabledRes.stderr}`);
                assert.strictEqual(
                    disabledRes.stdout.includes('All files are properly formatted.'),
                    false,
                    `Skipped file must never be reported as compliant: ${disabledRes.stdout}`
                );
                assert.ok(disabledRes.stderr.includes('features/skipped.feature'), `Expected skipped relative path on stderr: ${disabledRes.stderr}`);
                assert.ok(disabledRes.stderr.includes('0 verified'), `Expected 0 verified in skipped summary: ${disabledRes.stderr}`);
                assert.ok(disabledRes.stderr.includes('1 skipped'), `Expected 1 skipped in skipped summary: ${disabledRes.stderr}`);
                assert.ok(disabledRes.stderr.includes('0 failed'), `Expected 0 failed in skipped summary: ${disabledRes.stderr}`);
                assert.strictEqual(Buffer.compare(fs.readFileSync(disabledFeature), skippedBytesBefore), 0);
            } finally {
                fs.rmSync(disabledRoot, { recursive: true, force: true });
            }
        } finally {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        }
    });
});
