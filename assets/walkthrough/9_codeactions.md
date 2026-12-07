# 💡 Real-Time Linter & Intelligent Quick Fixes

Gherkin PowerTools monitors your `.feature` files **as you type** using the official `@cucumber/gherkin` AST parser — and catches mistakes before Behave ever runs.

---

## What the Linter Detects

| Diagnostic | Severity | Example |
|------------|----------|---------|
| **Missing colon** | Error | `Feature My App` → should be `Feature: My App` |
| **Misspelled keyword** | Error | `Givn I login` → did you mean `Given`? |
| **Semantic structure error** | Warning (configurable) | `Examples:` inside a plain `Scenario` (not `Scenario Outline`) |
| **Table column inconsistency** | Error | Rows in a Data Table or `Examples:` table have mismatched cell counts |
| **Missing Examples column** | Error | `<placeholder>` in a `Scenario Outline` has no matching column in `Examples:` |
| **Unused Examples column** | Warning | Column in `Examples:` is never referenced in the `Scenario Outline` |
| **Undefined step** | Error (configurable) | Step has no matching Python `@given`/`@when`/`@then` decorator \* |
| **Ambiguous step** | Error (configurable) | Step matches more than one Python regex — Behave would fail at runtime \* |

\* *Requires the Symbol Cache to be ready — typically 2–5 seconds after VS Code opens. Syntax and structural diagnostics are always available immediately.*

Errors appear as **red underlines** in the editor, **red markers** in the scrollbar minimap, and **entries in the Problems panel** (`Cmd+Shift+M` / `Ctrl+Shift+M`).

---

## Intelligent Fault Tolerance

The linter uses a **multi-pass hybrid parsing strategy** so you always get pinpoint diagnostics even in severely malformed files:

1. **Primary AST pass** — strict, official Cucumber parser
2. **Cascading error suppression** — when the parser crashes, only the root cause is flagged (no "wall of red squiggles" on valid lines below the error)
3. **Heuristic fallback** — if the AST parse fails completely, a text scanner enforces structural rules (e.g. `Examples` under `Scenario`)
4. **Dynamic line mapping** — AST node positions are remapped to physical editor lines, so every underline lands on the exact offending character

---

## Quick Fixes — `Cmd + .` / `Ctrl + .`

When a diagnostic appears, click the lightbulb or press `Cmd+.` (macOS) / `Ctrl+.` (Windows) to see available fixes:

- **Insert missing `:`** — appends `:` to `Feature`, `Scenario`, `Scenario Outline`, etc.
- **Replace with `Given` / `When` / `Then`** — Levenshtein-distance typo correction for misspelled keywords
- **Convert to `Scenario Outline`** — converts a `Scenario` that accidentally contains an `Examples:` block
- **Add missing cells / Remove extra cells** — fixes mismatched column counts across table rows
- **Add `'<param>'` column to Examples / Remove unused column `'<col>'`** — keeps `Scenario Outline` `<placeholders>` and `Examples:` columns in sync
- **Change keyword to `'Given'` / `'When'` / `'Then'`** — when an `undefined-step` already exists under a different Behave decorator (e.g., `@given`), switches the step keyword (dialect-aware) instead of duplicating the step
- **Create empty step definition** — generates a Python stub (`@given(...)`) in your `steps/` folder; handles emoji, quotes, and `And`/`But` keyword inheritance automatically; guarantees collision-free function names
- **Suppress `'<rule-id>'`** — records a deliberate exception with a mandatory reason in `.gherkin-pt-suppressions.json`
- **Fix All Safe Auto-Fixable Problems** — run from the Command Palette to apply all deterministic safe fixes (`missing-colon`, `invalid-keyword`, `scenario-with-examples`) across the active document

---

## i18n / Dialect Support

All diagnostics and quick fixes are fully **dialect-aware**. Add `# language: es` (or any of 70+ supported languages) and the linter adapts — fuzzy-matching, error messages, and corrections use your local Gherkin keywords.

> **Example:** Typing `Caract` in a Spanish `.feature` file suggests `Característica:` — not `Feature:`.
