# Configuration Profiles

Gherkin PowerTools supports **Configuration Profiles** via the `.gherkin-powertoolsrc.json` file. This allows teams to share a strict formatting baseline and anti-pattern enforcement across the repository, ensuring all contributors (and CI pipelines) adhere to the same standards.

## Purpose
- **Consistency**: Share formatting rules (e.g., indentation, table alignment) across all developers.
- **Portability**: Ensure the standalone CLI (`@carlos-camara/gherkin-pt`) uses the exact same rules as the VS Code extension.
- **Enforced Team Standards**: Repository settings in `.gherkin-powertoolsrc.json` take precedence over local `.vscode/settings.json` and User Settings, while machine-specific paths (such as `gherkinPowerTools.behave.localExecutable`) remain locally overridable in User Settings.

## File Format and Storage Location

Create a `.gherkin-powertoolsrc.json` file (recommended) in the root of your workspace folder. For backwards compatibility, the extension, JSON schema validation, watchers, diagnostics, and standalone CLI also recognize these root-level aliases in strict precedence order:

1. `.gherkin-powertoolsrc.json` *(primary)*
2. `.gherkin-powertoolsrc`
3. `.gherkin.json`
4. `.gherkin`

In multi-root and nested-root workspaces, each workspace folder resolves its own root configuration independently; config files inside non-root subdirectories are ignored. If multiple aliases exist in the same root, the highest-precedence file takes effect and shadowed aliases receive a warning diagnostic.

```json
{
  "profile": "team",
  "indentation": {
    "steps": 4
  },
  "tables": {
    "alignToKeyword": true
  },
  "emptyLines": {
    "betweenScenarios": 1
  }
}
```

## Available Profiles

Gherkin PowerTools exposes profiles for Formatting (`profile`).

### Formatting Profiles (`profile`)
You can specify a base `profile` to inherit a predefined set of formatting rules:

- `custom` (Default): Extension defaults — configure individual settings manually.
- `strict`: Strict consistency: 4-space indent, alphabetical tags, 1 blank line between scenarios.
- `team`: Standard team baseline: sensible defaults for large projects without being restrictive.
- `minimal`: Low-interference: 2-space indent, table and DocString keyword alignment off, tags on one line, no blank line enforcement.
- `legacy`: Targets older Gherkin/SpecFlow codebases: 2-space indent, table alignment off.

## Validation and Schema

Gherkin PowerTools contributes a root-scoped JSON schema (`gherkin-powertools.schema.json`) for all four supported filenames (`/.gherkin-powertoolsrc.json`, `/.gherkin-powertoolsrc`, `/.gherkin.json`, and `/.gherkin`). When editing any of these files at a workspace root in VS Code, you receive autocomplete, hover descriptions, and validation for all supported settings.

## Refresh Behavior and Performance

When you create, edit, or delete any supported project configuration file at a workspace folder root, the extension automatically detects the change, clears stale diagnostics from deleted or shadowed files, and re-evaluates only the affected workspace folder's configuration.

To prevent expensive, full-workspace rebuilds when configuration changes, Gherkin PowerTools emits fine-grained invalidation events (`stepDiscoveryConfigChanged`, `featureDiscoveryConfigChanged`, `diagnosticsConfigChanged`, `formattingConfigChanged`, and `executionConfigChanged`).
The caching layers intercept these events and selectively rebuild *only* the specific workspace folder's cache that was affected by the profile change.

## Precedence and Overrides

Configuration values are resolved in the following order (highest precedence first):

1. **Machine-Specific Overrides**: Settings scoped as `machine-overridable` (e.g., `behave.localExecutable`) set in User Settings.
2. **Configuration Profile**: `.gherkin-powertoolsrc.json` in the workspace root.
3. **Workspace Folder Settings**: `.vscode/settings.json` in the specific folder.
4. **Workspace Settings**: `.vscode/settings.json` at the workspace level.
5. **User Settings**: Global VS Code `settings.json`.
6. **Default Profile**: Inherited from `gherkinPowerTools.profile`.

This means a developer can enforce a strict standard via `.gherkin-powertoolsrc.json` for the repository, which will securely override any local workspace or user settings, ensuring all contributors and CI pipelines use the same baseline. Machine-specific overrides like local executables must be placed in global User Settings.
