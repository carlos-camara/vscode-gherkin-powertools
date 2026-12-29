import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const {
    validateMarketplaceListing,
    extractReferencedRepoAssets
} = require(path.join(REPO_ROOT, 'scripts', 'verify-marketplace-listing.js'));

function copyFixtureWorkspace(destDir: string): void {
    fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(destDir, 'package.json'));
    fs.copyFileSync(path.join(REPO_ROOT, 'README.md'), path.join(destDir, 'README.md'));
    fs.copyFileSync(path.join(REPO_ROOT, '.vscodeignore'), path.join(destDir, '.vscodeignore'));

    const assetsDst = path.join(destDir, 'assets');
    fs.mkdirSync(assetsDst, { recursive: true });
    const readmeText = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const refs = extractReferencedRepoAssets(readmeText);
    for (const ref of refs) {
        const src = path.join(REPO_ROOT, ref.relativePath);
        const dst = path.join(destDir, ref.relativePath);
        if (fs.existsSync(src)) {
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(src, dst);
        }
    }
}

suite('Marketplace Presentation Validation Suite', () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('Normal success case: Marketplace manifest, README value proposition, optional-feature disclosures, and visual assets match candidate artifact', () => {
        const result = validateMarketplaceListing({ rootDir: REPO_ROOT });
        assert.deepStrictEqual(result.errors, [], `Marketplace listing errors: ${result.errors.join('; ')}`);
        assert.strictEqual(result.ok, true);

        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        assert.strictEqual(result.summary.displayName, pkg.displayName);
        assert.strictEqual(result.summary.version, pkg.version);
        assert.strictEqual(result.summary.enginesVscode, pkg.engines.vscode);
        assert.ok(pkg.displayName.includes('Behave') && pkg.displayName.includes('pytest-bdd'), 'Marketplace displayName should cover both Behave and pytest-bdd');
        assert.ok(pkg.description.includes('Behave') && pkg.description.includes('pytest-bdd'), 'Marketplace description should cover both Behave and pytest-bdd');
        assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('behave') && pkg.keywords.includes('pytest-bdd'), 'Marketplace keywords should include behave and pytest-bdd');
        assert.ok(result.summary.referencedAssets.length >= 6, 'Expected at least 6 verified visual assets in README.md');

        // Confirm hero visual uses refreshed candidate run-demo.gif rather than legacy debug-demo.gif
        const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
        assert.ok(readme.includes('assets/run-demo.gif'), 'README hero should showcase refreshed assets/run-demo.gif');
        assert.ok(!readme.includes('assets/debug-demo.gif'), 'README should not embed legacy assets/debug-demo.gif');
    });

    test('Missing optional feature: flags omitted debugging, Restricted Mode, or no-Python disclosures without mutating workspace files', () => {
        const dir = makeTempDir('gpt-mkt-optional-');
        copyFixtureWorkspace(dir);

        const readmePath = path.join(dir, 'README.md');
        const originalReadme = fs.readFileSync(readmePath, 'utf8');
        // Strip optional-feature disclosures to simulate a listing that hides prerequisites
        const stripped = originalReadme
            .replace(/ms-python\.debugpy/gi, 'builtin-debugger')
            .replace(/Restricted\s+Mode/gi, 'Standard Mode')
            .replace(/without\s+python/gi, 'with python')
            .replace(/no\s+python\s+required/gi, 'python always required');
        fs.writeFileSync(readmePath, stripped, 'utf8');
        const beforeFailureSnapshot = fs.readFileSync(readmePath, 'utf8');

        const result = validateMarketplaceListing({ rootDir: dir });
        assert.strictEqual(result.ok, false);
        assert.ok(
            result.errors.some((e: string) => e.includes('optional-debugging-prereq')),
            `Expected missing optional debugging disclosure error, got: ${result.errors.join('; ')}`
        );
        assert.ok(
            result.errors.some((e: string) => e.includes('optional-restricted-mode')),
            `Expected missing Restricted Mode disclosure error, got: ${result.errors.join('; ')}`
        );
        assert.ok(
            result.errors.some((e: string) => e.includes('optional-no-python')),
            `Expected missing no-Python disclosure error, got: ${result.errors.join('; ')}`
        );

        // Failure path must remain strictly read-only and leave zero inconsistent state
        assert.strictEqual(fs.readFileSync(readmePath, 'utf8'), beforeFailureSnapshot);
    });

    test('Outdated screenshot: rejects legacy/stale, missing, or corrupted screenshot assets cleanly', () => {
        const dir = makeTempDir('gpt-mkt-outdated-');
        copyFixtureWorkspace(dir);

        // Case 1: Embedding legacy outdated screenshot (debug-demo.gif)
        const readmePath = path.join(dir, 'README.md');
        const readmeWithLegacy = fs
            .readFileSync(readmePath, 'utf8')
            .replace('assets/run-demo.gif', 'assets/debug-demo.gif');
        fs.writeFileSync(readmePath, readmeWithLegacy, 'utf8');

        const legacyResult = validateMarketplaceListing({ rootDir: dir });
        assert.strictEqual(legacyResult.ok, false);
        assert.ok(
            legacyResult.errors.some((e: string) => e.includes('Outdated screenshot/GIF referenced in README.md: assets/debug-demo.gif')),
            `Expected outdated screenshot rejection, got: ${legacyResult.errors.join('; ')}`
        );

        // Case 2: Stale mtime exceeding freshness threshold on an embedded screenshot
        copyFixtureWorkspace(dir);
        const staleAsset = path.join(dir, 'assets', 'run-demo.gif');
        const oldTime = new Date(Date.now() - 400 * 86400000);
        fs.utimesSync(staleAsset, oldTime, oldTime);

        const staleResult = validateMarketplaceListing({
            rootDir: dir,
            maxAssetAgeMs: 180 * 86400000
        });
        assert.strictEqual(staleResult.ok, false);
        assert.ok(
            staleResult.errors.some((e: string) => e.includes("Outdated Marketplace asset 'assets/run-demo.gif'")),
            `Expected stale screenshot age error, got: ${staleResult.errors.join('; ')}`
        );

        // Case 3: Corrupted / truncated image asset fails cleanly
        fs.writeFileSync(staleAsset, Buffer.from('not-a-valid-gif', 'utf8'));
        const corruptResult = validateMarketplaceListing({ rootDir: dir });
        assert.strictEqual(corruptResult.ok, false);
        assert.ok(
            corruptResult.errors.some((e: string) => e.includes("Corrupted Marketplace visual asset 'assets/run-demo.gif'")),
            `Expected corrupted asset error, got: ${corruptResult.errors.join('; ')}`
        );
    });

    test('Unsupported claims & failure paths: rejects hype/invalid manifest/missing README without side effects', () => {
        // Case 1: Unsupported compatibility & performance claims
        const claimDir = makeTempDir('gpt-mkt-claims-');
        copyFixtureWorkspace(claimDir);
        const pkgPath = path.join(claimDir, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        pkg.description = 'The ultimate Gherkin runner with 0ms lag that executes all BDD frameworks.';
        fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');

        const claimResult = validateMarketplaceListing({ rootDir: claimDir });
        assert.strictEqual(claimResult.ok, false);
        assert.ok(claimResult.errors.some((e: string) => e.includes('overstated-zero-latency')));
        assert.ok(claimResult.errors.some((e: string) => e.includes('overstated-universal-runner')));
        assert.ok(claimResult.errors.some((e: string) => e.includes('unverifiable-hype-ultimate')));

        // Case 2: Malformed package.json fails cleanly without throwing
        const malformedDir = makeTempDir('gpt-mkt-badjson-');
        fs.writeFileSync(path.join(malformedDir, 'package.json'), '{ invalid json', 'utf8');
        fs.writeFileSync(path.join(malformedDir, 'README.md'), '# Broken', 'utf8');
        const badJsonResult = validateMarketplaceListing({ rootDir: malformedDir });
        assert.strictEqual(badJsonResult.ok, false);
        assert.ok(badJsonResult.errors.some((e: string) => e.includes('Invalid JSON in package.json')));

        // Case 3: Missing README.md fails cleanly without throwing
        const missingReadmeDir = makeTempDir('gpt-mkt-noreadme-');
        fs.writeFileSync(path.join(missingReadmeDir, 'package.json'), '{}', 'utf8');
        const noReadmeResult = validateMarketplaceListing({ rootDir: missingReadmeDir });
        assert.strictEqual(noReadmeResult.ok, false);
        assert.ok(noReadmeResult.errors.some((e: string) => e.includes('Missing README.md')));
    });
});
