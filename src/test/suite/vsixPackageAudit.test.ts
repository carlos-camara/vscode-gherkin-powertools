import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const verifyVsixMod = require('../../../scripts/verify-vsix.js');

const REPO_ROOT = path.resolve(__dirname, '../../..');

suite('VSIX Package Contents Security Audit Test Suite', () => {
    let tempDirs: string[] = [];

    teardown(() => {
        for (const dir of tempDirs) {
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup
            }
        }
        tempDirs = [];
    });

    function createTempDir(prefix = 'gherkin-vsix-audit-'): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeRel(rootDir: string, relPath: string, content: string): void {
        const full = path.join(rootDir, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
    }

    function buildValidExtractedVsixFixture(): string {
        const root = createTempDir();
        writeRel(root, '[Content_Types].xml', '<Types></Types>');
        writeRel(root, 'extension.vsixmanifest', '<PackageManifest></PackageManifest>');
        writeRel(
            root,
            'extension/package.json',
            JSON.stringify({
                name: 'vscode-gherkin-powertools',
                version: '1.8.9',
                publisher: 'carloscamara',
                license: 'MIT',
                main: './dist/extension.js',
                contributes: {
                    walkthroughs: [
                        {
                            id: 'welcome',
                            steps: [
                                { id: 'step1', media: { markdown: 'assets/walkthrough/1_open.md' } }
                            ]
                        }
                    ]
                }
            })
        );
        writeRel(root, 'extension/readme.md', '# Gherkin PowerTools\n');
        writeRel(root, 'extension/changelog.md', '# Changelog\n');
        writeRel(root, 'extension/SECURITY.md', '# Security Policy\n');
        writeRel(
            root,
            'extension/LICENSE.txt',
            'MIT License\n\nCopyright (c) 2026 Carlos Camara\n\nPermission is hereby granted, free of charge, to any person obtaining a copy...'
        );
        writeRel(
            root,
            'extension/THIRD_PARTY_NOTICES.txt',
            'Third-party MIT notices for @cucumber/gherkin, @cucumber/messages, fast-glob, and Chart.js.\nPermission is hereby granted...'
        );
        writeRel(root, 'extension/language-configuration.json', '{}');
        writeRel(root, 'extension/snippets.json', '{}');
        writeRel(root, 'extension/gherkin-powertools.schema.json', '{}');
        writeRel(root, 'extension/schemas/suppressions.schema.json', '{}');
        writeRel(root, 'extension/syntaxes/gherkin.tmLanguage.json', '{}');
        writeRel(root, 'extension/dist/extension.js', 'module.exports = { activate() {} };\n');
        writeRel(root, 'extension/assets/logo-transparent.png', 'PNG');
        writeRel(root, 'extension/assets/execution-inspector.svg', '<svg></svg>');
        writeRel(root, 'extension/assets/vscode_behave_formatter.py', '# Behave formatter\n');
        writeRel(
            root,
            'extension/assets/vscode_pytest_bdd_collector.py',
            'SCHEMA_VERSION = 1\nREPORT_ENV_VAR = "GHERKIN_POWERTOOLS_COLLECTION_REPORT"\nCHANNEL_NONCE_ENV_VAR = "GHERKIN_POWERTOOLS_CHANNEL_NONCE"\n'
        );
        writeRel(
            root,
            'extension/assets/vscode_pytest_bdd_reporter.py',
            'SCHEMA_VERSION = 1\nEVENTS_ENV_VAR = "GHERKIN_POWERTOOLS_PYTEST_EVENTS"\nCHANNEL_NONCE_ENV_VAR = "GHERKIN_POWERTOOLS_CHANNEL_NONCE"\n'
        );
        writeRel(root, 'extension/assets/vendor/chart.umd.min.js', '/*! Chart.js v4.6.3 */\nwindow.Chart = {};\n');
        writeRel(root, 'extension/assets/walkthrough/1_open.md', '# Open\n');
        return root;
    }

    test('Normal success case: valid allowlisted VSIX tree and repository packaging config pass cleanly', () => {
        const root = buildValidExtractedVsixFixture();
        const result = verifyVsixMod.auditExtractedDirectory(root, { compressedSizeBytes: 500_000 });
        assert.strictEqual(result.checksPassed, true, `Expected clean pass, violations: ${JSON.stringify(result.violations)}`);
        assert.strictEqual(result.violations.length, 0);

        // Verify real repository packaging files enforce critical exclusions and notices
        const vscodeIgnore = fs.readFileSync(path.join(REPO_ROOT, '.vscodeignore'), 'utf8');
        for (const requiredRule of ['node_modules/**', '.env', '**/*.feature', 'scripts/**', 'security/**', '**/__pycache__/**']) {
            assert.ok(vscodeIgnore.includes(requiredRule), `.vscodeignore must exclude ${requiredRule}`);
        }
        assert.ok(fs.existsSync(path.join(REPO_ROOT, 'LICENSE')), 'Repository LICENSE must exist');
        assert.ok(fs.existsSync(path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.txt')), 'Repository THIRD_PARTY_NOTICES.txt must exist');
        const notices = fs.readFileSync(path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
        assert.ok(notices.includes('@cucumber/gherkin') && notices.includes('fast-glob') && notices.includes('Chart.js'));
    });

    test('Hidden files: dotfiles and hidden directories anywhere in VSIX are rejected', () => {
        const root = buildValidExtractedVsixFixture();
        writeRel(root, 'extension/.env', 'API_KEY=localdev\n');
        writeRel(root, 'extension/.npmrc', '//registry.npmjs.org/:_authToken=abc\n');
        writeRel(root, 'extension/assets/.DS_Store', 'binary');
        writeRel(root, 'extension/.vscode/settings.json', '{}');

        const result = verifyVsixMod.auditExtractedDirectory(root);
        assert.strictEqual(result.checksPassed, false);
        const hiddenViolations = result.violations.filter((v: any) => v.type === 'Hidden File or Directory Detected');
        assert.strictEqual(hiddenViolations.length, 4, `Expected all 4 hidden paths flagged: ${JSON.stringify(result.violations)}`);
    });

    test('Python scripts: only allowlisted runtime Python plugins are permitted; extra .py and bytecode fail', () => {
        const root = buildValidExtractedVsixFixture();
        writeRel(root, 'extension/assets/unapproved_helper.py', 'print("hi")\n');
        writeRel(root, 'extension/assets/__pycache__/vscode_behave_formatter.cpython-312.pyc', 'pyc');

        const result = verifyVsixMod.auditExtractedDirectory(root);
        assert.strictEqual(result.checksPassed, false);
        assert.ok(
            result.violations.some((v: any) => v.type === 'Unapproved Python Script' && v.file === 'extension/assets/unapproved_helper.py'),
            'Unexpected Python script must be blocked'
        );
        assert.ok(
            result.violations.some((v: any) => v.file.includes('__pycache__')),
            'Python bytecode cache must be blocked'
        );
    });

    test('Webview assets: extra vendor files, sourcemaps, or corrupt Chart.js bundle are rejected', () => {
        const rootExtra = buildValidExtractedVsixFixture();
        writeRel(rootExtra, 'extension/assets/vendor/extra-widget.js', 'console.log(1);');
        writeRel(rootExtra, 'extension/assets/vendor/chart.umd.min.js.map', '{}');

        const resExtra = verifyVsixMod.auditExtractedDirectory(rootExtra);
        assert.strictEqual(resExtra.checksPassed, false);
        assert.ok(
            resExtra.violations.some((v: any) => v.type === 'Unapproved Webview Asset' && v.file.endsWith('extra-widget.js')),
            'Unapproved asset under assets/vendor/ must be blocked'
        );
        assert.ok(
            resExtra.violations.some((v: any) => v.file.endsWith('chart.umd.min.js.map')),
            'Sourcemap under assets/vendor/ must be blocked'
        );

        const rootCorrupt = buildValidExtractedVsixFixture();
        writeRel(rootCorrupt, 'extension/assets/vendor/chart.umd.min.js', 'console.log("not chart js");');
        const resCorrupt = verifyVsixMod.auditExtractedDirectory(rootCorrupt);
        assert.strictEqual(resCorrupt.checksPassed, false);
        assert.ok(
            resCorrupt.violations.some((v: any) => v.type === 'Corrupt Webview Asset'),
            'Corrupt vendored Chart.js missing version header must be rejected'
        );
    });

    test('Secrets, private fixtures, unbundled node_modules, and build artifacts are rejected without leaking secret values', () => {
        const root = buildValidExtractedVsixFixture();
        const fakeGhToken = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3';
        const fakePrivKey = '-----BEGIN ' + 'PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj\n-----END ' + 'PRIVATE KEY-----';

        writeRel(root, 'extension/dist/extension.js', `const tok = "${fakeGhToken}";\nconst key = \`${fakePrivKey}\`;\n`);
        writeRel(root, 'extension/features/private_customer.feature', 'Feature: Private\n');
        writeRel(root, 'extension/node_modules/leftover/index.js', 'module.exports = 1;\n');
        writeRel(root, 'extension/provenance.json', '{}');
        writeRel(root, 'extension/unexpected-root.txt', 'hello');

        const result = verifyVsixMod.auditExtractedDirectory(root);
        assert.strictEqual(result.checksPassed, false);

        const secretViolation = result.violations.find((v: any) => v.type === 'Potential Secret Detected');
        assert.ok(secretViolation, 'Secret scanner must detect embedded token and private key');
        assert.ok(!secretViolation.description.includes(fakeGhToken), 'Violation report must not echo raw secret token');
        assert.ok(result.violations.some((v: any) => v.file === 'extension/features/private_customer.feature'));
        assert.ok(result.violations.some((v: any) => v.file === 'extension/node_modules/leftover/index.js'));
        assert.ok(result.violations.some((v: any) => v.file === 'extension/provenance.json'));
        assert.ok(result.violations.some((v: any) => v.type === 'Unapproved File (Outside Allowlist)' && v.file === 'extension/unexpected-root.txt'));
    });

    test('Required licenses: missing/empty LICENSE or incomplete THIRD_PARTY_NOTICES fails audit', () => {
        const rootMissing = buildValidExtractedVsixFixture();
        fs.unlinkSync(path.join(rootMissing, 'extension/LICENSE.txt'));
        const resMissing = verifyVsixMod.auditExtractedDirectory(rootMissing);
        assert.strictEqual(resMissing.checksPassed, false);
        assert.ok(resMissing.violations.some((v: any) => v.type === 'Missing Required License'));

        const rootEmpty = buildValidExtractedVsixFixture();
        writeRel(rootEmpty, 'extension/LICENSE.txt', '   ');
        writeRel(rootEmpty, 'extension/THIRD_PARTY_NOTICES.txt', 'empty notices');
        const resEmpty = verifyVsixMod.auditExtractedDirectory(rootEmpty);
        assert.strictEqual(resEmpty.checksPassed, false);
        assert.ok(resEmpty.violations.some((v: any) => v.type === 'Invalid License File'));
        assert.ok(resEmpty.violations.some((v: any) => v.type === 'Incomplete Third-Party Notices'));
    });

    test('Failure paths: missing or corrupt VSIX archive fails cleanly without writing report or leaving temp state', () => {
        const workDir = createTempDir();
        const reportOut = path.join(workDir, 'report.md');
        const missingVsix = path.join(workDir, 'does-not-exist.vsix');

        assert.throws(() => verifyVsixMod.verifyVsix(missingVsix, reportOut), /VSIX file not found/);
        assert.strictEqual(fs.existsSync(reportOut), false, 'Failed missing-VSIX check must not write partial report');

        const corruptVsix = path.join(workDir, 'corrupt.vsix');
        fs.writeFileSync(corruptVsix, 'not-a-valid-zip-archive', 'utf8');
        const beforeTmpCount = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('vsix-verify-')).length;
        assert.throws(() => verifyVsixMod.verifyVsix(corruptVsix, reportOut));
        const afterTmpCount = fs.readdirSync(os.tmpdir()).filter(n => n.startsWith('vsix-verify-')).length;
        assert.strictEqual(afterTmpCount, beforeTmpCount, 'Corrupt archive extraction failure must clean up temp directory');
        assert.strictEqual(fs.existsSync(reportOut), false, 'Failed corrupt-VSIX check must not write partial report');
    });
});
