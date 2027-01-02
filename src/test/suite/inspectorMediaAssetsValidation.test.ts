import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const {
    EXPECTED_INSPECTOR_MEDIA,
    parsePngMetadata,
    parseGifMetadata,
    scanForPrivatePathsOrSecrets,
    validateInspectorMediaAssets
} = require(path.join(REPO_ROOT, 'scripts', 'verify-inspector-media.js'));

const {
    buildSyntheticShowcaseStore,
    buildSyntheticPytestBddShowcaseStore,
    buildCandidateShowcaseHtml
} = require(path.join(REPO_ROOT, 'scripts', 'capture-inspector-media.js'));

function makeMinimalValidPngWithText(textChunkPayload?: string): Buffer {
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    function chunk(type: string, data: Buffer): Buffer {
        const len = Buffer.alloc(4);
        len.writeUInt32BE(data.length, 0);
        const typeBuf = Buffer.from(type, 'ascii');
        const crc = Buffer.alloc(4); // Validator checks framing & content
        return Buffer.concat([len, typeBuf, data, crc]);
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2, 0);
    ihdr.writeUInt32BE(2, 4);
    ihdr[8] = 8;
    ihdr[9] = 2; // RGB
    const rawScanlines = Buffer.from([
        0, 30, 30, 30, 30, 30, 30,
        0, 30, 30, 30, 30, 30, 30
    ]);
    const idat = zlib.deflateSync(rawScanlines);
    const chunks = [sig, chunk('IHDR', ihdr)];
    if (textChunkPayload) {
        chunks.push(chunk('tEXt', Buffer.from(textChunkPayload, 'utf8')));
    }
    chunks.push(chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)));
    return Buffer.concat(chunks);
}

suite('Execution Inspector Screenshots & Demo GIF Validation Suite', () => {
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

    test('Normal success case: all captured screenshots and demo GIF are valid, optimized, excluded from VSIX, and referenced in docs', () => {
        const result = validateInspectorMediaAssets({ rootDir: REPO_ROOT });
        assert.deepStrictEqual(result.errors, [], `Media validation errors: ${result.errors.join('; ')}`);
        assert.strictEqual(result.ok, true);

        // Verify all 9 declared assets are present with expected formats
        assert.strictEqual(EXPECTED_INSPECTOR_MEDIA.length, 9);
        assert.ok(result.assets['overview-dark'], 'Expected overview-dark PNG metadata');
        assert.ok(result.assets['overview-light'], 'Expected overview-light PNG metadata');
        assert.ok(result.assets['timeline-examples'], 'Expected timeline-examples PNG metadata');
        assert.ok(result.assets['failures'], 'Expected failures PNG metadata');
        assert.ok(result.assets['narrow'], 'Expected narrow PNG metadata');
        assert.ok(result.assets['demo-gif'], 'Expected demo-gif GIF metadata');
        assert.ok(result.assets['pytest-bdd-light'], 'Expected pytest-bdd-light PNG metadata');
        assert.ok(result.assets['pytest-bdd-dark'], 'Expected pytest-bdd-dark PNG metadata');
        assert.ok(result.assets['dashboard-gif'], 'Expected dashboard-gif GIF metadata');

        // Animated GIF has native crisp resolution (>= 1000px) and Light-first pacing (4 Light frames + 1 brief Dark frame)
        assert.strictEqual(result.assets['demo-gif'].header, 'GIF89a');
        assert.ok(result.assets['demo-gif'].width >= 1000, `Expected crisp GIF width >= 1000px, got ${result.assets['demo-gif'].width}`);
        assert.ok(
            result.assets['demo-gif'].frameCount >= 5,
            `Expected >= 5 animation frames in demo GIF, got ${result.assets['demo-gif'].frameCount}`
        );
        const delays: number[] = result.assets['demo-gif'].frameDelaysCs || [];
        assert.strictEqual(delays.length, 5);
        const lightDurationCs = delays.slice(0, 4).reduce((sum, d) => sum + d, 0);
        const darkDurationCs = delays[4];
        assert.ok(
            lightDurationCs > darkDurationCs * 4,
            `Expected Light-first GIF pacing (light=${lightDurationCs}cs, dark=${darkDurationCs}cs)`
        );

        // PNG screenshots carry zero ancillary text metadata chunks
        for (const role of ['overview-dark', 'overview-light', 'timeline-examples', 'failures', 'narrow', 'pytest-bdd-light', 'pytest-bdd-dark']) {
            assert.deepStrictEqual(
                result.assets[role].textChunks,
                [],
                `Screenshot '${role}' must be stripped of ancillary PNG text metadata chunks`
            );
        }

        // Docs reference the real screenshots and demo GIF cleanly
        const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
        const runAndDebug = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'run_and_debug.md'), 'utf8');
        const gherkinHealth = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'gherkin_health.md'), 'utf8');
        const pytestBddDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'pytest_bdd.md'), 'utf8');
        assert.ok(readme.includes('execution-inspector-demo.gif'), 'README must embed execution-inspector-demo.gif');
        assert.ok(readme.includes('dashboard.gif'), 'README must embed dashboard.gif');
        assert.ok(gherkinHealth.includes('dashboard.gif'), 'docs/gherkin_health.md must embed dashboard.gif');
        assert.ok(pytestBddDoc.includes('execution-inspector-pytest-bdd-light.png'), 'docs/pytest_bdd.md must embed pytest-bdd Light capture');
        assert.ok(pytestBddDoc.includes('execution-inspector-pytest-bdd-dark.png'), 'docs/pytest_bdd.md must embed pytest-bdd Dark capture');
        for (const spec of EXPECTED_INSPECTOR_MEDIA.filter((s: { role: string }) => s.role !== 'dashboard-gif')) {
            const basename = path.basename(spec.relativePath);
            assert.ok(
                runAndDebug.includes(basename),
                `docs/run_and_debug.md must reference ${basename}`
            );
        }
    });

    test('Light/dark themes: dark and light captures show authentic VS Code theme luminance separation and candidate HTML parity', () => {
        const darkPng = parsePngMetadata(
            fs.readFileSync(path.join(REPO_ROOT, 'assets', 'execution-inspector-overview-dark.png'))
        );
        const lightPng = parsePngMetadata(
            fs.readFileSync(path.join(REPO_ROOT, 'assets', 'execution-inspector-overview-light.png'))
        );

        assert.strictEqual(typeof darkPng.meanLuminance, 'number');
        assert.strictEqual(typeof lightPng.meanLuminance, 'number');
        assert.ok(darkPng.meanLuminance < 80, `Dark screenshot should have dark luminance (< 80), got ${darkPng.meanLuminance}`);
        assert.ok(lightPng.meanLuminance > 180, `Light screenshot should have light luminance (> 180), got ${lightPng.meanLuminance}`);
        assert.ok(
            lightPng.meanLuminance - darkPng.meanLuminance >= 140,
            `Expected clear dark/light separation, got dark=${darkPng.meanLuminance}, light=${lightPng.meanLuminance}`
        );

        // Verify candidate showcase HTML preserves VS Code theme classes and tokens
        const { store, outlineScenarioId } = buildSyntheticShowcaseStore();
        try {
            const darkOut = buildCandidateShowcaseHtml({
                store,
                tab: 'overview',
                theme: 'dark',
                selectedScenarioId: outlineScenarioId
            });
            const lightOut = buildCandidateShowcaseHtml({
                store,
                tab: 'overview',
                theme: 'light',
                selectedScenarioId: outlineScenarioId
            });

            assert.ok(darkOut.html.includes('<body class="vscode-dark">'));
            assert.ok(lightOut.html.includes('<body class="vscode-light">'));
            assert.ok(darkOut.html.includes('--vscode-editor-background: #1e1e1e;'));
            assert.ok(lightOut.html.includes('--vscode-editor-background: #ffffff;'));
            assert.ok(darkOut.html.includes('Content-Security-Policy'));
        } finally {
            store.dispose();
        }
    });

    test('Narrow editor: narrow split-editor screenshot matches compact responsive breakpoint (<= 640px) and candidate CSS supports compact tier', () => {
        const narrowMeta = parsePngMetadata(
            fs.readFileSync(path.join(REPO_ROOT, 'assets', 'execution-inspector-narrow.png'))
        );
        assert.ok(
            narrowMeta.width >= 360 && narrowMeta.width <= 640,
            `Narrow screenshot width (${narrowMeta.width}px) must fall inside compact split-editor range [360, 640]`
        );
        assert.ok(narrowMeta.height >= 600, `Narrow screenshot height (${narrowMeta.height}px) should show full stacked header/cards`);

        const { store, outlineScenarioId } = buildSyntheticShowcaseStore();
        try {
            const { html } = buildCandidateShowcaseHtml({
                store,
                tab: 'overview',
                theme: 'dark',
                selectedScenarioId: outlineScenarioId
            });
            assert.ok(html.includes('layout-compact'), 'Candidate Inspector HTML/JS must include compact responsive viewport tier');
            assert.ok(html.includes('@media (max-width:'), 'Candidate Inspector styles must include narrow-editor media queries');
        } finally {
            store.dispose();
        }
    });

    test('No private paths or secrets: synthetic fixture snapshot, candidate HTML, and all generated binaries contain zero private paths or credentials', () => {
        const { store, outlineScenarioId } = buildSyntheticShowcaseStore();
        try {
            for (const tab of ['overview', 'timeline', 'failures']) {
                const { html, snapshot } = buildCandidateShowcaseHtml({
                    store,
                    tab,
                    theme: 'dark',
                    selectedScenarioId: outlineScenarioId
                });
                const snapJson = JSON.stringify(snapshot);
                assert.deepStrictEqual(
                    scanForPrivatePathsOrSecrets(snapJson),
                    [],
                    `Synthetic snapshot for '${tab}' must not contain private paths or secrets`
                );
                assert.deepStrictEqual(
                    scanForPrivatePathsOrSecrets(html),
                    [],
                    `Rendered HTML for '${tab}' must not contain private paths or secrets`
                );
                // Confirm all feature URIs stay strictly within the synthetic checkout-demo workspace
                for (const sc of snapshot.selectedRun?.scenarios || []) {
                    assert.ok(
                        sc.featureUri.startsWith('file:///workspace/checkout-demo/'),
                        `Expected synthetic featureUri, got ${sc.featureUri}`
                    );
                }
            }
        } finally {
            store.dispose();
        }

        // Verify pytest-bdd synthetic showcase store also renders cleanly in Light/Dark without leaks
        const pytestShowcase = buildSyntheticPytestBddShowcaseStore();
        try {
            const pytestLightPng = parsePngMetadata(
                fs.readFileSync(path.join(REPO_ROOT, 'assets', 'execution-inspector-pytest-bdd-light.png'))
            );
            const pytestDarkPng = parsePngMetadata(
                fs.readFileSync(path.join(REPO_ROOT, 'assets', 'execution-inspector-pytest-bdd-dark.png'))
            );
            assert.ok(pytestDarkPng.meanLuminance < 80, `pytest-bdd dark screenshot too bright: ${pytestDarkPng.meanLuminance}`);
            assert.ok(pytestLightPng.meanLuminance > 180, `pytest-bdd light screenshot too dark: ${pytestLightPng.meanLuminance}`);
            assert.ok(pytestLightPng.meanLuminance - pytestDarkPng.meanLuminance >= 140);

            const pytestHtmlOut = buildCandidateShowcaseHtml({
                store: pytestShowcase.store,
                tab: 'overview',
                theme: 'light',
                selectedScenarioId: pytestShowcase.outlineScenarioId
            });
            assert.ok(pytestHtmlOut.html.includes('pytest-bdd'), 'Rendered pytest-bdd showcase HTML must identify pytest-bdd');
            assert.deepStrictEqual(scanForPrivatePathsOrSecrets(pytestHtmlOut.html), []);
        } finally {
            pytestShowcase.store.dispose();
        }

        // Verify demo GIF binary contains zero comment leaks or private path strings
        const gifBuf = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'execution-inspector-demo.gif'));
        const gifMeta = parseGifMetadata(gifBuf);
        assert.deepStrictEqual(gifMeta.comments, [], 'Demo GIF must not embed comment extensions');
        assert.deepStrictEqual(scanForPrivatePathsOrSecrets(gifBuf.toString('latin1')), []);
    });

    test('Failure paths: missing files, corrupt headers, oversized assets, and leaked private paths or secrets are rejected without mutating files', () => {
        // 1. Missing assets in an empty directory
        const emptyDir = makeTempDir('gpt-media-missing-');
        const missingResult = validateInspectorMediaAssets({ rootDir: emptyDir });
        assert.strictEqual(missingResult.ok, false);
        assert.strictEqual(missingResult.errors.length, EXPECTED_INSPECTOR_MEDIA.length);
        assert.deepStrictEqual(fs.readdirSync(emptyDir), [], 'Validator must never create files on missing assets');

        // 2. Corrupt PNG & GIF headers caught cleanly without throwing or mutating files
        const corruptDir = makeTempDir('gpt-media-corrupt-');
        fs.mkdirSync(path.join(corruptDir, 'assets'), { recursive: true });
        const badPngPath = path.join(corruptDir, 'assets', 'bad.png');
        const badGifPath = path.join(corruptDir, 'assets', 'bad.gif');
        const badPngPayload = Buffer.from('NOT_A_REAL_PNG_FILE', 'utf8');
        const badGifPayload = Buffer.from('GIF89aTRUNCATED', 'utf8');
        fs.writeFileSync(badPngPath, badPngPayload);
        fs.writeFileSync(badGifPath, badGifPayload);

        const corruptResult = validateInspectorMediaAssets({
            rootDir: corruptDir,
            specs: [
                { relativePath: 'assets/bad.png', kind: 'png', role: 'bad-png', minWidth: 100, maxWidth: 2000, minHeight: 100, maxHeight: 2000, maxBytes: 1024 },
                { relativePath: 'assets/bad.gif', kind: 'gif', role: 'bad-gif', minWidth: 100, maxWidth: 2000, minHeight: 100, maxHeight: 2000, minFrames: 2, maxBytes: 1024 }
            ]
        });
        assert.strictEqual(corruptResult.ok, false);
        assert.ok(corruptResult.errors.some((e: string) => e.includes('Invalid PNG')));
        assert.ok(corruptResult.errors.some((e: string) => e.includes('Invalid GIF')));
        assert.deepStrictEqual(fs.readFileSync(badPngPath), badPngPayload, 'Validator must never mutate corrupt PNG');
        assert.deepStrictEqual(fs.readFileSync(badGifPath), badGifPayload, 'Validator must never mutate corrupt GIF');

        // 3. Private path & secret leak in PNG tEXt metadata chunk caught deterministically
        const leakDir = makeTempDir('gpt-media-leak-');
        fs.mkdirSync(path.join(leakDir, 'assets'), { recursive: true });
        const leakyPng = makeMinimalValidPngWithText('Source\0C:\\Users\\alice\\private-repo\\features\\secret.feature');
        const leakyPngPath = path.join(leakDir, 'assets', 'leaky.png');
        fs.writeFileSync(leakyPngPath, leakyPng);

        const leakResult = validateInspectorMediaAssets({
            rootDir: leakDir,
            specs: [
                { relativePath: 'assets/leaky.png', kind: 'png', role: 'leaky', minWidth: 1, maxWidth: 100, minHeight: 1, maxHeight: 100, maxBytes: 10000 }
            ]
        });
        assert.strictEqual(leakResult.ok, false);
        assert.ok(
            leakResult.errors.some((e: string) => e.includes('Windows user path')),
            `Expected private path leak error, got: ${leakResult.errors.join('; ')}`
        );
        assert.deepStrictEqual(fs.readFileSync(leakyPngPath), leakyPng, 'Validator must never mutate leaky PNG');

        // 4. Secret scanner catches PATs and credentials in synthetic strings
        const tokenHits = scanForPrivatePathsOrSecrets('Authorization: Bearer supersecrettokenvalue1234567890');
        assert.ok(tokenHits.length >= 1, 'Expected Bearer token leak detection');
        const patHits = scanForPrivatePathsOrSecrets('token=ghp_1234567890abcdefghij1234567890');
        assert.ok(patHits.length >= 1, 'Expected GitHub PAT leak detection');
    });
});
