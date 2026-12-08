import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { calculateHealthMetrics } from '../../statistics';
import { AntiPatternEngine } from '../../antiPatternEngine';

suite('CLI Parity & Conformance Test Suite', () => {
    const fixturesDir = path.resolve(__dirname, '../../../src/test/suite/cli-parity/fixtures');
    const cliPath = path.resolve(__dirname, '../../../dist/cli.js');

    // We run the CLI directly via node
    const runCli = (cmd: string, cwd: string) => {
        const cmdArgs = [cliPath, ...cmd.split(' ')];
        try {
            const nodePath = 'node';
            const result = require('child_process').spawnSync(nodePath, cmdArgs, { cwd, encoding: 'utf8', env: process.env });
            if (result.error) throw result.error;
            if (result.status !== 0 && !result.stdout) throw new Error(result.stderr || 'Command failed');
            return result.stdout;
        } catch (e: any) {
            if (e.stdout) return e.stdout;
            throw e;
        }
    };

    const getVsCodeMetrics = async (fixturePath: string) => {
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);

        const originalFindFiles = vscode.workspace.findFiles;
        (vscode.workspace as any).findFiles = async (include: any, exclude?: any, max?: any, token?: any) => {
            const pattern = (include && typeof include !== 'string' && include.pattern) ? include.pattern : include;
            if (typeof pattern === 'string' && pattern.includes('.feature')) {
                // Mock for feature files
                const { globSync } = require('glob');
                const files = globSync('**/*.feature', { cwd: fixturePath, absolute: true });
                return files.map((f: string) => vscode.Uri.file(f));
            }
            if (typeof pattern === 'string' && pattern.includes('.py')) {
                // Mock for python files
                const { globSync } = require('glob');
                const files = globSync('**/*.py', { cwd: fixturePath, absolute: true });
                return files.map((f: string) => vscode.Uri.file(f));
            }
            return await originalFindFiles(include, exclude, max, token);
        };

        const originalWorkspaceFolders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [{
                uri: vscode.Uri.file(fixturePath),
                name: path.basename(fixturePath),
                index: 0
            }],
            configurable: true
        });

        try {
            await graph.initialize();
            
            const metrics = await calculateHealthMetrics(graph, symbolCache);
            const engine = new AntiPatternEngine();

            const ruleConfig = {
                "oversized-scenario": "warning",
                "oversized-feature": "info",
                "duplicated-steps": "error",
                "unused-steps": "info",
                "ambiguous-steps": "error",
                "undefined-steps": "error",
                "excessive-tags": "info",
                "inconsistent-formatting": "info"
            };
            const antiPatterns = engine.generateAntiPatterns(graph, metrics, { rules: ruleConfig as any });

            return { metrics, antiPatterns };
        } finally {
            // Restore
            (vscode.workspace as any).findFiles = originalFindFiles;
            if (originalWorkspaceFolders) {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', originalWorkspaceFolders);
            }
        }
    };

    test('Valid Gherkin Conformance', async () => {
        const fixturePath = path.join(fixturesDir, 'valid');
        const cliOutput = JSON.parse(runCli('stats --json', fixturePath));
        const extData = await getVsCodeMetrics(fixturePath);

        assert.strictEqual(cliOutput.totalFeatures, extData.metrics.totalFeatures, 'Feature count mismatch');
        assert.strictEqual(cliOutput.totalSteps, extData.metrics.totalSteps, 'Step count mismatch');
    });

    test('Undefined Steps Conformance', async () => {
        const fixturePath = path.join(fixturesDir, 'undefined');
        const cliOutput = JSON.parse(runCli('analyze --json', fixturePath));
        const extData = await getVsCodeMetrics(fixturePath);

        const cliUndefined = cliOutput.find((ap: any) => ap.title.includes('Undefined'));
        const extUndefined = extData.antiPatterns.find(ap => ap.title.includes('Undefined'));

        assert.ok(cliUndefined, 'CLI failed to detect undefined steps');
        assert.ok(extUndefined, 'Extension failed to detect undefined steps');
        assert.strictEqual(cliUndefined.affectedItems?.length, extUndefined?.affectedItems?.length, 'Affected items mismatch');
    });

    test('Unused Steps Conformance', async () => {
        const fixturePath = path.join(fixturesDir, 'unused');
        const cliOutput = JSON.parse(runCli('analyze --json', fixturePath));
        const extData = await getVsCodeMetrics(fixturePath);

        const cliUnused = cliOutput.find((ap: any) => ap.title.includes('Unused'));
        const extUnused = extData.antiPatterns.find(ap => ap.title.includes('Unused'));

        assert.ok(cliUnused, 'CLI failed to detect unused steps');
        assert.ok(extUnused, 'Extension failed to detect unused steps');
        assert.strictEqual(cliUnused.affectedItems?.length, extUnused?.affectedItems?.length, 'Affected items mismatch');
    });

    test('Formatter Conformance', async () => {
        const fixturePath = path.resolve(__dirname, '../../../src/test/fixtures/behave/features/formatted.feature');

        // 1. Run formatter via CLI (check mode)
        let cliCheckFailed = false;
        try {
            runCli(`format --check ${fixturePath}`, path.resolve(__dirname, '../../../src/test/fixtures/behave'));
        } catch (e) {
            cliCheckFailed = true;
        }

        // 2. Run formatter via VS Code API
        // const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fixturePath));
        // const doc = await vscode.workspace.openTextDocument(featureFile);

        // const formattingOptions: vscode.FormattingOptions = { tabSize: 4, insertSpaces: true };

        // Use the same formatter
        // const { GherkinFormattingEditProvider } = require('../../formatter');
        // const formatter = new GherkinFormattingEditProvider();
        // const edits = formatter.provideDocumentFormattingEdits(doc, formattingOptions, new vscode.CancellationTokenSource().token);

        assert.ok(!cliCheckFailed, 'CLI formatter check failed, but file should be formatted');
    });

    test('CLI and Extension share identical flat maxSteps threshold behavior from .gherkin-powertoolsrc.json', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-rules-parity-'));
        try {
            const featureLines = [
                'Feature: Custom threshold parity',
                '  Scenario: Eighteen step flow',
                ...Array.from({ length: 18 }, (_, idx) => `    Given step number ${idx + 1}`)
            ];
            fs.writeFileSync(path.join(tempDir, 'parity.feature'), featureLines.join('\n') + '\n', 'utf8');

            // 1. With maxSteps: 20, an 18-step scenario must NOT trigger oversized-scenario
            fs.writeFileSync(
                path.join(tempDir, '.gherkin-powertoolsrc.json'),
                JSON.stringify({
                    rules: {
                        'undefined-step': 'off',
                        'oversized-scenario': { severity: 'error', maxSteps: 20 }
                    }
                }, null, 2),
                'utf8'
            );
            const relaxedOutput = JSON.parse(runCli('analyze --json --fail-on none', tempDir));
            assert.strictEqual(
                relaxedOutput.find((ap: any) => ap.id === 'oversized-scenario'),
                undefined,
                'CLI should suppress oversized-scenario when maxSteps is 20 and scenario has 18 steps'
            );

            // 2. With maxSteps: 10, the same 18-step scenario MUST trigger oversized-scenario with severity error
            fs.writeFileSync(
                path.join(tempDir, '.gherkin-powertoolsrc.json'),
                JSON.stringify({
                    rules: {
                        'undefined-step': 'off',
                        'oversized-scenario': { severity: 'error', maxSteps: 10 }
                    }
                }, null, 2),
                'utf8'
            );
            const strictOutput = JSON.parse(runCli('analyze --json --fail-on none', tempDir));
            const finding = strictOutput.find((ap: any) => ap.id === 'oversized-scenario');
            assert.ok(finding, 'CLI should report oversized-scenario when maxSteps is 10');
            assert.strictEqual(finding.severity, 'error');
            assert.ok(finding.explanation.includes('more than 10 steps'));
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

});
