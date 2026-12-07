const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const distCliDir = path.join(rootDir, 'dist-cli');
const packageJsonPath = path.join(rootDir, 'package.json');

// Read root package.json
const rootPackageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

// Ensure output directory is clean
if (fs.existsSync(distCliDir)) {
    fs.rmSync(distCliDir, { recursive: true, force: true });
}
fs.mkdirSync(distCliDir);

// Copy CLI binary
const sourceCli = path.join(rootDir, 'dist', 'cli.js');
const targetCli = path.join(distCliDir, 'cli.js');

if (!fs.existsSync(sourceCli)) {
    console.error('Error: dist/cli.js not found. Run the esbuild task first.');
    process.exit(1);
}

fs.copyFileSync(sourceCli, targetCli);

// Preserve executable permissions
fs.chmodSync(targetCli, '755');

// Copy CLI-focused README from docs/cli.md (converting MkDocs admonitions to standard blockquotes)
const cliDocPath = path.join(rootDir, 'docs', 'cli.md');
if (fs.existsSync(cliDocPath)) {
    const cliReadme = fs.readFileSync(cliDocPath, 'utf8').replace(
        /!!! note\r?\n((?: {4}.*\r?\n?)+)/g,
        (_match, body) => `> **Note:** ${body.replace(/^ {4}/gm, '').trim()}\n`
    );
    fs.writeFileSync(path.join(distCliDir, 'README.md'), cliReadme);
} else if (fs.existsSync(path.join(rootDir, 'README.md'))) {
    fs.copyFileSync(path.join(rootDir, 'README.md'), path.join(distCliDir, 'README.md'));
}

// Copy license
for (const file of ['LICENSE', 'LICENSE.txt']) {
    const sourcePath = path.join(rootDir, file);
    if (fs.existsSync(sourcePath)) {
        fs.copyFileSync(sourcePath, path.join(distCliDir, file));
    }
}

// Create scoped package.json
const cliPackageJson = {
    name: '@carlos-camara/gherkin-pt',
    version: rootPackageJson.version,
    description: rootPackageJson.description,
    bin: {
        'gherkin-pt': './cli.js'
    },
    engines: {
        node: '>=18.0.0'
    },
    repository: rootPackageJson.repository,
    author: rootPackageJson.author,
    license: rootPackageJson.license,
    keywords: rootPackageJson.keywords,
    dependencies: rootPackageJson.dependencies
};

fs.writeFileSync(
    path.join(distCliDir, 'package.json'),
    JSON.stringify(cliPackageJson, null, 2)
);

console.log('Successfully generated npm CLI package in dist-cli/');
