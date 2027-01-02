import * as vscode from 'vscode';
import { GherkinFormattingEditProvider } from '../formatter';
import { ConfigurationService } from '../configuration';
import { astRepository } from '../ast';
import { logger } from '../logger';

/**
 * Sample Gherkin feature opened on demand by the Execution Inspector walkthrough.
 * Designed to preview Scenario and Scenario Outline Examples structure without
 * writing workspace files, executing tests, or forcing the Inspector panel open.
 */
export const EXECUTION_INSPECTOR_SAMPLE_FEATURE = [
    '# Execution Inspector Walkthrough Sample (read-only untitled preview)',
    '# Save into a workspace folder (for example, features/checkout_inspector_demo.feature)',
    '# alongside Python Behave or pytest-bdd step definitions when you are ready to run tests from Testing.',
    '',
    'Feature: Checkout Pricing Walkthrough Sample',
    '  Verify cart totals and tier discounts before inspecting results in Execution Inspector.',
    '',
    '  @smoke',
    '  Scenario: Apply standard shipping to an order',
    '    Given a cart with subtotal 50 EUR',
    '    When standard shipping is calculated',
    '    Then the order total should be 55 EUR',
    '',
    '  @regression',
    '  Scenario Outline: Apply loyalty discount by customer tier',
    '    Given a "<tier>" customer with cart subtotal <subtotal> <currency>',
    '    When checkout pricing is evaluated',
    '    Then the final total should be <expected> <currency>',
    '',
    '    Examples: Standard currencies',
    '      | tier     | subtotal | currency | expected |',
    '      | standard | 100      | EUR      | 100      |',
    '      | silver   | 100      | EUR      | 95       |',
    '      | gold     | 100      | USD      | 90       |',
    ''
].join('\n');

/**
 * Companion minimal Python Behave step definitions matching EXECUTION_INSPECTOR_SAMPLE_FEATURE.
 */
export const EXECUTION_INSPECTOR_SAMPLE_STEPS = [
    'from behave import given, when, then',
    '',
    '@given("a cart with subtotal {subtotal:d} EUR")',
    'def step_cart_subtotal(context, subtotal):',
    '    context.subtotal = subtotal',
    '',
    '@when("standard shipping is calculated")',
    'def step_standard_shipping(context):',
    '    context.total = context.subtotal + 5',
    '',
    '@then("the order total should be {expected:d} EUR")',
    'def step_order_total(context, expected):',
    '    assert context.total == expected',
    '',
    '@given(\'a "{tier}" customer with cart subtotal {subtotal:d} {currency}\')',
    'def step_tier_customer(context, tier, subtotal, currency):',
    '    context.tier = tier',
    '    context.subtotal = subtotal',
    '    context.currency = currency',
    '',
    '@when("checkout pricing is evaluated")',
    'def step_evaluate_pricing(context):',
    '    discounts = {"standard": 0, "silver": 5, "gold": 10}',
    '    context.final_total = context.subtotal - discounts.get(context.tier, 0)',
    '',
    '@then("the final total should be {expected:d} {currency}")',
    'def step_final_total(context, expected, currency):',
    '    assert context.final_total == expected and context.currency == currency',
    ''
].join('\n');

/**
 * Opens an untitled read-only sample `.feature` document beside the active editor/walkthrough.
 * Guarantees zero automatic test execution, zero filesystem writes, and zero forced panel opening.
 */
export async function openExecutionInspectorSampleFeature(): Promise<vscode.TextEditor | undefined> {
    try {
        const document = await vscode.workspace.openTextDocument({
            content: EXECUTION_INSPECTOR_SAMPLE_FEATURE,
            language: 'feature'
        });
        return await vscode.window.showTextDocument(document, {
            preview: false,
            viewColumn: vscode.ViewColumn.Beside
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`Failed to open Execution Inspector sample feature: ${message}`);
        void vscode.window.showWarningMessage(
            `Could not open the sample feature preview: ${message}`
        );
        return undefined;
    }
}

/**
 * Registers commands specific to interactive walkthroughs and demos.
 * These commands inject messy content or provide simulated interactions.
 * 
 * @param formatter The active formatter provider
 * @param configService Configuration service
 * @returns Array of disposables
 */
export function registerWalkthroughCommands(
    formatter: GherkinFormattingEditProvider,
    configService: ConfigurationService
): vscode.Disposable[] {
    return [
        vscode.commands.registerCommand('gherkinPowerTools.execution.openSampleFeature', async () => {
            return openExecutionInspectorSampleFeature();
        }),

        vscode.commands.registerCommand('gherkinPowerTools.format', async () => {
            const isGherkinDoc = (doc: vscode.TextDocument) =>
                doc.languageId === 'feature' || doc.languageId === 'gherkin';
            let editor = vscode.window.activeTextEditor;
            if (!editor || !isGherkinDoc(editor.document)) {
                const featureEditor = vscode.window.visibleTextEditors.find(e => isGherkinDoc(e.document));
                if (featureEditor) {
                    editor = featureEditor;
                } else {
                    const messyGherkin = `Feature: Formatting Demo\n  Scenario: Look at this messy file\n  Given some precondition\n    When I perform an action\n        Then it should be formatted perfectly\n  | column 1 | col 2 |\n|val 1| value 2|\n`;
                    const document = await vscode.workspace.openTextDocument({
                        content: messyGherkin,
                        language: 'feature'
                    });
                    editor = await vscode.window.showTextDocument(document, { preview: false, viewColumn: vscode.ViewColumn.Beside });
                    
                    vscode.window.showInformationMessage("Auto-formatting document...");
                    await new Promise(resolve => setTimeout(resolve, 2000));
                }
            }

            const config = configService.getConfiguration(editor.document.uri);
            if (config.formatter?.enabled === false) {
                vscode.window.showWarningMessage("Formatting is disabled in settings.");
                return;
            }

            const initialVersion = editor.document.version;
            const cts = new vscode.CancellationTokenSource();
            let edits: vscode.TextEdit[] | undefined;
            try {
                edits = await formatter.provideDocumentFormattingEdits(editor.document, {} as any, cts.token);
            } finally {
                cts.dispose();
            }

            if (editor.document.isClosed || editor.document.version !== initialVersion) {
                return;
            }

            if (edits && edits.length > 0) {
                const applied = await editor.edit(editBuilder => {
                    for (const edit of edits!) {
                        editBuilder.replace(edit.range, edit.newText);
                    }
                });
                if (!applied) {
                    vscode.window.showWarningMessage("Formatting edits could not be applied because the document changed.");
                }
            } else {
                const { errors } = await astRepository.getAST(editor.document);
                if (errors.length > 0) {
                    vscode.window.showWarningMessage("Cannot format document with syntax errors. Check diagnostics.");
                } else {
                    vscode.window.showInformationMessage("Document is already formatted.");
                }
            }
        }),

        vscode.commands.registerCommand('gherkinPowerTools.demoQuickFix', async () => {
            let editor = vscode.window.activeTextEditor;
            if (editor && editor.document.languageId === 'feature') {
                vscode.commands.executeCommand('editor.action.quickFix');
                return;
            }
            const messyGherkin = `Feature: Quick Fix Demo\n  Scenario: Missing steps\n    Given this step does not exist in Python\n`;
            const document = await vscode.workspace.openTextDocument({
                content: messyGherkin,
                language: 'feature'
            });
            editor = await vscode.window.showTextDocument(document, { preview: false, viewColumn: vscode.ViewColumn.Beside });
            
            // Move cursor to the undefined step
            const position = new vscode.Position(2, 10);
            editor.selection = new vscode.Selection(position, position);
            vscode.window.showInformationMessage("Press ⌘. (macOS) / Ctrl+. (Windows) or click the lightbulb to see Quick Fixes.");
            
            // Trigger quick fix menu automatically after a short delay
            setTimeout(() => {
                vscode.commands.executeCommand('editor.action.quickFix');
            }, 2000);
        }),

        vscode.commands.registerCommand('gherkinPowerTools.demoGoToDefinition', async () => {
            let editor = vscode.window.activeTextEditor;
            if (editor && editor.document.languageId === 'feature') {
                vscode.commands.executeCommand('editor.action.revealDefinition');
                return;
            }
            vscode.window.showInformationMessage("To test Go to Definition, open a saved .feature file and right-click a step.");
        })
    ];
}
