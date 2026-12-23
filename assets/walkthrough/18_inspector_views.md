# Explore Overview, Timeline & Outline Results

Open the **Gherkin Execution Inspector** only when you want detailed execution insights: from the **Gherkin Execution** Activity Bar icon, the **Testing** view title bar, a `.feature` right-click menu, or the Command Palette.

---

## Overview Tab

- **Run Summary & Pass Rate:** Live progress, pass/fail/skipped/not-executed/unknown/cancelled counts, wall-clock duration, and in-session run comparison deltas.
- **Execution Map:** Switch between **List**, **Grid**, and **Features** views with search, status chips, and `@tag` filters.
- **Feature Breakdown & Bottlenecks:** Identify the slowest scenarios and shared step implementations with direct source jumps to `.feature` lines and Python step code.

---

## Timeline Tab & Scenario Outline Results

- **Step Execution Timeline:** Inspect each step's status and measured duration with keyboard navigation and direct navigation to Gherkin and Python source files.
- **Scenario Outline Results Table:** View grouped `Examples:` blocks and individual rows with exact cell values, per-row status, and capability-gated row **Rerun** / **Debug**.
- **Parameter Breakdown:** Filter outline rows by any parameter column to see descriptive outcome counts, sample sizes (`n`), small-sample indicators (`n < 3`), and missing-value counts without causal claims.
