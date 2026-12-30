# Diagnostics & Quick Fixes

Gherkin PowerTools features two sophisticated engines to ensure your Behavior-Driven Development suites are robust, maintainable, and syntactically correct: the **Real-Time AST Linter** and the **BDD Anti-Pattern Detection Engine**.

```mermaid
flowchart LR
    Edit["Edit .feature or steps/*.py"] --> Linter["Real-Time AST Linter (250ms debounce)"]
    Edit --> Anti["BDD Anti-Pattern Engine (500ms debounce)"]
    Linter --> Reg["diagnosticRegistry (RuleDiagnostic + version check)"]
    Reg --> Problems["VS Code Problems View"]
    Reg --> Fixes["Quick Fixes (Ctrl+.) and Fix All Safe"]
    Anti --> Sup["Filter via .gherkin-pt-suppressions.json"]
    Sup --> Problems
    Sup --> Dash["Gherkin Health Dashboard & Standalone CLI"]
```

---

## 1. Real-Time AST Linter

The real-time AST linter parses your `.feature` files as you type. It immediately flags structural errors and resolves step definitions across your workspace.

### Instant Diagnostics
- **Syntax Errors (`syntax-error`)**: The document contains invalid Gherkin syntax that prevents parsing.
- **Undefined Steps (`undefined-step`)**: No matching Python step definition was found for the current step keyword. If the exact step exists under a different Behave decorator (for example, `@given` instead of `@then`), the diagnostic calls it out directly (`defined as @given`).
- **Ambiguous Steps (`ambiguous-step`)**: Multiple Python step definitions match the step (deterministically ordered with no arbitrary winner).
- **Unsupported Step Matcher (`unsupported-step-matcher`)**: Emitted when static resolution is incomplete instead of falsely reporting `undefined-step`, covering dynamic Python decorators (variables, concatenations, calls, and interpolated f-strings), malformed regex or `parse`/`cfparse` syntax,
  ReDoS-rejected or timed-out regexes, custom `use_step_matcher(...)` names, unsafe custom types, and incomplete step indexing.
  On `.feature` files, diagnostics include human-readable reasons, actionable fix hints, and clickable `relatedInformation` links to the offending Python decorators; on Python step files (`steps/*.py`), `UnsupportedStepMatcherRule` surfaces inline diagnostics directly on non-evaluable or opaque-custom-type decorators, and non-evaluable definitions are excluded from `unused-steps`.
- **Missing Colon (`missing-colon`)**: A required trailing colon is missing after a keyword (e.g. Feature, Scenario).
- **Invalid Keyword (`invalid-keyword`)**: The keyword used is not valid for the current Gherkin dialect. Narrative description prose inside `Feature:`, `Rule:`, and `Scenario:` blocks (including common words across English, Spanish, French, and German) is preserved without false positives, and keyword matching requires whole-word boundaries.
- **Table Inconsistency (`table-inconsistency`)**: Rows in a Data Table or Examples block have an inconsistent number of cells.
- **Scenario with Examples (`scenario-with-examples`)**: A "Scenario" keyword is used instead of "Scenario Outline" when Examples are present.
- **Missing Examples Column (`missing-example-column`)**: A `<placeholder>` used in a `Scenario Outline` title, step, or step DataTable has no matching column in one or more `Examples:` tables.
- **Unused Examples Column (`unused-example-column`)**: An `Examples:` table column is never referenced anywhere in the `Scenario Outline` (including its title, steps, DataTables, and DocStrings), rendered with `DiagnosticTag.Unnecessary`.

### Quick Fixes (Code Actions)
When the linter detects issues, a lightbulb icon (💡) appears, offering instantaneous Quick Fixes (accessible via <kbd>Ctrl+.</kbd> or <kbd>Cmd+.</kbd>):
- **Add Missing Colon**: Fixes structural mistakes like missing colons on `Feature` or `Scenario`.
- **Change Keyword**: Corrects misspelled keywords to a valid one for your dialect. It safely detects structural misuses of `Examples` or `Scenarios` aliases and strictly converts them back to valid `Scenario` keywords to enforce BDD best practices.
- **Convert to Scenario Outline**: Automatically changes a `Scenario` to a `Scenario Outline` when an `Examples:` block is present (`scenario-with-examples`).
  For plain `Scenario` blocks without `Examples:`, a dedicated **Convert to 'Scenario Outline'** Refactoring Code Action (`RefactorRewrite`) also extracts quoted string and numeric literals into `<placeholders>` (inferring Python parameter names when available) and generates an aligned, dialect-aware `Examples:` table in memory.
- **Extract Common Steps to Background**: When 2 or more scenarios in the same `Feature` or `Rule` share leading `Given` preconditions, a dialect-aware `RefactorExtract` Code Action moves the shared prefix (including identical attached Data Tables / DocStrings) into a new or existing `Background:` block in memory while promoting any remaining leading `And` step back to `Given`.
- **Create Empty Step Definition / Create All Missing Step Definitions / Change Step Keyword**: For `undefined-step` errors, generates a syntactically valid Python stub adapted to the target file's active `use_step_matcher(...)` (`parse`, `cfparse`, or `re`).
  When 2 or more unique `undefined-step` diagnostics exist in the active `.feature` file, <kbd>Ctrl+.</kbd> also surfaces **Create all N missing step definitions in this file** (also available via Command Palette as **Gherkin PowerTools: Create All Missing Step Definitions** and from the Command Center) to generate all missing stubs in one pass.
  Generated stubs escape quotes, backslashes, control characters, and literal `{`/`}` braces, convert Scenario Outline `<placeholders>` into valid non-keyword Python parameters, prefix Python reserved keywords (such as `class` or `return`) in function names, stay scoped to the active workspace folder in multi-root setups, and skip insertion when a compatible decorator already matches the step.
  When the step already exists under another keyword (e.g., `@given`), also offers a dialect-aware **Change keyword to '...'** Quick Fix so you can switch keywords instead of creating a duplicate step.
- **Fix Table Inconsistency**: Inserts a missing closing pipe (`Insert missing closing '|'`) when all expected cells are already present, or adds missing cells (`Add missing cells`) / removes overflowing cells (`Remove extra cells`) using unescaped pipe boundaries so escaped `\|` cells and trailing inline `#` comments are preserved intact.
  On well-formed Data Tables and `Examples:` tables, <kbd>Ctrl+.</kbd> also offers in-memory **Add column**, **Duplicate table row**, **Delete column**, and **Sort table by column (A→Z / Z→A)** refactorings that preserve alignment, escaped `\|` cells, and inline `#` comments.
- **Add Missing Examples Column (`Add '<param>' column to Examples`)**: Appends the missing `<param>` column to the header and empty cells to every data row after the final unescaped pipe delimiter of each `Examples:` table lacking it.
- **Remove Unused Examples Column (`Remove unused column '<col>'`)**: Cleanly deletes an unreferenced column from the `Examples:` header and body rows (preserving escaped `\|` pipes; disabled if it is the sole column).

#### Batch Quick Fixes & Edit Safety
Run the **Gherkin PowerTools: Fix All Safe Auto-Fixable Problems** command to automatically correct all non-overlapping, deterministic (semantics-preserving) Quick Fixes across the active document without breaking undo history: `missing-colon`, `invalid-keyword`, `scenario-with-examples`, and closing-pipe-only `table-inconsistency` rows.
A `table-inconsistency` row qualifies only when all expected cells matching a closed header are already present and only the trailing `|` is missing; rows with missing or extra cells remain manual Quick Fixes (<kbd>Ctrl+.</kbd>) so batch fixing never silently invents empty test data or truncates values.
Before applying any Quick Fix or Fix All `WorkspaceEdit`, the extension validates document version freshness and range bounds, deduplicates overlapping or no-op edits, enforces Workspace Trust for disk-writing actions (`Create empty step definition`, `Extract Steps`, and `Suppress`), and verifies the `applyEdit` result so rejected or stale edits never report false success.

---

## 2. BDD Anti-Pattern Detection Engine

The Anti-Pattern Engine runs on a 500ms debounce to conserve system resources. It analyzes your entire test suite layout (features, scenarios, and Python implementations) to identify architectural and maintainability issues.

### Heuristic Rules

These rules evaluate the design of your test suite. Their severity and thresholds are fully configurable in `gherkinPowerTools.rules`.

- **Oversized Scenario (`oversized-scenario`)**: The Scenario exceeds the step threshold (default: `15` steps), suggesting it is testing too much.
- **Oversized Feature (`oversized-feature`)**: The Feature file exceeds the total step threshold (default: `50` steps), pointing directly to the `Feature:` header line.
- **Ambiguous Step Definition (`ambiguous-step-definition`)**: A Python step definition pattern overlaps with other definitions within the same workspace root, causing ambiguity during execution.
- **Duplicated Steps (`duplicated-steps`)**: Duplicate evaluable Python step definitions share the same matcher type, semantic keyword, and pattern within the same workspace root (non-evaluable dynamic decorators and sibling workspace roots are excluded to avoid false positives).
- **Unused Steps (`unused-steps`)**: Python step definitions exist but are not used anywhere. The engine uses a robust `uri:line` deterministic identity within the WorkspaceGraph to guarantee 100% accuracy in blast-radius analysis, preventing false "Unused" positives for steps with identical regex patterns.
- **Excessive Tags (`excessive-tags`)**: Too many tags are applied to a single Feature or Scenario (default: `5` tags, default severity: `info`).
- **Inconsistent Formatting (`inconsistent-formatting`)**: Detects trailing spaces and tabs on Gherkin step lines (default severity: `info`) and highlights the exact offending step line.

---

## Configuring Rules

You can customize the severity of every rule (except `syntax-error`, which is always an error) across both the Linter and the Anti-Pattern Engine.

Configure `gherkinPowerTools.rules` in your VS Code settings or `.gherkin-powertoolsrc.json` team configuration using severity strings or threshold objects. Both formats work identically across the Editor, Health Dashboard, and CLI:

```json
"gherkinPowerTools.rules": {
    "undefined-step": "error",
    "ambiguous-step": "warning",
    "oversized-scenario": {
        "severity": "warning",
        "maxSteps": 20
    },
    "excessive-tags": {
        "severity": "info",
        "maxTags": 8
    },
    "unused-steps": "info"
}
```

*(Omitting `"severity"` in a rule object keeps the rule's default severity. Legacy nested `"params": { "maxSteps": 20 }` syntax also remains supported.)*

**Allowed Severities:**
- `"error"`: Red squiggle (fails CLI checks).
- `"warning"`: Yellow squiggle.
- `"info"`: Blue squiggle.
- `"hint"`: Three faded dots under the text.
- `"off"`: Completely disables the rule.

---

## Suppressing Findings

If a heuristic anti-pattern finding is deliberate or unavoidable (e.g., a massive legacy scenario you cannot break apart right now), you can suppress it.

1. Place your cursor on the rule violation in your editor.
2. Open the Quick Fix menu (<kbd>Cmd+.</kbd> or <kbd>Ctrl+.</kbd>) and select **Suppress 'rule-id'** (for example, `Suppress 'oversized-scenario' for this Scenario`).
3. You will be prompted to provide a mandatory **reason** (e.g. "Approved legacy component").
4. The suppression is recorded in a structural ledger at the root of your workspace (`.gherkin-pt-suppressions.json`).

> [!TIP]
> **Multi-root and Cross-Platform Support:** The suppression engine is fully multi-root workspace aware and stores suppressions locally relative to each workspace folder.
> The engine automatically canonicalizes paths, safely ignoring casing differences on macOS and Windows so suppressions reliably silence diagnostics across operating systems.

The diagnostic is immediately removed from the editor across both the Real-Time Linter and the Anti-Pattern Engine. Note that core parsing errors like `syntax-error` cannot be disabled or suppressed.
