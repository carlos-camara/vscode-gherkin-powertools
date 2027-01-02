# Configuration Reference

Gherkin PowerTools works out of the box with zero configuration. Every setting below is optional.

## Configuration Precedence

When multiple configuration sources are present, settings merge from highest priority (top) to lowest priority (bottom):

```mermaid
flowchart TD
    Local["1. Machine Override: gherkinPowerTools.behave.localExecutable (User Settings)"] --> ProjectRC["2. Team Config File (.gherkin-powertoolsrc.json)"]
    ProjectRC --> Workspace["3. VS Code Workspace / Folder Settings (.vscode/settings.json)"]
    Workspace --> User["4. VS Code User Settings (Global settings.json)"]
    User --> Profile["5. Formatting Profile Preset (strict / team / minimal / legacy)"]
    Profile --> Defaults["6. Built-in Defaults (src/defaults.ts)"]
    Native["Native Behave Discovery (behave.ini, .behaverc, setup.cfg, pyproject.toml)"] -.->|"Augments step paths"| Workspace
```

---

## Configuration Profiles

Profiles establish a baseline formatting configuration.

| Profile | Indentation | Tables | DocStrings | Tags | Empty Lines |
|---|---|---|---|---|---|
| `custom` *(default)* | 4 spaces | Aligned to keyword | Aligned to keyword | Wrap, preserve order | 1 line |
| `strict` | 4 spaces | Aligned to keyword | Aligned to keyword | Wrap, **alphabetical** | 1 line |
| `team` | 4 spaces | Aligned to keyword | Aligned to keyword | Wrap, preserve order | 1 line |
| `minimal` | 2 spaces | Fixed column | Fixed column | Single line, preserve | 0 lines |
| `legacy` | 2 spaces | Fixed column | Aligned to keyword | Wrap, preserve order | 1 line |

Set a profile in your workspace `.vscode/settings.json` or globally:

```json
"gherkinPowerTools.profile": "strict"
```

Individual settings (like `indentation.steps`) always override the profile defaults.

---

## General Settings

### `gherkinPowerTools.profile`
- **Purpose:** Base formatting profile.
- **Type:** `string` (`"custom"`, `"strict"`, `"team"`, `"minimal"`, `"legacy"`)
- **Default:** `"custom"`

### `gherkinPowerTools.framework`
- **Purpose:** Project-scoped Python BDD framework override for a workspace folder. Use `"auto"` (default) to let static detection resolve ownership without executing code, `"behave"` to force Behave, or `"pytest-bdd"` to route explicitly to `pytest-bdd` without falling back to Behave.
- **Scope:** `resource` (independent per workspace folder in multi-root workspaces)
- **Type:** `string` (`"auto"`, `"behave"`, `"pytest-bdd"`)
- **Default:** `"auto"`

### `gherkinPowerTools.featureRoots`
- **Purpose:** Optional workspace-relative directories containing `.feature` files (for example `["features", "tests/features"]`). When empty (default), legacy `**/*.feature` discovery remains unchanged.
- **Scope:** `resource`
- **Type:** `array` of workspace-relative directory paths
- **Default:** `[]`

---

## Formatting Settings

### `gherkinPowerTools.formatter.enabled`
- **Purpose:** Master toggle for the document formatter. Set to `false` to disable formatting entirely (useful if relying on external CI formatters).
- **Type:** `boolean`
- **Default:** `true`

### `gherkinPowerTools.indentation.steps`
- **Purpose:** Spaces used to indent step keywords.
- **Type:** `number` (0–8)
- **Default:** `4`

### `gherkinPowerTools.tables.alignToKeyword`
- **Purpose:** Align left border of Data Tables and Examples to the preceding step keyword.
- **Type:** `boolean`
- **Default:** `true`

### `gherkinPowerTools.docStrings.alignToKeyword`
- **Purpose:** When `true`, DocStrings are dynamically padded to align with the text start of the preceding step keyword. Set to `false` for a simpler fixed-column alignment.
- **Type:** `boolean`
- **Default:** `true`

### `gherkinPowerTools.docStrings.formatJson`
- **Purpose:** Controls JSON formatting inside DocStrings. `"tagged"` requires `"""json`. `"auto"` heuristically detects JSON. `"off"` disables it.
- **Type:** `string` (`"tagged"`, `"auto"`, `"off"`)
- **Default:** `"auto"`

### `gherkinPowerTools.emptyLines.betweenScenarios`
- **Purpose:** Enforced blank lines between Scenario/Rule blocks.
- **Type:** `number` (0–3)
- **Default:** `1`

### `gherkinPowerTools.tags.format`
- **Purpose:** How to handle long tag lists.
- **Type:** `string` (`"wrap"`, `"singleLine"`)
- **Default:** `"wrap"`

### `gherkinPowerTools.tags.sort`
- **Purpose:** Tag ordering applied on format.
- **Type:** `string` (`"preserve"`, `"alphabetical"`)
- **Default:** `"preserve"`

### Language-Scoped VS Code Default (`[feature] editor.formatOnType`)
- **Purpose:** Gherkin PowerTools contributes `"configurationDefaults": { "[feature]": { "editor.formatOnType": true } }` in `package.json` so Data Tables and `Examples:` tables auto-align live on `|` and `Enter` out of the box without affecting any other language or global VS Code setting.
- **Opt-out:** Add `"[feature]": { "editor.formatOnType": false }` to your VS Code `settings.json` to keep manual `Shift+Alt+F` formatting while disabling live on-type alignment.

---

## Diagnostics (Linter) Settings

### `gherkinPowerTools.linter.enabled`
- **Purpose:** Master toggle for the real-time Gherkin linter. When `false`, the linter enters a completely dormant state, suppressing AST parsing, debounce timers, and notifications to conserve system resources.
- **Type:** `boolean`
- **Default:** `true`

### `gherkinPowerTools.diagnostics.metricsEnabled`
- **Purpose:** Enable or disable parser diagnostics and performance metrics. When `true`, the extension collects data on AST parsing, cache hits, and document complexity which can be viewed using the 'Show Developer Metrics' command.
- **Type:** `boolean`
- **Default:** `false`

### `gherkinPowerTools.impactAnalysis.enabled`
- **Purpose:** Enable or disable the real-time Impact Analysis engine (blast radius CodeLenses on Python step definitions).
- **Type:** `boolean`
- **Default:** `true`



## Anti-pattern Detection Engine Settings

### `gherkinPowerTools.antiPatterns.enabled`
- **Purpose:** Enable or disable the BDD Anti-pattern Detection Engine. When enabled, it runs in the background and populates the editor with diagnostics and the Dashboard with Anti-pattern insights.
- **Type:** `boolean`
- **Default:** `true`



---

## Unified Diagnostics Rules

### `gherkinPowerTools.rules`
- **Purpose:** The central, authoritative configuration for diagnostic severities and heuristic parameters across the Linter and Anti-Pattern Engine. Maps `kebab-case` rule IDs to either a severity string or a configuration object.
- **Type:** `object` (Key-value pairs of rule ID to severity level or configuration object)
- **Allowed Severity Values:** `"error"`, `"warning"`, `"info"`, `"hint"`, `"off"`
- **Available Rules (Default Severity):**
  - `missing-colon` (error)
  - `invalid-keyword` (error)
  - `scenario-with-examples` (warning)
  - `table-inconsistency` (error)
  - `missing-example-column` (error)
  - `unused-example-column` (warning)
  - `undefined-step` (error)
  - `ambiguous-step` (error)
  - `unsupported-step-matcher` (info)
  - `ambiguous-step-definition` (error)
  - `oversized-scenario` (warning)
  - `oversized-feature` (info)
  - `duplicated-steps` (error)
  - `unused-steps` (info)
  - `excessive-tags` (info)
  - `inconsistent-formatting` (info)

- **Example (identical across VS Code settings, `.gherkin-powertoolsrc.json`, Editor, Health Dashboard, and CLI):**
  ```json
  {
      "syntax-error": "error",
      "ambiguous-step": "error",
      "oversized-scenario": {
          "severity": "warning",
          "maxSteps": 20
      },
      "oversized-feature": {
          "severity": "info",
          "maxSteps": 100
      },
      "excessive-tags": {
          "severity": "info",
          "maxTags": 8
      }
  }
  ```
  *(Threshold parameters supported: `maxSteps` for `oversized-scenario` / `oversized-feature`, and `maxTags`, `maxFeatureTags`, `maxScenarioTags` for `excessive-tags`. Omitting `"severity"` preserves the rule's default severity. Legacy nested `"params": { ... }` objects remain supported for backwards compatibility.)*

---

## Suppressing Findings

You can suppress heuristic rules directly from the editor using the **Suppress 'rule-id'** Quick Fix. This creates an entry in an external structural ledger (`.gherkin-pt-suppressions.json`) at the root of your workspace. Any manual edits made to this file are detected instantly and will update your editor diagnostics in real-time.

Example `.gherkin-pt-suppressions.json`:
```json
[
    {
        "ruleId": "oversized-scenario",
        "uri": "features/legacy_checkout.feature",
        "scopeType": "scenario",
        "scopeValue": "Legacy fallback checkout flow",
        "reason": "Approved exception for legacy component",
        "timestamp": "2026-08-24T12:00:00.000Z",
        "by": "carlos"
    }
]
```

The extension and the standalone CLI will both automatically detect and respect this file.
Core syntax errors cannot be suppressed.

---

## Behave Discovery & Execution Settings

### `gherkinPowerTools.behave.stepGlobs`
- **Purpose:** Glob patterns to discover Python step definitions for IntelliSense, Navigation, Linting, and to intelligently resolve destinations when generating new step definitions.
- **Type:** `array` of strings
- **Default:** `["**/steps/**/*.py", "**/features/steps/**/*.py"]`

### `gherkinPowerTools.behave.ignoreGlobs`
- **Purpose:** Root-relative patterns excluded from both `.feature` and Python step discovery (initial scans, file watchers, and onboarding). Automatically excludes standard virtual environments and `.git`.
- **Supported Glob Semantics:** Supports globstar (`**`), single-segment wildcards (`*`, `?`), brace expansion (`{a,b}`, nested `{a,{b,c}}`), character classes (`[0-9]`, `[!_]`), and backslash escapes (`\[`, `\]`).
  Patterns are evaluated relative to each workspace folder root and respect filesystem/remote URI case sensitivity (`Linux`, case-sensitive macOS volumes, and `vscode-remote://` URIs are case-sensitive; local Windows paths are case-insensitive).
- **Type:** `array` of strings
- **Default:** `["**/node_modules/**", "**/.venv/**", "**/venv/**", "**/env/**", "**/.git/**"]`

### `gherkinPowerTools.behave.execution`
- **Purpose:** Portable, shareable framework execution strategy for Behave. This setting specifies the base runner and arguments (preserved separately without shell splitting).
- **Type:** `object` (with `executable` string and `arguments` array)
- **Default:** `{"executable": "behave", "arguments": []}`
- **Example:** `{"executable": "poetry", "arguments": ["run", "behave"]}`

### `gherkinPowerTools.behave.localExecutable`
- **Purpose:** Absolute path to a local Behave executable or Python interpreter. Overrides the `executable` specified in `behave.execution` (automatically passing `-m behave` only for Python interpreters when no custom `behave.execution.arguments` are set). **Machine-specific override**, do not put in `.gherkin-powertoolsrc.json`.
- **Type:** `string`
- **Default:** *None*
- **Example:** `"/home/user/.venv/bin/behave"`

### Interpreter Resolution Precedence
When launching Behave, the extension resolves the executable in strict order and reports an error if an explicit path is invalid instead of silently falling back:
1. **Explicit extension setting:** `gherkinPowerTools.behave.localExecutable`, then explicit `gherkinPowerTools.behave.execution` (when customized).
2. **Selected Python interpreter (`ms-python.python`):** Uses the active interpreter configured in VS Code for the target workspace folder (including external Conda, Poetry, or pyenv environments outside the workspace root).
3. **Local virtual environment fallback:** Checks `.venv`, `venv`, and `env` inside the workspace root only when no explicit setting or selected Python interpreter is present.
4. **`PATH` fallback:** Runs `behave` from the environment `PATH`.


### `gherkinPowerTools.behave.additionalArguments`
- **Purpose:** Extra flags appended to every Behave invocation from the Test Explorer (e.g., `["--no-capture"]`).
- **Type:** `array` of strings
- **Default:** `[]`

### `gherkinPowerTools.execution.showStepDurations`
- **Purpose:** Display inline execution duration badges (e.g., `✓ 14ms`, `✓ 1.85s 🐢`, `✗ 310ms`) at the end of executed Gherkin step lines after running tests from the Test Explorer.
- **Type:** `boolean`
- **Default:** `true`

### `gherkinPowerTools.execution.slowStepThresholdMs`
- **Purpose:** Threshold in milliseconds above which an inline step duration badge is highlighted as slow (`🐢`).
- **Type:** `number` (50–60000)
- **Default:** `1000`

### `gherkinPowerTools.execution.autoOpenInspector`
- **Purpose:** Automatically open the **Gherkin Execution Inspector** editor tab when a test run starts from the Test Explorer. Disabled by default so test runs remain non-intrusive unless opted in.
- **Type:** `boolean`
- **Default:** `false`

### `gherkinPowerTools.inlayHints.enabled`
- **Purpose:** Show inline Python parameter name inlay hints next to matched step arguments in `.feature` files (automatically skips `<placeholder>` tokens in Scenario Outlines).
- **Type:** `boolean`
- **Default:** `true`

### Native Behave Config Auto-Discovery (`behave.ini` / `pyproject.toml`)
Gherkin PowerTools automatically reads native Behave configuration files (`behave.ini`, `.behaverc`, `setup.cfg` `[behave]`, or `pyproject.toml` `[tool.behave]`) in your workspace root. Any custom feature `paths` declared there automatically enrich Python step discovery (`<path>/steps/**/*.py`) and appear in the **Diagnose Workspace** report.

---

## pytest-bdd Project Configuration Settings

All `pytest` settings are resource-scoped (isolated per workspace folder in multi-root workspaces) and follow the standard precedence pipeline (`.gherkin-powertoolsrc.json` > Workspace/Folder settings > User settings > Defaults).
Behave arguments (`behave.additionalArguments`) are never copied into `pytest` invocations, and execution-sensitive `pytest.*` keys are withheld in Restricted Mode (untrusted workspaces).

### `gherkinPowerTools.pytest.rootDir`
- **Purpose:** Optional workspace-relative root directory used as the working directory for `pytest-bdd` collection and execution (for example `"backend"` or `"tests"`). Leave empty to use the workspace folder root.
- **Scope:** `resource` (restricted in untrusted workspaces)
- **Type:** `string`
- **Default:** `""`

### `gherkinPowerTools.pytest.configFile`
- **Purpose:** Optional workspace-relative pytest configuration file (`pyproject.toml`, `pytest.ini`, or `setup.cfg`). Leave empty to let pytest discover configuration automatically.
- **Scope:** `resource` (restricted in untrusted workspaces)
- **Type:** `string`
- **Default:** `""`

### `gherkinPowerTools.pytest.pythonInterpreter`
- **Purpose:** Optional project-scoped Python interpreter override for `pytest-bdd` operations in this workspace folder. Leave empty to use the active VS Code Python interpreter or local virtual environment.
- **Scope:** `resource` (restricted in untrusted workspaces)
- **Type:** `string`
- **Default:** `""`

### `gherkinPowerTools.pytest.additionalArguments`
- **Purpose:** Extra CLI flags appended only to `pytest-bdd` invocations for this workspace folder (for example `["-v", "--tb=short"]`). Never shared with or copied from `gherkinPowerTools.behave.additionalArguments`.
- **Scope:** `resource` (restricted in untrusted workspaces)
- **Type:** `array` of strings
- **Default:** `[]`

---

## Analytics

### `gherkinPowerTools.analytics.historicalTrends.enabled`
- **Purpose:** Enable or disable historical trend analysis for Gherkin Health. When enabled, dashboard metrics are persisted locally to visualize project evolution over time.
- **Type:** `boolean`
- **Default:** `true`

### `gherkinPowerTools.analytics.historicalTrends.retentionSnapshots`
- **Purpose:** Maximum number of historical snapshots to retain for trend analysis per branch.
- **Type:** `number` (1–365)
- **Default:** `30`

### `gherkinPowerTools.analytics.historicalTrends.maxStorageBytes`
- **Purpose:** Maximum size (in bytes) allowed for the historical trend storage in this workspace. If exceeded, oldest snapshots are pruned regardless of branch.
- **Type:** `number` (10000–5000000)
- **Default:** `500000`

---

## Shared Team Configuration (`.gherkin-powertoolsrc.json`)

You can optionally commit a project configuration file to your workspace folder root to standardize formatting and discovery for the whole team, regardless of individual VS Code settings. Both the VS Code extension (including local, multi-root, nested-root, and remote workspaces) and the Standalone CLI (`@carlos-camara/gherkin-pt`) resolve project configuration identically.

### Supported Filenames & Precedence
When resolving a workspace folder root, the extension and CLI check these canonical filenames in strict deterministic order (highest precedence first):
1. `.gherkin-powertoolsrc.json` *(primary, recommended)*
2. `.gherkin-powertoolsrc` *(legacy alias)*
3. `.gherkin.json` *(alias)*
4. `.gherkin` *(alias)*

Only files located directly at the workspace folder root are loaded (and directories matching a config name such as `.gherkin/` are ignored). If multiple aliases exist in the same root, the highest-precedence file wins (even if it contains invalid JSON or cannot be read, preventing silent fallthrough) and lower-precedence aliases receive a warning diagnostic.

### Error Handling & Safe Fallback
Project configuration load outcomes are explicitly classified so access failures never look like a missing file:
- **Not Found (`not_found`):** Normal state when no project config file exists; VS Code settings and defaults apply silently.
- **Permission Denied (`permission`) / I/O or Remote Error (`io_error`):** Emits an actionable error diagnostic (`config-permission-error` / `config-io-error`), logs a warning, surfaces a deduplicated warning notification with an **Open Config** button (or `stderr` warning in the CLI), and safely falls back without falling through to shadowed aliases.
- **Invalid JSON (`invalid_json`):** Emits an inline error diagnostic (`config-invalid-json`) with redacted parser details and approximate line/column location, safely falling back to VS Code settings and defaults.
- **Schema Validation Error (`schema_error`):** Emits section-accurate per-property error diagnostics (`config-schema-error`) with the workspace resource label (e.g. `my-project/.gherkin-powertoolsrc.json`), the full dotted invalid key (e.g. `indentation.steps`), the expected type/range/allowed values, and the safe received type without ever echoing raw secret values.
  Multiple errors are summarized concisely across Problems, Diagnostics Reports (with an **Open Config** button), and CLI warnings, while valid properties still apply cleanly.
- **Safe Navigation:** Opening configuration files from error notifications or diagnostics validates the URI scheme (`file:`, `vscode-remote:`, `vscode-vfs:`, `untitled:`) and jumps directly to the offending key range without executing untrusted URIs.

Deleting or fixing a failing file immediately clears stale diagnostics and restores normal resolution.

### Last-Valid Snapshot Preservation
Once a workspace folder has loaded a valid project configuration, `ConfigurationService` retains an immutable per-folder snapshot of those parsed project settings:
- **Transient Invalid Edits & Partial Saves:** If a subsequent reload encounters malformed JSON, an empty/0-byte partial save, schema validation errors, or a transient read/access error, the last valid project configuration remains active (`usingLastValidSnapshot: true`) layered over live VS Code settings.
  This prevents unexpected formatting/linter resets or spurious cache invalidation storms while still displaying actionable error diagnostics.
- **First Load Invalid:** If the very first load for a workspace folder is invalid (no prior valid snapshot exists), the extension safely falls back to VS Code settings and defaults.
- **Explicit Deletion & Automatic Recovery:** Deleting the project configuration file (`not_found`) or removing the workspace folder clears the retained snapshot and reverts cleanly to VS Code settings and defaults. Saving valid JSON again automatically replaces the snapshot and clears all error diagnostics.

### Multi-Root Workspace Isolation & Cross-Root Navigation Policy
In multi-root workspaces (including nested workspace roots), every subsystem scopes state to the deepest owning workspace folder:
- **Configuration, Execution & Arguments:** Each workspace folder resolves its own project configuration file, Python interpreter, native Behave config, and volatile session execution arguments independently.
- **Index, Language Providers & Cross-Root Navigation:** Step matching, `environment.py` hooks/fixtures, tag blast radius, `WorkspaceGraph` links, Go to Definition, Find All References, Hover, Completion, Inlay Hints, and Step Rename stay strictly within the active file's owning workspace root.
  Projects with identical filenames or step patterns never produce cross-root ambiguity or jump across roots, while standalone files outside any open workspace folder remain unscoped.
- **History & Root Removal Cleanup:** Historical health trends (`MetricsHistory`) and execution results are isolated per workspace root. Removing a workspace folder cancels any in-flight test executions owned by that root and purges its caches, diagnostics, TestItems, arguments, and history without affecting remaining roots.

### Precedence Hierarchy
Configuration settings are resolved in the following order of precedence (highest to lowest):
1. **Machine-Specific Overrides**: User Settings (`behave.localExecutable`).
2. **Project-level Configuration File**: First matching file in workspace root (`.gherkin-powertoolsrc.json` > `.gherkin-powertoolsrc` > `.gherkin.json` > `.gherkin`).
3. **VS Code Workspace Settings**: Settings configured in `.vscode/settings.json`.
4. **VS Code User Settings**: Global settings.
5. **Profile Defaults**: The base profile specified (e.g. `team` or `strict`).
6. **Extension Defaults**: Standard baseline if nothing is configured.

Example:
```json
{
    "profile": "strict",
    "formatter": {
        "enabled": true
    },
    "rules": {
        "missing-colon": "error",
        "invalid-keyword": "warning"
    },
    "behave": {
        "stepGlobs": [
            "**/features/steps/**/*.py"
        ],
        "execution": {
            "executable": "behave",
            "arguments": []
        }
    }
}
```
*(Note: Properties inside this file do not use the `gherkinPowerTools.` prefix.)*
