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

!!! note
    During local development, you can build the standalone CLI bundle at any time by running `npm run esbuild && npm run build:cli` (output in `dist-cli/`).

<p align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/cli.gif" alt="Command Line Interface execution" width="600" height="340" />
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

Scans your workspace (`.feature` files and Python Behave steps) using the **BDD Anti-pattern Detection Engine**, automatically loading `.gherkin-powertoolsrc.json` and filtering findings suppressed in `.gherkin-pt-suppressions.json`.

**Options:**

| Flag | Default | Description |
| :--- | :--- | :--- |
| `-f, --format <format>` | `text` | Output format: `text`, `json`, `sarif` (SARIF 2.1.0), or `markdown`. |
| `--json` | `false` | Shortcut for `--format json`. |
| `--fail-on <severity>` | `error` | Minimum severity that triggers exit code `1`: `error`, `warning`, `info`, `hint`, or `none`. |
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

# CI check mode (exits with code 1 if any file needs formatting, without writing)
npx @carlos-camara/gherkin-pt format --check
```

---

### 3. `stats` (alias: `report`)

Calculates workspace BDD metrics and project health scores (Health, Maintainability, Complexity).

```bash
npx @carlos-camara/gherkin-pt stats
npx @carlos-camara/gherkin-pt stats --json > bdd_metrics.json
```

---

## Exit Codes

| Exit Code | Meaning |
| :--- | :--- |
| `0` | Success (no findings meeting `--fail-on`, or all files already formatted under `format --check`). |
| `1` | Quality gate failure (findings met/exceeded `--fail-on`, or `format --check` detected unformatted files). |
| `2` | Invalid CLI usage or unsupported flag value (e.g., invalid `--format` or `--fail-on` option). |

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
