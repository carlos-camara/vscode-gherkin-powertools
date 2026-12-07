# 🔍 Pull Request Overview

> **👋 Thanks for contributing to Gherkin PowerTools!**
> Please read [`CONTRIBUTING.md`](../CONTRIBUTING.md) before submitting. PRs that skip the checklist below will not be merged.

<!-- Provide a clear, concise description of what this PR does and why.
     Start with the user problem, then explain your solution. -->

---

## 🎯 Motivation & Context

<!-- Why is this change needed? What user pain does it solve?
     Link to any open issues:  Fixes #<issue-number>  -->

**Related issues:** <!-- e.g. Closes #123, Relates to #456 -->

---

## 🚀 Key Changes

<!-- List the most important changes. Be specific and technical. -->

- [ ] <!-- e.g. Added real-time Test Explorer tree update on document change (400 ms debounce) -->
- [ ] <!-- e.g. Fixed debug spinner not clearing after session ends -->
- [ ] <!-- e.g. Refactored execution.ts to use array-based ProcessExecution to prevent shell injection -->

---

## 🔬 Affected Feature Areas

> Check every area that is touched by this PR — even indirectly.

### Core Engine
- [ ] **Formatter** — AST-based indentation, table alignment, on-type table formatting (`|` / `Enter`), tag wrapping (`formatter.ts`)
- [ ] **Linter / Diagnostics** — real-time error detection, `Examples:` column validation, cascading error suppression, hybrid parse (`linter.ts`, `diagnostics.ts`, `antiPatternEngine.ts`, `suppressions.ts`)
- [ ] **Quick Fixes / Code Actions** — insert `:`, fix typos (Levenshtein), convert `Scenario → Outline`, fix table cells, add/remove `Examples:` columns, switch step keyword, create step stub (`codeAction.ts`)
- [ ] **IntelliSense / Completion & Inlay Hints** — step suggestions, `<param>` & `@tag`/`@fixture.*` completion, parameter inlay hints (`completion.ts`, `inlayHints.ts`, `environmentIndex.ts`)
- [ ] **Hover Provider** — Python function signature + docstring, Scenario Outline row preview, tag blast-radius & `environment.py` hooks (`hover.ts`)
- [ ] **Go to Definition & References** — jump between Gherkin steps/`@tags` and Python definitions/hooks, Find All References (`definition.ts`, `references.ts`)
- [ ] **Refactoring & Impact Analysis** — Rename Step (`F2`), Extract Step, Blast Radius CodeLenses (`renameProvider.ts`, `refactoring.ts`, `impactCodeLens.ts`)
- [ ] **Grammar, Highlighter, Outline & Folding** — built-in TextMate grammar, language configuration, semantic highlighter, Outline, AST folding (`syntaxes/gherkin.tmLanguage.json`, `language-configuration.json`, `highlighter.ts`, `outline.ts`, `folding.ts`)
- [ ] **Standalone CLI** — `@carlos-camara/gherkin-pt` commands, SARIF/Markdown/JSON output (`src/cli/`)

### Execution Engine
- [ ] **Test Explorer (Test Controller)** — native VS Code Testing sidebar integration, live tree updates, run/debug/edit modes (`testController.ts`)
- [ ] **Run Feature** — executes full `.feature` file via `behave` Task + ProcessExecution (`execution.ts`)
- [ ] **Run Scenario** — executes a single scenario by line number (`execution.ts`)
- [ ] **Debug Feature / Debug Scenario** — launches VS Code Debug session with `debugpy` adapter (`execution.ts`)
- [ ] **Run with Custom Args** — interactive dialog for volatile/persistent extra Behave args (`execution.ts`)

### Extension Infrastructure
- [ ] **Workspace Event Bus** — centralized pub/sub for configuration and file watcher events (`eventBus.ts`)
- [ ] **Symbol Cache** — async indexing of Python step definitions from workspace globs (`cache.ts`)
- [ ] **Discovery Service** — reactive file watchers for `.feature` and `.py` files (`discovery.ts`)
- [ ] **Configuration Service** — typesafe access to `gherkinPowerTools.*` settings (`configuration.ts`)
- [ ] **Dialect Service** — i18n Gherkin keyword support via `# language:` header (`dialect.ts`)
- [ ] **Command Center** — unified QuickPick menu surfacing all capabilities (`commandCenter.ts`)
- [ ] **Statistics Dashboard** — Webview with workspace metrics from the Cucumber AST (`statistics.ts`)
- [ ] **Onboarding Engine** — first-run workspace analysis and step-glob recommendations (`onboarding.ts`)
- [ ] **Logger** — structured output channel logging (`logger.ts`)

### Documentation & Configuration
- [ ] `README.md` updated
- [ ] `docs/` page(s) updated
- [ ] `CHANGELOG.md` entry added
- [ ] `package.json` contributions updated (commands, settings, keybindings)
- [ ] `gherkin-powertools.schema.json` updated (if new settings added)

---

## 🧪 Testing Matrix

> All boxes **must** be checked before requesting review.

### Automated Tests
- [ ] Extension compiles and typechecks without errors: `npm run compile && npm run typecheck`
- [ ] Static linting & config sync pass: `npm run lint && npm run check:config`
- [ ] All unit tests pass: `npm test`
- [ ] All E2E tests pass: `npm run test:e2e`
- [ ] Coverage not regressed: `npm run coverage`

### Manual Verification (check what applies)

#### Formatter
- [ ] Formatted a complex `.feature` with multi-step tables, tags, and `Scenario Outline` — output is pixel-perfect
- [ ] `Format Selection` (range format) works correctly on partial content
- [ ] Config `tables.alignToKeyword`, `indentation.steps`, `tags.format`, and `tags.sort` applied correctly after dynamic change

#### Linter & Quick Fixes
- [ ] Missing `:` on `Feature` / `Scenario` is detected and quick-fixed
- [ ] Misspelled keyword (`Givn`, `Featur`, `Wehn`) is caught and corrected
- [ ] `Scenario` + `Examples` block triggers "Convert to Scenario Outline" action
- [ ] Table column mismatch is detected and `Add missing cells` / `Remove extra cells` Quick Fix is offered
- [ ] Undefined step triggers ❌ error diagnostic + `Create empty step definition` (and `Change keyword to '...'` if defined under another decorator) Quick Fix
- [ ] Spanish / French / other dialect `.feature` files linted correctly (no false positives)
- [ ] Rapid typing → debounce fires correctly — no stale diagnostics

#### IntelliSense & Navigation
- [ ] `Given` + space shows step completions from Python cache
- [ ] `<` triggers `<param>` completions from Examples table columns
- [ ] Hovering a Gherkin step shows the Python function name + signature
- [ ] Hovering a `@tag` shows the blast-radius count
- [ ] Cmd-click / F12 on a step navigates to the Python `@given(...)` decorator

#### Test Explorer
- [ ] Testing sidebar shows the full Feature → Scenario → Example Row tree for all workspace `.feature` files
- [ ] Tree updates live as you type (within ~400 ms, no save required)
- [ ] ▶ Run button executes the correct item; pass ✅ / fail ❌ badges appear after completion
- [ ] 🐞 Debug button opens a debug session; Variables / Call Stack panels work; spinner clears correctly after session ends
- [ ] ✏️ Edit args dialog saves args to Workspace Settings when "Save to Workspace" is chosen, or applies them to the current session when "Just for this session" is chosen
- [ ] Cancelling a run/debug mid-way clears the spinner correctly

#### Command Center
- [ ] `Gherkin PowerTools: Command Center` (<kbd>⌘⇧P</kbd>) opens the QuickPick menu
- [ ] All sub-commands in the menu are present and functional

#### Statistics & Onboarding
- [ ] `Show Gherkin Health` opens the Webview and renders correct feature/scenario/step counts and charts offline
- [ ] First-run onboarding notification appears for a new Behave workspace (or can be re-triggered via command)

---

## 📸 Screenshots / Demos

<!-- Attach a GIF or screenshot for any UI change. Use the drag-and-drop GitHub UI. -->
<!-- For execution changes, show the terminal output and pass/fail badge. -->

| Feature | Before | After |
|---------|--------|-------|
|         |        |       |

---

## ⚠️ Breaking Changes

<!-- Fill in if this PR changes configuration keys, command IDs, or API contracts. -->

- [ ] None

If breaking:
- Configuration key changed: `oldKey` → `newKey`
- Migration path:

---

## 🔐 Security Considerations

<!-- Execution engine changes are especially sensitive. -->

- [ ] No new shell string interpolation introduced (all Behave args passed as `string[]` array, never concatenated)
- [ ] No new workspace trust bypass
- [ ] No secrets or tokens in code/comments

---

## 📖 Documentation

<!-- Link every doc page touched or added. -->

- [ ] `README.md`
- [ ] `mkdocs.yml`
- [ ] `docs/getting_started.md`
- [ ] `docs/gherkin_editing.md`
- [ ] `docs/diagnostics_and_fixes.md`
- [ ] `docs/python_behave.md`
- [ ] `docs/run_and_debug.md`
- [ ] `docs/gherkin_health.md`
- [ ] `docs/configuration.md`
- [ ] `docs/configuration_profiles.md`
- [ ] `docs/commands.md`
- [ ] `docs/cli.md`
- [ ] `docs/capability_contract.md`
- [ ] `docs/performance.md`
- [ ] `docs/compatibility.md`
- [ ] `docs/troubleshooting.md`
- [ ] `docs/architecture.md`
- [ ] `CHANGELOG.md`

---

## 👥 Reviewer Notes

<!-- Anything the reviewer should pay special attention to?
     e.g. "The debounce logic in testController.ts is delicate — see lines 140-165." -->

---

*🚥 Automated Hygiene Check enabled — lint, build, and test results will appear as PR checks.*
