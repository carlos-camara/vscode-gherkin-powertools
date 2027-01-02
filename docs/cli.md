# Command Line Interface (CLI)

Gherkin PowerTools includes a standalone CLI (`@carlos-camara/gherkin-pt`) that brings the **Workspace Intelligence Engine** to your terminal and CI/CD pipelines. It runs the exact same AST parser, formatter, rule configuration (`.gherkin-powertoolsrc.json`), suppression ledger (`.gherkin-pt-suppressions.json`), and BDD Anti-pattern Engine as the VS Code extension.

```mermaid
flowchart LR
    Config[".gherkin-powertoolsrc.json + .gherkin-pt-suppressions.json"] --> Core["Shared Engine (AST, Formatter, AntiPatternEngine)"]
    Core --> Ext["VS Code Extension (Real-Time UI & Dashboard)"]
    Core --> Shim["esbuild + vscode-mock.ts"]
    Shim --> CLI["Standalone CLI (@carlos-camara/gherkin-pt)"]
    CLI --> Text["Terminal Text & --fail-on Exit Codes"]
    CLI --> SARIF["SARIF 2.1.0 (GitHub Code Scanning)"]
    CLI --> MD["Markdown ($GITHUB_STEP_SUMMARY)"]
    CLI --> JSON["JSON (stats / analyze)"]
```

> [!NOTE]
> The published npm package is a self-contained, **zero-runtime-dependency** bundle (`esbuild` compiles all dependencies into `cli.js` and `scripts/build-npm-cli.js` verifies no external `require()` calls remain), so `npx @carlos-camara/gherkin-pt` installs fast with zero transitive `node_modules`.
> During local development, build the standalone CLI package at any time by running `npm run esbuild -- --production && npm run build:cli` (output in `dist-cli/`).

<p align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/cli.gif" alt="Command Line Interface execution" width="680" />
</p>

## Installation

**Prerequisite:** Node.js `>= 18.0.0`.

Install the CLI as a dev dependency in your project:

```bash
npm install --save-dev @carlos-camara/gherkin-pt
```

Or run it directly with `npx`:

```bash
npx @carlos-camara/gherkin-pt --help
```

---

## Available Commands

### 1. `analyze` (alias: `health`)

Scans your workspace (`.feature` files plus Python Behave and `pytest-bdd` step/fixture definitions via static zero-execution analysis) using the **BDD Anti-pattern Detection Engine**, automatically loading `.gherkin-powertoolsrc.json` and filtering findings suppressed in `.gherkin-pt-suppressions.json`.

**Options:**

| Flag | Default | Description |
| :--- | :--- | :--- |
| `-f, --format <format>` | `text` | Output format: `text`, `json`, `sarif` (SARIF 2.1.0), or `markdown`. |
| `--json` | `false` | Shortcut for `--format json` (cannot be combined with a non-`json` `--format`). |
| `--fail-on <severity>` | `error` | Minimum severity that triggers exit code `1`: `error`, `warning`, `info`, `hint`, or `none`. |
| `-o, --output <file>` | *(stdout)* | Write the report atomically to a file inside the current workspace (refuses traversal, symlinks, directories, and existing files without `--force`). |
| `--force` | `false` | Allow overwriting an existing regular `--output` file inside the workspace (never overwrites symlinks or directories). |
| `--no-suppressions` | *(enabled)* | Ignore `.gherkin-pt-suppressions.json` and report all findings. |

**Examples:**

```bash
# Human-readable terminal report (fails CI only on 'error' findings)
npx @carlos-camara/gherkin-pt analyze

# Fail CI on warnings and errors
npx @carlos-camara/gherkin-pt analyze --fail-on warning

# Export SARIF 2.1.0 for GitHub Code Scanning
npx @carlos-camara/gherkin-pt analyze --format sarif --fail-on none > gherkin-results.sarif

# Export Markdown summary for GitHub Actions Job Summary
npx @carlos-camara/gherkin-pt analyze --format markdown --fail-on none >> "$GITHUB_STEP_SUMMARY"

# Export raw JSON
npx @carlos-camara/gherkin-pt analyze --json
```

---

### 2. `format`

Formats `.feature` files in your workspace according to `.gherkin-powertoolsrc.json`.

```bash
# Format all workspace .feature files in place
npx @carlos-camara/gherkin-pt format

# Format specific files
npx @carlos-camara/gherkin-pt format features/login.feature features/checkout.feature

# CI check mode (exits with code 1 if any file needs formatting or cannot be verified, without writing)
npx @carlos-camara/gherkin-pt format --check
```

When a file cannot be verified (for example, due to a Gherkin parse error or a semantic verification guard rejection), the CLI leaves the file untouched, prints the relative path and failure reason to `stderr`, and exits with code `1`. Files skipped because `formatter.enabled` is set to `false` are reported as skipped on `stderr` rather than as compliant.

---

### 3. `stats` (alias: `report`)

Calculates workspace BDD metrics and project health scores (Health, Maintainability, Complexity).

```bash
npx @carlos-camara/gherkin-pt stats
npx @carlos-camara/gherkin-pt stats --json --output reports/bdd_metrics.json
```

---

## Security & Input Validation

- **Workspace Containment & Symlink Protection:** `format [files...]` and `--output <file>` reject empty or control-character paths, `..` traversal outside the workspace root, symbolic links anywhere in the target or parent directory chain, non-`.feature` targets for `format`, and workspace discovery disables symlink following (`followSymbolicLinks: false`).
- **Safe Atomic Writes & Overwrite Guard:** `--output` refuses to overwrite existing files unless `--force` is passed (and never overwrites symlinks or directories). Writes use an exclusive sibling temp file (`mode 0o600`) and atomic rename, cleaning up on error without corrupting existing files.
- **Upfront Batch Validation:** `format [files...]` validates every file argument before modifying any file on disk.
- **Report Escaping & Secret Redaction:** Markdown table cells escape backslashes, pipes, backticks, and raw HTML tags (`<`, `>`). All CLI output formats (`text`, `json`, `sarif`, `markdown`) and error messages strip ANSI escape sequences/control characters and redact common credentials, API tokens, private keys, credentialed URLs, and local user home paths.

## SARIF 2.1.0 & Output Guarantees

- **SARIF 2.1.0 Schema Compliance:** `analyze --format sarif` emits a valid SARIF 2.1.0 document (`version: "2.1.0"`, `$schema: https://json.schemastore.org/sarif-2.1.0.json`) with unique `tool.driver.rules[]` and deterministic `ruleIndex` binding for every result.
- **Exact Source Locations & RFC 3986 URIs:** Every finding reports an exact 1-based positive integer `region.startLine` and an RFC 3986 percent-encoded relative `artifactLocation.uri` (safe for spaces and Unicode directories across Windows, macOS, and Linux).
- **Clean Machine-Readable Stdout:** Informational logs and configuration warnings (`invalid_json`, `schema_error`) are written strictly to `stderr`, keeping `stdout` pure JSON/SARIF for piping into GitHub Code Scanning or jq.
- **Empty Workspace & Invalid Config Resilience:** An empty workspace with zero `.feature` files exits with code `0` and emits valid empty SARIF (`rules: []`, `results: []`) or zeroed stats JSON without creating any files. Malformed or schema-invalid `.gherkin-powertoolsrc.json` files emit a warning on `stderr`, fall back safely to built-in defaults, and are never modified.

## Exit Codes

| Exit Code | Meaning |
| :--- | :--- |
| `0` | Success (`--help`, `--version`, no findings meeting `--fail-on`, empty workspace, or all verified files already formatted under `format --check` with zero failures). |
| `1` | Quality gate failure (findings met/exceeded `--fail-on`, `format --check` detected unformatted files, or `format` / `format --check` could not verify one or more files due to parse errors or semantic verification rejection) or runtime I/O/permission error (`ENOENT`, `EACCES`/`EPERM`). |
| `2` | Invalid CLI usage or security validation failure (unknown command or option, missing option argument, invalid `--format`/`--fail-on`, conflicting flags, path traversal, symlink target, non-`.feature` file, or existing `--output` without `--force`). |

---

## CI/CD Example: GitHub Actions (Format + SARIF + Step Summary)

<p align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/cli_sarif_export.jpg" alt="GitHub Pull Request Code Scanning SARIF Output" width="600" />
  <br/>
  <em>Example: BDD Health SARIF export integrated directly into GitHub PR Code Scanning alerts.</em>
</p>

Create `.github/workflows/gherkin-pt.yml`:

```yaml
name: Gherkin PowerTools

on:
  pull_request:
    branches: [ main ]

permissions:
  contents: read
  security-events: write

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: Install Gherkin PowerTools CLI
        run: npm install -D @carlos-camara/gherkin-pt

      - name: Enforce Formatting
        run: npx @carlos-camara/gherkin-pt format --check

      - name: Publish BDD Health Summary
        run: npx @carlos-camara/gherkin-pt analyze --format markdown --fail-on none >> "$GITHUB_STEP_SUMMARY"

      - name: Generate SARIF Report
        run: npx @carlos-camara/gherkin-pt analyze --format sarif --fail-on none > gherkin-results.sarif

      - name: Upload SARIF to GitHub Code Scanning
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: gherkin-results.sarif

      - name: Enforce BDD Quality Gate
        run: npx @carlos-camara/gherkin-pt analyze --fail-on error
```
