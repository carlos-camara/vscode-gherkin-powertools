# Security and Privacy Policy

Gherkin PowerTools is committed to maintaining a highly secure, private, and trustworthy environment for all users, whether individual developers or enterprise engineering teams.

This document serves as the official security and privacy contract for the Gherkin PowerTools VS Code extension and its associated Command Line Interface (`@carlos-camara/gherkin-pt`).

## 1. Supported Versions

Currently, the following versions of the extension receive security updates (`npm run check:security` / `scripts/check-security-version.js` runs automatically in CI via `.github/workflows/lint.yml` to verify this support matrix tracks the active `package.json` version).

| Version | Supported          |
| ------- | ------------------ |
| 1.9.x   | :white_check_mark: |
| < 1.9.0 | :x:                |

## 2. Privacy Scope (No Telemetry, No Analytics)

We respect your privacy and your proprietary codebase.

- **No Telemetry**: Gherkin PowerTools contains **zero** telemetry.
- **No Analytics**: We do not use Google Analytics, Application Insights, or any other tracking software.
- **No Crash Reporting**: We do not use Sentry, Crashlytics, or any automatic crash-reporting tools.
- **No External Network Requests**: The extension makes **zero** automatic external network requests (`fetch`, `axios`, or `http`). The only network traffic involved is initiated by VS Code itself during extension installation/updates, or by the user's own tests.

## 3. Security Scope & Threat Boundaries

### Supply-Chain Immutability and Provenance
To protect our users from supply-chain attacks, we have redesigned our release engineering to enforce strict artifact provenance.
- **Immutable SHAs & Least-Privilege Tokens**: All third-party GitHub Actions (and composite actions) are pinned to full 40-character commit SHAs, all workflows declare read-only top-level `permissions: contents: read` with job-scoped write permissions, and every `actions/checkout` step sets `persist-credentials: false`.
- **Fork PR & Trigger Isolation**: PR workflows never use `pull_request_target` or custom publishing secrets, guard PR comment/check/label writes to same-repository pull requests, and require `pages.yml` `workflow_run` deployments to verify `conclusion == 'success'`, `head_branch == 'main'`, and repository identity.
- **Decoupled Publishing & Cache Isolation**: Release builds (`release.yml`) disable mutable npm caches (`use-cache: 'false'`), run security and dependency gates before packaging, isolate VSIX creation (`contents: read`) from publication (`contents: write`), require `refs/heads/main` for live publishes, and create tags via the GitHub API using the verified provenance SHA.
- **VSIX Cryptographic Verification**: Before any release is published, the pipeline cryptographically verifies the SHA-256 hash of the generated `.vsix` artifact against the source commit and checks that internal `extension/package.json` matches the exact source code version.
- **VSIX Strict Asset Allowlist**: `npm run verify:vsix` (`scripts/verify-vsix.js`) enforces an explicit allowlist synced with `package.json` walkthrough assets, excludes `node_modules/`, hidden files, private fixtures, sourcemaps, and build artifacts, and permits only `assets/vscode_behave_formatter.py`, `assets/vscode_pytest_bdd_collector.py`, `assets/vscode_pytest_bdd_reporter.py`,
  and `assets/vendor/chart.umd.min.js`.
- **VSIX Secret & License Verification**: The verifier scans packaged text files for secret patterns without echoing raw values and checks that both `LICENSE` and `THIRD_PARTY_NOTICES.txt` are present and complete.

### Dependency Vulnerability & Vendored Asset Auditing
Every pull request and release runs automated dependency auditing (`npm audit --omit=dev --audit-level=high` and `npm run check:deps` via `scripts/audit-dependencies.js`) against `package-lock.json` and `security/dependency-audit-policy.json`:
- **Runtime vs Development Classification**: The auditor traverses `package.json` runtime dependencies across `package-lock.json` to distinguish packaged runtime dependencies (`@cucumber/gherkin`, `@cucumber/messages`, `commander`, `fast-glob`, and their transitives) from development-only tooling (`@vscode/vsce`, `mocha`, `c8`, `esbuild`).
- **Strict Critical/High Policy & Documented Exceptions**: Unmitigated `critical` or `high` advisories fail the gate. Any temporary exception must document `advisoryId`, `package`, `scope`, `reason`, `mitigation`, and an `expiresOn` date (`YYYY-MM-DD`); expired exceptions fail CI automatically, and `dev`-scoped waivers can never silence `runtime` vulnerabilities.
- **Vendored Asset Parity**: The offline dashboard asset `assets/vendor/chart.umd.min.js` is verified automatically against the locked `chart.js` version and upstream SHA-256 digest so security patches stay synchronized.
- **Honest Scanner Failure Reporting**: If the npm advisory endpoint or scanner is unreachable (such as offline environments), `npm run check:deps` reports `SCANNER_UNAVAILABLE` with exit code `2` rather than falsely claiming zero vulnerabilities. Structural lockfile, policy, and vendored-asset checks can be run offline explicitly with `npm run check:deps:offline`.

### Execution Security (No Shell Injection)
When executing Python Behave tests from the Test Explorer, Gherkin PowerTools mitigates command injection vulnerabilities by strictly using `vscode.ProcessExecution` and `child_process.spawn({ shell: false })`.
Arguments are passed as discrete elements in an array, meaning no shell interpretation occurs. Git branch detection for historical metrics reads `.git/HEAD` directly from the filesystem without spawning shell subprocesses.

### Execution Data Privacy & Redaction Boundaries
Execution logs, failure fingerprints, diagnostic reports, Behave context snapshots, and Execution Inspector exports (`Copy Summary` Markdown, sanitized JSON, and sanitized CSV) apply automatic pattern-based and column-aware redaction and escaping before sharing:
- **Redacted Secret Patterns**: Multiline and streamed PEM private key blocks, credentialed URLs, `Authorization` / `Proxy-Authorization` headers (`Bearer`, `Basic`, `Digest`, `Token`, `ApiKey`, or opaque values), `X-API-Key` / `X-Auth-Token` / `X-Access-Token` headers, `Cookie` / `Set-Cookie` headers, JWT tokens, well-known VCS/cloud/API token prefixes,
  secret key-value pairs (including connection strings and query parameters), sensitive `Examples:` table columns and Behave context keys, and local user home paths.
- **Markdown & HTML Escaping**: Execution Inspector exports (Markdown, JSON, CSV) redact dynamic fields (`run.name`, workspace name, failure signatures, source frames, step text, runtime node IDs, and scenario names), omit raw stdout/stderr logs and launch arguments by default, escape Markdown/HTML metacharacters in prose,
  and use dynamic CommonMark backtick fences for inline code spans.
- **Best-Effort Pattern Limits**: Automated redaction is pattern-based and cannot reliably identify arbitrary custom domain secrets, unnamed opaque strings, or proprietary payloads.
  Raw in-memory execution outputs and stack traces stay local to the active VS Code session (bounded and never persisted to disk) so you can debug locally; always review exported summaries before posting to external channels.

### CLI Input Validation, Symlink Isolation & Report Sanitization
The standalone CLI (`@carlos-camara/gherkin-pt`) validates all command options and file paths before reading or mutating files:
- **Containment & Symlink Safety**: `format [files...]` and `--output <file>` reject NUL bytes, control characters, path traversal outside the workspace root, symbolic links in targets or parent chains, and non-`.feature` targets for formatting; CLI glob discovery runs with `followSymbolicLinks: false`.
- **Atomic Writes & Overwrite Protection**: `--output` requires `--force` to overwrite existing regular files and never overwrites directories or symlinks; all writes use atomic sibling temp-file creation and rename with cleanup on failure.
- **Sanitized & Redacted Output**: Report outputs (`text`, `json`, `sarif`, `markdown`) and stderr diagnostics strip ANSI/control characters, escape Markdown/HTML characters (`\`, `|`, `` ` ``, `<`, `>`), and redact tokens, credentials, private keys, and local home paths.

### Webview Hardening & Offline Execution
The Gherkin Health Dashboard Webview runs completely offline using a locally vendored copy of `Chart.js` (`assets/vendor/chart.umd.min.js`) with `localResourceRoots` strictly restricted to `assets/vendor`.
A strict Content Security Policy (`default-src 'none'; script-src 'nonce-...'`) with a fresh cryptographic nonce per render blocks inline script injection and external CDN requests, and all interactive actions use delegated `data-action` event listeners with sanitized JSON and HTML payloads.

### Workspace Trust Integration
The extension strictly honors VS Code's **Workspace Trust** API. Automated Behave execution is entirely disabled in restricted (untrusted) workspaces to protect against malicious repositories that may attempt to execute arbitrary code via test configurations.

### Configuration Isolation (Machine-Specific Settings)
If you require an absolute path to a Python interpreter or Behave executable, do **not** configure this in the shared `.vscode/settings.json` via `gherkinPowerTools.behave.execution.executable`.
Instead, use the `gherkinPowerTools.behave.localExecutable` property within your VS Code User Settings. This ensures local paths are not committed to source control and protects the team from executing arbitrary paths defined by a malicious commit.

### Remote Development (SSH, Dev Containers, WSL)
Gherkin PowerTools is fully compatible with Remote Development extensions. All execution, file system access, and formatting happen locally inside the remote container/server, keeping source code and execution strictly bounded to the remote machine without proxying data back to the local host.

## 4. Local Storage Inventory

Gherkin PowerTools uses local storage provided by VS Code to persist certain contextual and historical data. This data never leaves your machine.

| Storage Location | Purpose | Contents Stored | How to Reset |
| :--- | :--- | :--- | :--- |
| **`workspaceState`** | Gherkin Health Dashboard Historical Trends | Aggregated numeric counts (e.g., number of steps) and branch names. **Does not store source code or file paths.** | Run the `Gherkin PowerTools: Clear History` command. |
| **`workspaceState`** (`gherkinPowerTools.executionInspector.viewState.v1`) | Execution Inspector View Preferences | Allowlisted UI enum/boolean preferences (active tab, output drawer, sort/filter presets) keyed by a hashed workspace signature. **Never stores logs, error text, search strings, or run IDs.** | Resets on workspace folder change or when workspace storage is cleared. |
| **`workspaceState`** (`gherkinPowerTools.healthDashboard.viewState.v1`) | Project Health Dashboard View Preferences | Allowlisted expanded panel IDs and active anti-pattern filter token keyed by a hashed workspace signature. **Never stores source code, file paths, or free-text queries.** | Resets on workspace folder change or when workspace storage is cleared. |
| **`globalState`** | Contextual Feature Discovery | Simple boolean flags to remember if you dismissed a specific UI hint (e.g., `discovery.formatterRule.dismissed`). | Run the `Gherkin PowerTools: Reset Feature Recommendations` command. |
| **Clipboard** | Diagnostic Reports & Execution Summaries | Written only when you click "Copy Sanitized Report", "Copy Summary", or "Copy Stack". Reports and summaries redact known secrets/home paths and escape Markdown/HTML. | N/A (Standard OS clipboard action) |

## 5. Reporting a Vulnerability

> [!CAUTION]
> If you believe you have found a security vulnerability, please do **not** open a public issue. Instead, follow our coordinated disclosure process:

1. **Contact**: Report the vulnerability via GitHub's [Private Vulnerability Reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability) feature on this repository.
2. **Information Required**:
   - Detailed description of the vulnerability.
   - Full reproduction steps (POC).
   - Assessment of potential impact.
3. **Acknowledgement**: Reports will be acknowledged.
4. **Fixing**: Critical issues will be prioritized and resolved rapidly without public disclosure until a patch is available.
