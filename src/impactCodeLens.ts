import * as vscode from 'vscode';
import { WorkspaceGraph } from './graph';
import { GherkinPowerToolsCommands } from './commands';
import { ImpactAnalyzer } from './impactAnalysis';
import { parsePythonDecorators } from './tokenizer';
import { ResourceIdentity } from './utils/resourceIdentity';

class ImpactCodeLens extends vscode.CodeLens {
    constructor(
        range: vscode.Range,
        public readonly defId: string
    ) {
        super(range);
    }
}

export class ImpactCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
    private onDidChangeCodeLensesEmitter = new vscode.EventEmitter<void>();
    public readonly onDidChangeCodeLenses = this.onDidChangeCodeLensesEmitter.event;
    private disposed = false;

    private analyzer: ImpactAnalyzer;

    constructor(
        private graph: WorkspaceGraph
    ) {
        this.analyzer = new ImpactAnalyzer(graph);
    }

    public refresh() {
        if (!this.disposed) {
            this.onDidChangeCodeLensesEmitter.fire();
        }
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.onDidChangeCodeLensesEmitter.dispose();
    }

    public provideCodeLenses(
        document: vscode.TextDocument,
        token: vscode.CancellationToken
    ): vscode.CodeLens[] {
        const enabled = vscode.workspace
            .getConfiguration('gherkinPowerTools', document.uri)
            .get<boolean>('impactAnalysis.enabled', true);
        if (enabled === false) {
            return [];
        }

        const lenses: vscode.CodeLens[] = [];
        const uriStr = ResourceIdentity.getCanonicalUriString(document.uri);

        const allDefs = this.graph.currentGeneration.getAllStepDefNodes().filter(d => d.uri === uriStr);
        if (allDefs.length === 0) return [];

        const decorators = parsePythonDecorators(document.getText());
        const matchedDefs = new Set<string>();

        for (const dec of decorators) {
            if (token.isCancellationRequested) {
                return lenses;
            }

            const def =
                allDefs.find(d => d.line === dec.startLine && !matchedDefs.has(d.id)) ??
                allDefs.find(d => d.pattern === dec.argumentText && !matchedDefs.has(d.id));
            if (!def) continue;

            matchedDefs.add(def.id);
            const range = new vscode.Range(dec.startLine, 0, dec.startLine, 0);
            lenses.push(new ImpactCodeLens(range, def.id));
        }

        return lenses;
    }

    public resolveCodeLens(
        lens: vscode.CodeLens,
        token: vscode.CancellationToken
    ): vscode.CodeLens | null {
        if (token.isCancellationRequested) return null;
        if (!(lens instanceof ImpactCodeLens)) return lens;

        const report = this.analyzer.calculateImpact(lens.defId);
        const scenarioLabel = `${report.affectedScenarios} Scenario${report.affectedScenarios === 1 ? '' : 's'}`;
        const outlineSuffix =
            report.affectedOutlineRows > 0
                ? `, ${report.affectedOutlineRows} Outline Row${report.affectedOutlineRows === 1 ? '' : 's'}`
                : '';
        const incompleteSuffix = report.isIncomplete ? ' · incomplete' : '';

        let title = '';
        if (report.isAmbiguous) {
            title = `Impact: Ambiguous (${scenarioLabel}${outlineSuffix}${incompleteSuffix})`;
        } else if (report.affectedScenarios > 0) {
            title = `Impact: ${report.severity} (${scenarioLabel}${outlineSuffix}${incompleteSuffix})`;
        } else if (report.isIncomplete) {
            title = `Impact: Uncertain (Unsupported Matcher)`;
        } else {
            title = `Impact: Unused`;
        }

        lens.command = {
            title,
            command: GherkinPowerToolsCommands.showImpactDetails.id,
            arguments: [report]
        };

        return lens;
    }
}
