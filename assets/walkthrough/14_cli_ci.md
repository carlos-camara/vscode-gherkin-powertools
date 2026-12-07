# 🚀 CLI: CI Pipeline Setup

Once installed, you can integrate the CLI into any CI provider (GitHub Actions, GitLab CI, Jenkins) to block pull requests that contain malformed Gherkin or violated styling guidelines.

## Usage

Check your entire project for anti-patterns and health metrics:
```bash
npx @carlos-camara/gherkin-pt analyze
```

Check your project for formatting violations:
```bash
npx @carlos-camara/gherkin-pt format --check
```

Export workspace BDD metrics (`stats` / `report`):
```bash
npx @carlos-camara/gherkin-pt stats --json > bdd_metrics.json
```

The CLI automatically reads your `.gherkin-powertoolsrc.json` and `.gherkin-pt-suppressions.json` (bypassable with `--no-suppressions`) to apply the exact same formatting rules, diagnostic severities, and suppressions you use locally. You can also export SARIF 2.1.0 (`--format sarif`) for GitHub Code Scanning or Markdown (`--format markdown`) for `$GITHUB_STEP_SUMMARY`.

## Example GitHub Action

```yaml
name: Gherkin Audit
on: [push, pull_request]

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'
      - name: Gherkin PowerTools Check
        run: |
          npx @carlos-camara/gherkin-pt format --check
          npx @carlos-camara/gherkin-pt analyze --fail-on error
```
