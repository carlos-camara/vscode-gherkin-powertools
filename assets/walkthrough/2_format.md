# ✨ AST-Based Formatter

Messy Gherkin is hard to read and review. Gherkin PowerTools uses a **full Cucumber AST parse** to reformat your `.feature` files with surgical precision — never corrupting your content.

**How to format:**

- **Live Table Alignment (Enabled by Default):** Type `|` to close any cell or press `Enter` at the end of a table row to auto-align Data Tables and `Examples:` tables as you type
- **Format Document:** `Shift+Alt+F` (Windows/Linux) or `Shift+Option+F` (macOS)
- **Format Selection:** Select a range and run `Format Selection` (`Ctrl+K Ctrl+F` / `Cmd+K Cmd+F`) — only that safe block is reformatted
- **Via Command Palette:** `Gherkin PowerTools: Format Gherkin Document`

**What gets formatted automatically:**

- **Indentation** — Keywords, steps, and table cells aligned to configurable indent levels (`indentation.steps: 4` by default)
- **Data Tables & Examples** — Columns aligned to the widest value in each column (dynamically aligned to the preceding step text by default, plus live on-type alignment on `|` and `Enter`)
- **DocStrings** — Aligned to the preceding step keyword with automatic JSON formatting (`docStrings.formatJson`)
- **Tags** — Wrapped cleanly at 80 characters (or kept on a single line) with optional alphabetical sorting
- **Blank Lines** — Normalized between blocks for readability

**Example — before and after:**

```gherkin
# Before
Feature:  Login
@smoke
Scenario:  Successful login
Given the user enters username "admin"
And password "secret"
|  username  |  password  |
|  admin     |  secret    |
```

```gherkin
# After (with default indentation.steps: 4 and tables.alignToKeyword: true)
Feature: Login

  @smoke
  Scenario: Successful login
      Given the user enters username "admin"
      And password "secret"
          | username | password |
          | admin    | secret   |
```

> **Configuration:** Choose a base formatting profile (`strict`, `team`, `minimal`, `legacy`) or customize indent sizes, tag formatting/sorting, and table alignment in `Settings → Extensions → Gherkin PowerTools`.
