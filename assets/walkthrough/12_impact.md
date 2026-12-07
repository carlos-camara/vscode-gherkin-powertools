# 💥 Real-Time Impact Analysis

When changing a Python step definition, you need to know exactly how many scenarios will be affected. Gherkin PowerTools provides this information in real-time.

## CodeLens Indicators
Above every Python `@step` decorator, a clickable **CodeLens** displays the usage impact across your workspace:
- `Impact: Unused`: Not referenced by any scenario (safe to inspect or delete).
- `Impact: Low (N Scenarios)` / `Impact: Medium (N Scenarios)`: Used across 1–4 or 5–19 scenarios.
- `Impact: High (N Scenarios)`: High blast radius (20+ scenarios affected).
- `Impact: Ambiguous (N Scenarios)`: Matches multiple overlapping step definitions.

## Impact Report
Click the CodeLens to open an interactive **Impact Report**. This allows you to review exactly which `.feature` files and scenarios depend on the step before making a breaking change.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/impact-analysis.gif" alt="Impact Analysis" width="600" />
</div>
