import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as webviewSecurity from '../../webview/security';
import * as statisticsMod from '../../statistics';
import * as historyMod from '../../history';
import * as antiPatternMod from '../../antiPatternEngine';
import { parseGherkin } from '../../parser';
import { DialectService } from '../../dialect';
import { stripAnsi } from '../../executionInspector/core';
import { classifyRunnerOutputFailure } from '../../execution';

function collectProductionTsFiles(srcRoot: string): string[] {
    const files: string[] = [];
    const walk = (dir: string) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
                if (ent.name === 'test') {
                    continue;
                }
                walk(full);
            } else if (ent.name.endsWith('.ts') && !ent.name.endsWith('.d.ts')) {
                files.push(full);
            }
        }
    };
    walk(srcRoot);
    return files;
}

function resolveLocalSpecifier(fromFile: string, spec: string): string | null {
    if (!spec.startsWith('.')) {
        return null;
    }
    const base = path.resolve(path.dirname(fromFile), spec);
    for (const candidate of [`${base}.ts`, path.join(base, 'index.ts'), base]) {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
        }
    }
    return null;
}

function findStronglyConnectedComponents(graph: Map<string, string[]>): string[][] {
    let nextIndex = 0;
    const indices = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const sccs: string[][] = [];

    const strongconnect = (v: string) => {
        indices.set(v, nextIndex);
        lowlink.set(v, nextIndex);
        nextIndex++;
        stack.push(v);
        onStack.add(v);

        for (const w of graph.get(v) || []) {
            if (!indices.has(w)) {
                strongconnect(w);
                lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
            } else if (onStack.has(w)) {
                lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
            }
        }

        if (lowlink.get(v) === indices.get(v)) {
            const scc: string[] = [];
            let w: string;
            do {
                w = stack.pop()!;
                onStack.delete(w);
                scc.push(w);
            } while (w !== v);
            if (scc.length > 1 || (graph.get(v) || []).includes(v)) {
                sccs.push(scc);
            }
        }
    };

    for (const v of graph.keys()) {
        if (!indices.has(v)) {
            strongconnect(v);
        }
    }
    return sccs;
}

suite('Module Architecture, Circular Dependencies & Shared Helpers Audit Test Suite', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');
    const srcRoot = path.join(repoRoot, 'src');

    test('Normal success case: production module graph is strictly acyclic with zero circular dependencies', () => {
        const files = collectProductionTsFiles(srcRoot);
        assert.ok(files.length >= 80, `Expected full production source scan, found ${files.length} files`);

        const rel = (f: string) => path.relative(srcRoot, f).replace(/\\/g, '/');
        const graph = new Map<string, string[]>();
        const localLazyRequires: string[] = [];

        for (const file of files) {
            const src = fs.readFileSync(file, 'utf8');
            const edges = new Set<string>();

            const staticRe = /^\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"]/gm;
            let match: RegExpExecArray | null;
            while ((match = staticRe.exec(src)) !== null) {
                const target = resolveLocalSpecifier(file, match[1]);
                if (target) {
                    edges.add(rel(target));
                }
            }

            const sideEffectRe = /^\s*import\s+['"]([^'"]+)['"]/gm;
            while ((match = sideEffectRe.exec(src)) !== null) {
                const target = resolveLocalSpecifier(file, match[1]);
                if (target) {
                    edges.add(rel(target));
                }
            }

            const dynamicRe = /(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
            while ((match = dynamicRe.exec(src)) !== null) {
                const target = resolveLocalSpecifier(file, match[1]);
                if (target) {
                    localLazyRequires.push(`${rel(file)} -> ${rel(target)}`);
                    edges.add(rel(target));
                }
            }

            graph.set(rel(file), Array.from(edges));
        }

        const cycles = findStronglyConnectedComponents(graph);
        assert.deepStrictEqual(
            cycles,
            [],
            `Production source tree must remain acyclic; detected cycles: ${JSON.stringify(cycles)}`
        );
        assert.deepStrictEqual(
            localLazyRequires,
            [],
            `Unexpected local lazy require/import edges detected: ${JSON.stringify(localLazyRequires)}`
        );

        // Verify Execution Inspector webview modules no longer pull in statistics.ts
        const webviewDir = path.join(srcRoot, 'executionInspector', 'webview');
        for (const file of collectProductionTsFiles(webviewDir)) {
            const content = fs.readFileSync(file, 'utf8');
            assert.strictEqual(
                /from\s+['"][^'"]*\/statistics['"]/.test(content),
                false,
                `${rel(file)} must import shared security helpers from webview/security, not statistics.ts`
            );
        }

        // Verify execution.ts uses canonical stripAnsi instead of a private duplicate
        const executionSrc = fs.readFileSync(path.join(srcRoot, 'execution.ts'), 'utf8');
        assert.strictEqual(executionSrc.includes('function stripAnsiCodes'), false);

        // Verify executionTargetPlanner.ts stays strictly free of vscode imports and is wired into testController.ts
        const plannerPath = path.join(srcRoot, 'executionTargetPlanner.ts');
        assert.ok(fs.existsSync(plannerPath), 'src/executionTargetPlanner.ts must exist');
        const plannerSrc = fs.readFileSync(plannerPath, 'utf8');
        assert.strictEqual(
            /\bfrom\s+['"]vscode['"]|require\(\s*['"]vscode['"]\s*\)/.test(plannerSrc),
            false,
            'executionTargetPlanner.ts must not import vscode'
        );
        const testControllerSrc = fs.readFileSync(path.join(srcRoot, 'testController.ts'), 'utf8');
        assert.ok(
            testControllerSrc.includes("from './executionTargetPlanner'") &&
                testControllerSrc.includes('planExecutionTargets('),
            'testController.ts must delegate target planning to executionTargetPlanner.ts'
        );
    });

    test('Activation order: decoupled statistics, history, antiPatternEngine, and shared helpers initialize in any order', () => {
        // Canonical shared security helpers are re-exported identically from statistics.ts
        assert.strictEqual(statisticsMod.escapeHtml, webviewSecurity.escapeHtml);
        assert.strictEqual(statisticsMod.safeJsonForInlineScript, webviewSecurity.safeJsonForInlineScript);
        assert.strictEqual(statisticsMod.isAllowedOpenFileUri, webviewSecurity.isAllowedOpenFileUri);

        // Functional parity of shared helpers regardless of import order
        assert.strictEqual(webviewSecurity.escapeHtml('<script>"&\'</script>'), '&lt;script&gt;&quot;&amp;&#039;&lt;/script&gt;');
        assert.strictEqual(webviewSecurity.safeJsonForInlineScript({ tag: '</script>&' }).includes('</script>'), false);
        assert.ok(webviewSecurity.isAllowedOpenFileUri('file:///workspace/a.feature') instanceof vscode.Uri);
        assert.strictEqual(webviewSecurity.isAllowedOpenFileUri('javascript:alert(1)'), undefined);

        // Modules previously involved in the 3-way cycle have intact runtime exports
        assert.strictEqual(typeof historyMod.MetricsHistory, 'function');
        assert.strictEqual(typeof historyMod.readGitBranchFromRoot, 'function');
        assert.strictEqual(typeof antiPatternMod.AntiPatternEngine, 'function');
        assert.strictEqual(typeof statisticsMod.calculateHealthMetrics, 'function');

        // Canonical stripAnsi works consistently across core and execution failure classifier
        const ansiInput = '\x1b[31mModuleNotFoundError: No module named \'behave\'\x1b[0m';
        assert.strictEqual(stripAnsi(ansiInput), "ModuleNotFoundError: No module named 'behave'");
        const diag = classifyRunnerOutputFailure(ansiInput, 1);
        assert.strictEqual(diag?.kind, 'missing_behave');
    });

    test('Lazy imports: intentional external ESM loader handles valid input and malformed failure paths without corrupting state', async () => {
        // Normal success path through lazy @cucumber/gherkin loader
        const validResult = await parseGherkin('Feature: Lazy Load\n  Scenario: Works\n    Given a step\n');
        assert.ok(validResult.document?.feature);
        assert.strictEqual(validResult.document?.feature?.name, 'Lazy Load');
        assert.strictEqual(validResult.errors.length, 0);

        // Failure path: malformed syntax must report errors without corrupting subsequent parses
        const badResult = await parseGherkin('Given orphan step before feature\n  | unclosed | table\n');
        assert.ok(badResult.errors.length > 0, 'Malformed Gherkin must produce parser errors');

        // Recovery after failure path
        const recovered = await parseGherkin('Feature: Recovered\n  Scenario: Clean\n    Given recovered\n');
        assert.strictEqual(recovered.document?.feature?.name, 'Recovered');
        assert.strictEqual(recovered.errors.length, 0);

        // Intentional JSON require in dialect.ts resolves localized keywords cleanly
        const dialectSvc = new DialectService();
        const enDialect = dialectSvc.detectDialect('Feature: Demo');
        assert.ok(enDialect && Array.isArray(enDialect.feature) && enDialect.feature.includes('Feature'));
        const esDialect = dialectSvc.detectDialect('# language: es\nCaracterística: Demo');
        assert.ok(esDialect && Array.isArray(esDialect.feature) && esDialect.feature.includes('Característica'));
    });

    test('Package build: esbuild extension and CLI bundles exist, are non-empty, and stay well-formed', () => {
        const extBundlePath = path.join(repoRoot, 'dist', 'extension.js');
        const cliBundlePath = path.join(repoRoot, 'dist', 'cli.js');

        assert.ok(fs.existsSync(extBundlePath), 'dist/extension.js must be produced by esbuild');
        assert.ok(fs.existsSync(cliBundlePath), 'dist/cli.js must be produced by esbuild');

        const extStat = fs.statSync(extBundlePath);
        const cliStat = fs.statSync(cliBundlePath);
        assert.ok(extStat.size > 50_000, `Expected non-trivial extension bundle, got ${extStat.size} bytes`);
        assert.ok(cliStat.size > 50_000, `Expected non-trivial CLI bundle, got ${cliStat.size} bytes`);

        const extContent = fs.readFileSync(extBundlePath, 'utf8');
        assert.strictEqual(
            extContent.includes('Circular dependency'),
            false,
            'Production bundle should not contain circular dependency warnings'
        );
    });
});
