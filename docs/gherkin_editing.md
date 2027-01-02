# Gherkin Editing

Gherkin PowerTools provides a powerful suite of editing features that work out of the box for **any** Gherkin-based project (Cucumber, SpecFlow, Behave, Playwright BDD, Karate, etc.).

---

## Formatting

The built-in formatter is powered by the official `@cucumber/gherkin` AST, ensuring that your code is formatted safely and standardizes whitespace across your entire team.

### Triggering the Formatter

You can format the entire document, just a selection, or align tables automatically as you type:
- **Format Document:** <kbd>Shift+Alt+F</kbd> (<kbd>Shift+Option+F</kbd> on macOS)
- **Format Selection:** <kbd>Ctrl+K Ctrl+F</kbd> (<kbd>Cmd+K Cmd+F</kbd> on macOS)
- **Format On Type (`|` and `Enter`):** Enabled out of the box for `.feature` files via language-scoped `[feature]` defaults. It automatically aligns the active Data Table or `Examples:` table whenever you close a cell with `|` or press <kbd>Enter</kbd> at the end of a row.
  It works locally even while the current row or other scenarios are incomplete, respects escaped `\|` pipes, and ignores tables inside DocStrings.

To disable live on-type table alignment while keeping manual formatting (`Shift+Alt+F`), override it in your VS Code settings:

```json
"[feature]": {
  "editor.formatOnType": false
}
```

```mermaid
flowchart LR
    subgraph OnType["Live On-Type Formatting ('|' or Enter)"]
        T1["Contiguous '|' row scan (no full AST required)"] --> T2["Preserves header indent & escaped pipes"]
        T2 --> T3["Skips DocStrings & aligns new line on Enter"]
    end
    subgraph FullFmt["Document / Range Formatting (Shift+Alt+F / Ctrl+K Ctrl+F)"]
        F1["Official @cucumber/gherkin AST"] --> F2["Safe-Unit Grouping (Range) + Keyword Table Alignment"]
        F2 --> F3["Wraps/Sorts Tags, Blank Lines & Formats JSON DocStrings"]
    end
```

### Formatter Behavior

- **Idempotence & Range Formatting:** Document formatting, range formatting, and live on-type table alignment are strictly idempotent (`format(format(x)) === format(x)` with zero second-pass edits) across supported settings, CRLF/LF line endings, and 70+ Gherkin dialects.
  When formatting a specific selection (Range Formatting), the extension employs a **Safe-Unit Grouping Model** to minimize formatting blast radius.
  Instead of unexpectedly expanding to format an entire Scenario, it groups contiguous structural elements (such as data tables with or without intervening comments, doc strings, and tag blocks) into safe, atomic units.
  It only expands your selection to the nearest safe boundaries, ensuring editing two steps doesn't inadvertently format the rest of the document.
- **Syntax Error Handling:** The formatter requires a valid Gherkin AST. If your document contains syntax errors or incomplete input (such as a missing colon or an unclosed `"""` DocString), automatic formatting (like Format on Save) returns zero edits silently without leaving partial state.
  If you trigger the Format Document command explicitly via the Command Palette or keyboard shortcut, you will receive a single concise actionable warning.
- **Semantic Preservation Safety Guard:** Formatting changes layout only (whitespace, alignment, and blank lines), except when explicitly configured via `tags.sort: "alphabetical"` or lossless `docStrings.formatJson`.
  Before applying document or range edits, the formatter re-parses the result and verifies semantic AST equivalence (feature metadata, comments, tags, Rules, Backgrounds, Scenarios, Examples, unescaped Data Table cells, and DocString content), aborting non-destructively if any semantic drift or syntax error is detected.
- **Tables:** Data Tables and Examples align dynamically to the preceding step text (by default), preserve escaped values (`\|`, `\\`, `\n`), preserve trailing inline `#` comments on rows, and keep unified column widths even when `#` comments appear between rows.
- **Doc Strings:** Content inside `"""` or ```` ``` ```` doc strings is aligned to the step keyword (or preserved according to configuration), empty DocStrings stay empty without extra blank lines, and escaped delimiters (`\"\"\"` / ```` \`\`\` ````) are preserved safely.
  - **Lossless JSON Formatting:** When `gherkinPowerTools.docStrings.formatJson` is `auto` or `tagged`, valid JSON payloads are pretty-printed only when round-tripping is lossless (preserving 64-bit integers beyond `Number.MAX_SAFE_INTEGER`, exact decimal formatting such as `10.00`, and duplicate JSON keys verbatim).
- **Tags:** Long lines of tags are wrapped or kept on a single line depending on your settings, inline `#` comments on tag lines are preserved, and stray blank lines inside multi-line tag blocks are collapsed cleanly.
- **Comments & Encoding:** Comments (including comment-only files with no `Feature:` header yet) and leading UTF-8 BOMs (`\uFEFF`) are preserved properly.
- **Blank Lines:** Standardizes blank lines between Scenarios, Rules, and Backgrounds.

See the [Configuration](configuration.md#formatting-settings) section for adjusting spacing, table alignment, and tag wrapping.

---

## Diagnostics and Linter

The real-time AST linter validates your Gherkin structure **as you type**. It gracefully handles incomplete documents and only reports actionable errors.

### Structural Diagnostics
- **Missing Colons:** Ensures `Feature:`, `Scenario:`, `Background:`, etc., have their required trailing colon.
- **Invalid Keywords:** Detects misspelled Gherkin keywords using Levenshtein distance matching for your specific dialect (short words require an exact match to prevent false positives). (The linter intelligently ignores all text inside `"""` DocStrings, preventing false-positive keyword flags on code snippets or JSON data).
- **Semantic Errors:** Validates nesting (e.g., placing an `Examples:` block inside a plain `Scenario` instead of a `Scenario Outline`) as well as missing or unused `Examples:` table columns in `Scenario Outline` blocks (with Quick Fixes to add missing columns or remove unused ones).
- **Table Inconsistency:** Detects unclosed `|` pipes and inconsistent column counts across rows.

*Note: For Python Behave projects, the linter also flags Undefined and Ambiguous steps (default severity: `error`). See [Python Behave](python_behave.md).*

### Diagnostic Freshness & Resource Cleanup Policy
- **Generation and Version Guards:** Real-time lint runs track per-URI request IDs, document versions, workspace/configuration generations, `SymbolCache` generations, and cooperative cancellation tokens.
  When rapid edits, step definition updates, or configuration changes arrive while a slower analysis is in flight, superseded passes are cancelled and discarded so only the latest document state can publish diagnostics.
- **Closed, Deleted, and Renamed Resources:** Real-time linter diagnostics (`gherkin`) are cleared immediately when a document is closed, deleted, renamed (clearing the old URI before re-linting open targets), or when its workspace folder is removed or linting is disabled.
  Workspace-level anti-pattern diagnostics (`gherkin-antipatterns`) reflect the disk-backed workspace graph, immediately clear deleted/renamed resources and disabled states, and invalidate in-flight analyses so deleted or renamed findings are never resurrected.

### Quick Fixes & Refactoring
For common structural errors (like a missing colon or misspelled keyword), place your cursor anywhere on the line with the underlined text and press <kbd>Ctrl+.</kbd> (<kbd>Cmd+.</kbd> on macOS) or click the lightbulb to apply a Quick Fix.

#### Convert Scenario to Scenario Outline
Place your cursor on any plain `Scenario` (or inside a step containing quoted strings or numeric literals) and trigger **Refactor / Quick Fix** (<kbd>Ctrl+.</kbd> or <kbd>Ctrl+Shift+R</kbd>) to run **Convert to 'Scenario Outline'**:
- **Automatic Literal Extraction:** Extracts double-quoted strings (`"alice"` → `"<param>"`), standalone single-quoted strings (`'gold'` → `'<param>'`, without breaking contractions like `don't` or `user's`), and standalone numeric literals (`10.0`, `42`, `-5` → `<param>`) while leaving Data Tables, DocStrings, comments, and existing `<placeholders>` untouched.
- **Smart Column Naming & Deduplication:** When a step unambiguously matches an indexed Python Behave definition, column names are inferred automatically from the Python parameter names (for example `<username>` or `<expected>`); otherwise deterministic names (`<param1>`, `<param2>`) are generated, reusing the same placeholder when an identical literal repeats within the scenario.
- **Dialect-Aware & Escaped Examples Table:** Rewrites the header and inserts an aligned `Examples:` table using the active document's Gherkin dialect (such as `Esquema del escenario` / `Ejemplos` in Spanish, `Plan du scénario` / `Exemples` in French, or `Szenariogrundriss` / `Beispiele` in German), escaping `|` (`\|`) and `\` (`\\`) losslessly.
  Runs purely in memory and remains available in Restricted Mode.

#### Extract Common Steps to Background
When 2 or more `Scenario` / `Scenario Outline` blocks inside the same `Feature` or `Rule` share identical leading `Given` preconditions, place your cursor on any shared step (or the scenario / `Rule` / `Feature` header) and press <kbd>Ctrl+.</kbd> (<kbd>Ctrl+Shift+R</kbd>) to run **Extract common steps to 'Background'**:
- **Scope-Aware & Rule-Isolated:** Extracts into a `Rule`-level `Background:` without touching sibling rules, or into a `Feature`-level `Background:` only when every scenario in the `Feature` shares the prefix without conflicting `Rule` backgrounds.
- **Appends Cleanly & Promotes Continuations:** Inserts a new localized `Background:` above the first scenario (preserving its `@tags`) or appends to an existing `Background:` using the dialect's `And` keyword.
  Promotes any newly leading `And` step in each scenario back to the primary `Given` keyword, moves identical attached Data Tables / DocStrings, and skips `Scenario Outline` `<placeholder>` steps so the resulting `Background:` stays valid.
- **70+ Dialects & Restricted Mode:** Uses the document's active dialect (`Antecedentes:`, `Contexte:`, `Grundlage:`, etc.) and runs purely in memory without requiring Workspace Trust.

#### Table Quick Refactorings (Data Table & Examples)
Place your cursor in any cell of a well-formed Gherkin Data Table or `Examples:` table (outside DocStrings) and press <kbd>Ctrl+.</kbd> (<kbd>Ctrl+Shift+R</kbd>) to run in-memory table refactorings:
- **Add column after '&lt;col&gt;'**: Inserts a new aligned column immediately after the active column across header and body rows, allocating a unique `new_col` header name.
- **Duplicate table row**: Duplicates the active body row cleanly below the current line while keeping column widths aligned.
- **Delete column '&lt;col&gt;'**: Removes the active column across all rows (when 2 or more columns exist) and realigns the remaining columns.
- **Sort table by '&lt;col&gt;' (A→Z / Z→A)**: Sorts body rows deterministically by the active column (automatically detecting numeric/currency/percentage columns vs natural text, omitting no-op directions, and skipping tables with intervening `#` row comments).
  All four actions preserve escaped `\|` pipes and trailing inline `#` comments, work across all 70+ Gherkin dialects, and stay enabled in Restricted Mode.

#### Batch Quick Fixes
Run the **Gherkin PowerTools: Fix All Safe Auto-Fixable Problems** command to automatically correct all non-overlapping, deterministic (semantics-preserving) Quick Fixes across the entire active document without breaking undo history.
Quick Fixes, Fix All, and batch step creation honor cooperative cancellation tokens and document version checks, aborting without applying partial edits if cancelled or if the document changes mid-operation.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/auto-corrections.gif" alt="Quick Fix - correct keyword typos with one keypress" width="680" />
</div>

---

## Navigation and UI

### Syntax Highlighting
Gherkin PowerTools ships a built-in, theme-adaptive TextMate grammar (`syntaxes/gherkin.tmLanguage.json`) combined with a 70+ dialect semantic highlighter, giving instant highlighting on any Dark or Light VS Code theme with no extra Gherkin extension required:
- **Comments & Directives:** `#` comments and `# language:` headers use native TextMate comment scopes (also enabling `notIn: ["comment"]` auto-closing protection).
- **Embedded DocStrings:** `"""json` / ```` ```json ```` and `"""xml` / ```` ```xml ```` DocStrings highlight with VS Code's native JSON and XML grammars.
- **Steps, Data & Tags:** Highlights `@tags` / `@fixture.*`, keywords, quoted strings, `<placeholders>`, numeric values, and Data Table pipes (`|` and `\|` escapes).

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/highlighting.gif" alt="Semantic syntax highlighting" width="680" />
</div>

### Document Outline

The extension natively integrates with VS Code's Outline view and Breadcrumbs.
- You can navigate large `.feature` files easily by clicking on scenarios or rules in the sidebar.
- Outline nodes update in real-time as you type, showing the full `Feature > Rule > Background / Scenario > Steps` hierarchy.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/outline.gif" alt="Document Outline navigation for Feature, Rule, Scenario, and Step hierarchy" width="680" />
</div>

### Semantic Folding & Native Editing Ergonomics

Gherkin PowerTools ships a native `language-configuration.json` and an AST-backed `FoldingRangeProvider` for `.feature` files:
- **Line Comments (`Toggle Line Comment`, <kbd>Ctrl+/</kbd> / <kbd>Cmd+/</kbd>, or <kbd>Ctrl+K Ctrl+C</kbd> on non-US keyboards):** Comment and uncomment individual steps or entire selections with `#`.
- **Auto-Closing & Surrounding Pairs:** Typing `"` or `<` automatically closes the pair, and selecting text before typing `"`, `'`, `<`, or `|` wraps the selection cleanly; `"""` and ```` ``` ```` DocStrings auto-close as well.
- **Smart Auto-Indentation:** Pressing <kbd>Enter</kbd> after `Feature:`, `Rule:`, `Background:`, `Scenario:`, `Scenario Outline:`, or `Examples:` (including localized EN/ES/FR/DE/PT keywords) automatically indents the next line.
- **AST Semantic Folding:** Collapse and expand `Feature`, `Rule`, `Background`, `Scenario`, `Scenario Outline`, `Examples`, Data Tables, multi-line DocStrings (even with internal blank lines), and `#` comment blocks across all 70+ Gherkin dialects.
  Works seamlessly with native VS Code folding shortcuts such as **Fold All Block Comments** (<kbd>Ctrl+K Ctrl+/</kbd>), **Fold Level 2** (<kbd>Ctrl+K Ctrl+2</kbd>), **Fold All** (<kbd>Ctrl+K Ctrl+0</kbd>), and **Unfold All** (<kbd>Ctrl+K Ctrl+J</kbd>).

### Find All References
When using Python Behave, placing your cursor on a Gherkin step and pressing <kbd>Shift+F12</kbd> (or selecting *Find All References* from the right-click menu) resolves all usages of that step across your workspace, including Python `context.execute_steps(...)` calls.
Hover, Go to Definition, and Find All References share the same dialect-aware matcher, canonical resource identity, and DocString exclusion guard, keeping tag blast radius, `environment.py` symbols, unsupported matchers, and references strictly scoped to the active workspace folder.
Ambiguous matches report all overlapping candidates in deterministic order, multiline decorators preserve their full start-to-end range and raw string prefixes, and cancelled or missing-index lookups degrade cleanly without stale locations.

### Impact-Aware Step Rename
When using Python Behave, you can natively rename Gherkin steps across your entire workspace by pressing <kbd>F2</kbd> (or *Rename Symbol* from the context menu) from a `.feature` step or by placing the cursor inside a static Python step decorator pattern string literal (single-quoted, double-quoted, triple-quoted multiline, raw `r`/`R`, or `re.compile(...)`).
In Python files, `prepareRename` targets only the exact inner pattern range and rejects cursors outside a valid static pattern (such as `@given`, closing parentheses, inline comments, `re.IGNORECASE` flags, adjacent lines, `def` headers, stacked-decorator gaps, and dynamic expressions or interpolated f-strings).
Applied edits modify only the targeted pattern literal, preserving original quotes, prefixes, escapes, module qualifiers, multiline layout, `re.compile` flags, and inline comments.
Rename is fully dialect-aware across all 70+ Gherkin languages (preserving localized keywords such as `Dado`, `Cuando`, `Y`, `Wenn`, `Angenommen`, `Gegeben sei`, `Und`, `Lorsqu'`, `Et`, `And`, `But`, and `*`, indentation, and extra spacing) and preserves both typed Python `{param}` specifiers and `Scenario Outline` `<placeholder>` tokens across usages.
Gherkin PowerTools features **progressive disclosure**: if the blast radius of your rename is small, it applies instantly.
If the rename is "high impact" (affecting multiple files or many scenarios), it safely triggers VS Code's native Refactor Preview pane, allowing you to manually review all exact changes before committing them.
Ambiguous, unsupported/dynamic, empty, cancelled, stale-document, or untrusted renames and step extractions abort cleanly without partial edits.

### Stale Reference & Remote Navigation Safety
Across Go to Definition, Impact Details QuickPick, the Project Health Dashboard, and the Execution Inspector, navigation targets are verified against canonical resource identity and live file availability (both local `file://` and remote `vscode-remote://` / `vscode-vfs://` workspaces).
If a historical file was renamed, deleted, or modified after a run, the extension reports the stale reference clearly (and rejects unrelated out-of-workspace paths) instead of silently opening a lookalike file with the same basename.

### AST-Based Parameter Completion & Multi-Row Outline Resolution
When authoring `Scenario Outline` steps, typing `<` automatically triggers IntelliSense populated with the headers from your `Examples:` tables (cleanly consuming any auto-closed `>` right after the cursor so accepting a suggestion never produces double `>>`).
This engine uses the core AST instead of basic regex, meaning it natively understands escaped pipes (`\|`), automatically merges multiple `Examples` tables in the same scenario, and prevents autocomplete suggestions from bleeding over into adjacent scenarios.
During mid-flight typing where the syntax tree is temporarily broken, it uses an instantaneous, constrained regex fallback to guarantee fluid keystroke responses.

Diagnostics, `WorkspaceGraph`, **Go to Definition**, **Hover**, and **Find All References** expand every `Examples:` block and row rather than generalizing only the first row:
- **Row-Level Accuracy:** If row 1 matches a typed step definition (e.g., `{amount:d}`) but row 2 or a second `Examples:` block does not match (or matches ambiguously), the linter flags the exact failing rows and the workspace graph keeps the step unresolved while still linking all valid step definitions matched by other rows.
- **Deduplication & Missing Placeholders:** Duplicate rendered step texts across rows are matched only once while preserving per-row line outcomes, and rows missing a `<placeholder>` column are explicitly marked `missing_placeholder` instead of falsely matching typed patterns.
- **Bounded Large Tables:** Expansion is bounded (`500` rows / `100` unique rendered texts per step by default). When an outline exceeds these caps, analysis stops cleanly and reports an explicit informational diagnostic (`incomplete-outline-analysis`) and hover note showing how many rows were evaluated and skipped.

### Background & Rule Inheritance
Effective scenario expansion follows Gherkin and Behave scoping rules consistently across `WorkspaceGraph`, `ImpactAnalyzer`, Scenario Outline row hover previews, cursor-to-scenario commands, native Test Explorer, and Execution Inspector:
- **Exact Scope & Order:** Top-level scenarios inherit `Feature` `Background` steps followed by their own authored steps. Scenarios and `Scenario Outline` blocks inside a `Rule` inherit `Feature` `Background` → enclosing `Rule` `Background` → authored steps, with strict isolation across sibling `Rule` blocks and clean handling of empty `Background` sections.
- **Inherited vs Authored Steps:** Inherited `Background` steps are explicitly distinguished by origin (`feature_background`, `rule_background`) from authored `scenario` steps in `WorkspaceGraphGeneration.getEffectiveScenarioSteps()` and Execution Inspector Timeline badges (`Feature BG` / `Rule BG`).
  In Scenario Outline row hover previews, inherited `Background` steps remain verbatim while only authored steps interpolate `<placeholders>`.
- **Block Boundaries & Tag Inheritance:** Effective tags merge `Feature` → `Rule` → `Scenario` → `Examples` cleanly, and cursor-based scenario commands respect `Rule` and `Background` boundaries so placing the cursor inside a `Rule` header or `Background` never targets a scenario from a preceding `Rule`.

### Tag & `@fixture.*` Autocompletion (`@`)
Typing `@` on a Gherkin tag line triggers instant in-memory IntelliSense backed by `FeatureCache` and `EnvironmentIndexService`:
- **Behave `@fixture.*` & Hooks (`environment.py`):** Surfaces `@fixture.<name>` definitions and tags handled by `before_tag`/`after_tag` hooks right at the top with their Python docstrings and source file locations, strictly scoped to the active workspace folder.
- **Workspace Tags by Frequency:** Suggests existing project tags (e.g., `@smoke`, `@regression`) ordered by scenario usage count within the same workspace root so teams avoid silent tag typos and cross-root leakage.
- **Context-Aware Guardrails & Deterministic Ranking:** Automatically excludes tags already placed on the same line and never triggers tag, placeholder, or step completions inside `#` comments or `"""` / ```` ``` ```` DocStrings.
  Step suggestions rank exact literal, parameterized, prefix, and partial matches deterministically, demote custom/unsupported matchers, group same-file `step_impl` duplicates as ambiguous definitions, escape `$` and `{{`/`}}` literals safely in snippets, and mark results `isIncomplete` while indexing is in progress.

### Breadcrumbs
VS Code’s breadcrumb navigation at the top of the editor is fully populated, allowing you to quickly jump between scenarios in large files.

### Dialect Support
The extension supports all 70+ official Cucumber Gherkin dialects (including English, Spanish `# language: es`, German `# language: de`, and French `# language: fr`) using the parser's `@cucumber/gherkin` dialect registry consistently across matching, formatting, diagnostics, refactoring, navigation, and native Test Explorer discovery:
- **Language Directives (`# language: <code>`):** Recognized in leading blank/comment lines (tolerating UTF-8 BOM), preserved at column 0 during formatting, ignored when placed after `Feature:` content per the Gherkin specification, and safely fallen back to English (`en`) when an unknown code is specified.
- **Localized Semantics & Continuation Keywords:** Multi-word keywords (`Gegeben sei`, `Étant donné que`, `Esquema del escenario`), elided keywords (`Lorsqu'`, `Et qu'`), and `And`/`But`/`*` continuations (`Y`/`Pero`, `Und`/`Aber`, `Et`/`Mais`) resolve identically across matching, `GherkinLinter`, `WorkspaceGraph`, Go to Definition, and Hover.
  **Rename Symbol** (`F2`), **Extract Step**, `scenario-with-examples` Quick Fixes, fallback tag parsing, and Test Explorer `Examples` row discovery all use the document's active dialect rather than English-only keywords.
