import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const {
    GITHUB_RELEASE_BODY_HARD_LIMIT,
    validateReleaseNotesAndChangelog,
    extractVersionSections
} = require(path.join(REPO_ROOT, 'scripts', 'verify-release-notes.js'));

function makeMinimalValidRepo(destDir: string, changelogBody: string, version = '1.8.9'): void {
    fs.mkdirSync(path.join(destDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(destDir, 'src', 'execution.ts'), '// synthetic fixture\n', 'utf8');
    fs.writeFileSync(
        path.join(destDir, 'package.json'),
        JSON.stringify({ name: 'vscode-gherkin-powertools', version }, null, 2),
        'utf8'
    );
    fs.writeFileSync(path.join(destDir, 'CHANGELOG.md'), changelogBody, 'utf8');
}

suite('Release Notes & Changelog Validation Suite (DEV-005)', () => {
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

    test('Normal success case: live CHANGELOG.md matches package.json, fits GitHub Release limits, separates deferred items, and traces to real files', () => {
        const result = validateReleaseNotesAndChangelog({
            rootDir: REPO_ROOT,
            requireBreakingNotice: true
        });
        assert.deepStrictEqual(result.errors, [], `Release notes validation errors: ${result.errors.join('; ')}`);
        assert.strictEqual(result.ok, true);

        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        assert.strictEqual(result.summary.version, pkg.version);
        assert.ok(result.summary.date, 'Active release must include a YYYY-MM-DD date');
        assert.ok(
            result.summary.notesCharCount > 1000 && result.summary.notesCharCount < GITHUB_RELEASE_BODY_HARD_LIMIT,
            `Extracted release notes length (${result.summary.notesCharCount}) must be substantial and under GitHub Releases' ${GITHUB_RELEASE_BODY_HARD_LIMIT}-char API limit`
        );
        assert.ok(result.summary.referencedPathCount >= 15, 'Release notes should trace to verified repository files');

        // Confirm historical release sections (e.g. 1.8.8) remain preserved intact
        const sections = extractVersionSections(fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8'));
        assert.strictEqual(sections[0].version, pkg.version);
        assert.ok(
            sections.some((s: { version: string }) => s.version === '1.8.8'),
            'Historical 1.8.8 changelog section must remain intact'
        );
    });

    test('Already documented change: detects duplicate bullet entries and duplicate version headers without modifying CHANGELOG.md', () => {
        const dir = makeTempDir('gpt-relnotes-dup-');
        const dupBulletChangelog = [
            '# Changelog',
            '',
            '## [1.8.9] - 2026-12-22',
            '',
            '### 🚀 Added',
            '- **Execution Inspector (`src/execution.ts`)**: Added inspector view.',
            '- **Execution Inspector (`src/execution.ts`)**: Duplicate already-documented entry.',
            '',
            '### ⚠️ Compatibility, Behavioral Changes & Upgrade Notes',
            '- **Execution (`src/execution.ts`)**: Upgrade note for custom setups.',
            '',
            '### 📌 Known Limitations & Deferred Items',
            '- **Deferred runners**: Additional runners are deferred to a future release.',
            ''
        ].join('\n');
        makeMinimalValidRepo(dir, dupBulletChangelog);
        const beforeSnapshot = fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8');

        const dupBulletResult = validateReleaseNotesAndChangelog({ rootDir: dir });
        assert.strictEqual(dupBulletResult.ok, false);
        assert.ok(
            dupBulletResult.errors.some((e: string) => e.includes('Already documented duplicate change')),
            `Expected duplicate change error, got: ${dupBulletResult.errors.join('; ')}`
        );
        assert.strictEqual(fs.readFileSync(path.join(dir, 'CHANGELOG.md'), 'utf8'), beforeSnapshot);

        // Duplicate version section header (`## [1.8.9]` repeated)
        const dupHeaderChangelog = [
            '# Changelog',
            '',
            '## [1.8.9] - 2026-12-22',
            '### 🚀 Added',
            '- **Feature A (`src/execution.ts`)**: Shipped.',
            '### ⚠️ Compatibility & Behavioral Changes',
            '- **Compat (`src/execution.ts`)**: Supported.',
            '### 📌 Known Limitations & Deferred Items',
            '- **Deferred**: Tracked for later.',
            '',
            '## [1.8.9] - 2026-12-21',
            '### 🐛 Fixed',
            '- **Older draft (`src/execution.ts`)**: Duplicate version block.',
            ''
        ].join('\n');
        makeMinimalValidRepo(dir, dupHeaderChangelog);

        const dupHeaderResult = validateReleaseNotesAndChangelog({ rootDir: dir });
        assert.strictEqual(dupHeaderResult.ok, false);
        assert.ok(
            dupHeaderResult.errors.some((e: string) => e.includes('Duplicate CHANGELOG.md version header for [1.8.9]')),
            `Expected duplicate version header error, got: ${dupHeaderResult.errors.join('; ')}`
        );
    });

    test('Breaking behavior: requires explicit Breaking or Behavioral Changes upgrade guidance when breaking commits are present', () => {
        const dir = makeTempDir('gpt-relnotes-breaking-');
        const missingBreakingGuidance = [
            '# Changelog',
            '',
            '## [2.0.0] - 2026-12-22',
            '',
            '### 🚀 Added',
            '- **New Execution Model (`src/execution.ts`)**: Shipped.',
            '',
            '### Compatibility',
            '- Works on VS Code 1.93.0+.',
            '',
            '### Known Limitations & Deferred Items',
            '- Non-Behave runners remain deferred.',
            ''
        ].join('\n');
        makeMinimalValidRepo(dir, missingBreakingGuidance, '2.0.0');

        const failingResult = validateReleaseNotesAndChangelog({
            rootDir: dir,
            commitMessages: ['feat(execution)!: drop legacy shell wrapper support\n\nBREAKING CHANGE: Windows .bat wrappers are rejected.']
        });
        assert.strictEqual(failingResult.ok, false);
        assert.ok(
            failingResult.errors.some((e: string) => e.includes('Breaking or behavioral change detected')),
            `Expected breaking change guidance error, got: ${failingResult.errors.join('; ')}`
        );

        // Once explicit Breaking Changes + upgrade guidance is added, validation succeeds
        const withBreakingGuidance = [
            '# Changelog',
            '',
            '## [2.0.0] - 2026-12-22',
            '',
            '### 🚀 Added',
            '- **New Execution Model (`src/execution.ts`)**: Shipped.',
            '',
            '### ⚠️ Breaking & Behavioral Changes',
            '- **Windows Wrapper Rejection (`src/execution.ts`)**: Windows `.bat`/`.cmd` wrappers are rejected; upgrade by configuring structured `behave.execution`.',
            '',
            '### 📌 Known Limitations & Deferred Items',
            '- Non-Behave runners remain deferred.',
            ''
        ].join('\n');
        makeMinimalValidRepo(dir, withBreakingGuidance, '2.0.0');

        const passingResult = validateReleaseNotesAndChangelog({
            rootDir: dir,
            commitMessages: ['feat(execution)!: drop legacy shell wrapper support\n\nBREAKING CHANGE: Windows .bat wrappers are rejected.']
        });
        assert.deepStrictEqual(passingResult.errors, []);
        assert.strictEqual(passingResult.ok, true);
    });

    test('Traceability, GitHub API limit, and failure paths: rejects nonexistent paths, oversized notes, and malformed files without side effects', () => {
        // Case 1: Untraceable source path
        const untraceableDir = makeTempDir('gpt-relnotes-path-');
        makeMinimalValidRepo(
            untraceableDir,
            [
                '# Changelog',
                '## [1.8.9] - 2026-12-22',
                '### 🚀 Added',
                '- **Phantom Feature (`src/doesNotExist.ts`)**: Claimed but missing.',
                '### ⚠️ Compatibility & Behavioral Changes',
                '- Supported on VS Code 1.93.0+.',
                '### 📌 Known Limitations & Deferred Items',
                '- Future runners are deferred.',
                ''
            ].join('\n')
        );
        const pathResult = validateReleaseNotesAndChangelog({ rootDir: untraceableDir });
        assert.strictEqual(pathResult.ok, false);
        assert.ok(
            pathResult.errors.some((e: string) => e.includes('Untraceable path referenced') && e.includes('src/doesNotExist.ts')),
            `Expected untraceable path error, got: ${pathResult.errors.join('; ')}`
        );

        // Case 2: Oversized release notes exceeding GitHub API limit
        const oversizedDir = makeTempDir('gpt-relnotes-size-');
        makeMinimalValidRepo(
            oversizedDir,
            [
                '# Changelog',
                '## [1.8.9] - 2026-12-22',
                '### 🚀 Added',
                `- **Verbose Dump (\`src/execution.ts\`)**: ${'x'.repeat(130000)}`,
                '### ⚠️ Compatibility & Behavioral Changes',
                '- Supported on VS Code 1.93.0+.',
                '### 📌 Known Limitations & Deferred Items',
                '- Future runners are deferred.',
                ''
            ].join('\n')
        );
        const sizeResult = validateReleaseNotesAndChangelog({ rootDir: oversizedDir });
        assert.strictEqual(sizeResult.ok, false);
        assert.ok(
            sizeResult.errors.some((e: string) => e.includes('exceeding safe limit')),
            `Expected oversized release notes error, got: ${sizeResult.errors.join('; ')}`
        );

        // Case 3: Malformed package.json & missing CHANGELOG.md fail cleanly without throwing
        const malformedDir = makeTempDir('gpt-relnotes-bad-');
        fs.writeFileSync(path.join(malformedDir, 'package.json'), '{ malformed', 'utf8');
        fs.writeFileSync(path.join(malformedDir, 'CHANGELOG.md'), '# Changelog\n', 'utf8');
        const badJson = validateReleaseNotesAndChangelog({ rootDir: malformedDir });
        assert.strictEqual(badJson.ok, false);
        assert.ok(badJson.errors.some((e: string) => e.includes('Invalid JSON in package.json')));

        const missingClDir = makeTempDir('gpt-relnotes-nocl-');
        fs.writeFileSync(path.join(missingClDir, 'package.json'), '{"version":"1.8.9"}', 'utf8');
        const missingCl = validateReleaseNotesAndChangelog({ rootDir: missingClDir });
        assert.strictEqual(missingCl.ok, false);
        assert.ok(missingCl.errors.some((e: string) => e.includes('Missing CHANGELOG.md')));
    });
});
