const fs = require('fs');
const path = require('path');
const { verifyBundleHasNoUndeclaredDependencies } = require('./verify-reproducible-build');

const rootDir = path.resolve(__dirname, '..');
const distCliDir = path.join(rootDir, 'dist-cli');
const packageJsonPath = path.join(rootDir, 'package.json');

// Read root package.json
const rootPackageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

// Verify compiled CLI bundle exists and requires only Node.js built-ins
const sourceCli = path.join(rootDir, 'dist', 'cli.js');
if (!fs.existsSync(sourceCli)) {
    console.error('Error: dist/cli.js not found. Run the esbuild task first.');
    process.exit(1);
}

const depCheck = verifyBundleHasNoUndeclaredDependencies(sourceCli, []);
if (!depCheck.passed) {
    console.error('Error: dist/cli.js contains external runtime require() calls and cannot ship with zero dependencies:');
    for (const v of depCheck.violations) {
        console.error(`  - [${v.code}] ${v.message}`);
    }
    process.exit(1);
}

// Ensure output directory is clean
if (fs.existsSync(distCliDir)) {
    fs.rmSync(distCliDir, { recursive: true, force: true });
}
fs.mkdirSync(distCliDir);

// Copy CLI binary
const targetCli = path.join(distCliDir, 'cli.js');
fs.copyFileSync(sourceCli, targetCli);

// Preserve executable permissions
fs.chmodSync(targetCli, '755');

const packagedFiles = ['cli.js'];

// Copy CLI-focused README from docs/cli.md (converting MkDocs admonitions to standard blockquotes)
const cliDocPath = path.join(rootDir, 'docs', 'cli.md');
if (fs.existsSync(cliDocPath)) {
    const cliReadme = fs.readFileSync(cliDocPath, 'utf8').replace(
        /!!! note\r?\n((?: {4}.*\r?\n?)+)/g,
        (_match, body) => `> **Note:** ${body.replace(/^ {4}/gm, '').trim()}\n`
    );
    fs.writeFileSync(path.join(distCliDir, 'README.md'), cliReadme);
    packagedFiles.push('README.md');
} else if (fs.existsSync(path.join(rootDir, 'README.md'))) {
    fs.copyFileSync(path.join(rootDir, 'README.md'), path.join(distCliDir, 'README.md'));
    packagedFiles.push('README.md');
}

// Copy license and bundled third-party notices
for (const file of ['LICENSE', 'LICENSE.txt', 'THIRD_PARTY_NOTICES.txt']) {
    const sourcePath = path.join(rootDir, file);
    if (fs.existsSync(sourcePath)) {
        fs.copyFileSync(sourcePath, path.join(distCliDir, file));
        packagedFiles.push(file);
    }
}

// Create zero-dependency scoped package.json (all runtime libraries are bundled into cli.js via esbuild)
const cliPackageJson = {
    name: '@carlos-camara/gherkin-pt',
    version: rootPackageJson.version,
    description: rootPackageJson.description,
    bin: {
        'gherkin-pt': './cli.js'
    },
    files: packagedFiles,
    engines: {
        node: '>=18.0.0'
    },
    repository: rootPackageJson.repository,
    author: rootPackageJson.author,
    license: rootPackageJson.license,
    keywords: rootPackageJson.keywords
};

fs.writeFileSync(
    path.join(distCliDir, 'package.json'),
    `${JSON.stringify(cliPackageJson, null, 2)}\n`
);

console.log('Successfully generated zero-dependency npm CLI package in dist-cli/');
