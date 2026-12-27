# Accessibility Statement

Gherkin PowerTools aims to provide an accessible Behavior-Driven Development (BDD) workflow in
Visual Studio Code for keyboard, screen-reader, low-vision, and high-contrast users.

## What We Support

- **Native VS Code Accessibility:** Editor diagnostics, Quick Fixes (`Ctrl+.`), Command Center
  (`Alt+Shift+G`), native Test Explorer views, and Activity Bar TreeViews inherit VS Code's
  built-in keyboard navigation, focus indicators, and screen-reader announcements.
- **Themes, Contrast & Forced Colors:** Both the **Execution Inspector** and the **Project Health
  Dashboard** share theme-native CSS tokens supporting Light, Dark, High-Contrast Dark,
  High-Contrast Light, and OS `forced-colors` modes, targeting WCAG 2.1 Level AA contrast ratios.
  Execution statuses always pair color with distinct text labels and iconography.
- **Keyboard-First Webviews:** Custom webviews provide semantic landmarks, skip links, `Home`/`End`
  and arrow-key tab navigation, keyboard-accessible popovers and run pickers, scrollable data
  tables, and explicit guards against keyboard focus traps.
- **Screen Readers & Reduced Motion:** Interactive controls expose ARIA roles, labels, and
  restrained `aria-live` status updates, and animations respect `prefers-reduced-motion`.
- **Responsive Narrow Layouts:** Webviews adapt cleanly to narrow split panes without clipping
  controls or breaking horizontal table scrolling.
- **Automated Regression Checks:** Contrast tokens, keyboard flows, ARIA structure, and narrow
  layouts are verified continuously in CI (`themeValidationAudit`, `keyboardAccessibilityAudit`,
  and `responsiveSplitLayoutAudit`).

## Supported Environments

Accessibility features are designed for **Visual Studio Code desktop (`1.93.0+`)** on Windows,
macOS, and Linux, as well as remote workspace hosts (WSL, Remote-SSH, Dev Containers, and
GitHub Codespaces).

## Known Limitations

- **Canvas Charts in Health Dashboard:** Visual trend charts rendered with Chart.js are
  supplemented by structured text/table metrics inside the dashboard and can also be inspected in
  plain text, JSON, Markdown, or SARIF via the standalone CLI (`@carlos-camara/gherkin-pt`).
- **Large Dataset Pagination:** Scenario Outline result tables and failure lists paginate large
  datasets (50 rows per page) to keep keyboard navigation and assistive technology responsive.
- **Assistive Technology Matrix:** Automated CI verifies ARIA structure, focus behavior, contrast
  ratios, and keyboard flows in a DOM harness; manual validation with NVDA, JAWS, VoiceOver, or
  Orca relies on community feedback and targeted checks.

## Reporting Accessibility Barriers

If you encounter an accessibility barrier—such as missing keyboard access, unclear screen-reader
announcements, or insufficient contrast in a specific theme—please
[open an issue](https://github.com/carlos-camara/vscode-gherkin-powertools/issues/new/choose)
and include:

1. The affected view, webview tab, or command.
2. Your operating system, VS Code version, and active theme (or High-Contrast / forced-colors mode).
3. Any assistive technology in use (for example, NVDA, JAWS, VoiceOver, Orca, or zoom level).
4. Steps to reproduce and what behavior you expected.
