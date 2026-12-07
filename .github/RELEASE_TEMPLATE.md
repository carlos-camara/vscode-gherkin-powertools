# 🚀 Release vX.Y.Z — [Release Headline]

> <!--
> INSTRUCTIONS (delete this block before publishing):
> 1. Replace "vX.Y.Z" and the headline above with the actual version and tagline.
> 2. Fill in every section below.  Delete any section that truly does not apply.
> 3. The Visual Demo GIF auto-resolves from `main`. Replace the filename if a different GIF is more representative.
> 4. Release notes published by `.github/workflows/release.yml` are extracted from `CHANGELOG.md` via `scripts/verify-release-candidate.js`.
> -->

**Summary:** <!-- 1-2 punchy sentences: the single most important thing this release gives the user. -->

---

## 🤔 Why This Matters

<!-- Frame the release around the user's pain, not the implementation.
     Answer: "What was broken or missing before, and how does this fix it?" -->

---

## 🎥 Visual Demo

<!-- Replace the filename below with the most representative GIF for this release. -->
<img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/debug-demo.gif" alt="Demo" width="600" height="340" />

> 📖 Full documentation: [Gherkin PowerTools Docs](https://carlos-camara.github.io/vscode-gherkin-powertools/)

---

## ✨ New Capabilities

<!-- One bullet per new feature. Lead with the user benefit, then the technical detail.
     Format: **Feature Name**: What it does and why it matters. -->

- **Feature Name**: Description...

---

## 🛠 Improvements

<!-- Enhancements to existing features: performance, UX, reliability, i18n, etc. -->

- **Area**: What improved and how it affects the user...

---

## 🐛 Bug Fixes

<!-- Each fix should mention the symptom the user saw, not just the internal cause. -->

- **Bug**: What the user experienced → what was fixed...

---

## ⚠️ Breaking Changes

<!-- List every change that requires user action after upgrading.
     If none, keep the "None" line and remove the migration table. -->

**None** in this release.

<!--
If breaking changes exist, use this table:

| Area | Before | After | Migration |
|------|--------|-------|-----------|
| Setting key | `gherkinPowerTools.oldKey` | `gherkinPowerTools.newKey` | Rename key in `settings.json` |
| Command ID | `gherkinPowerTools.oldCmd` | `gherkinPowerTools.newCmd` | Update keybindings if customised |
-->

---

## ⬆️ Upgrade Instructions

<!-- What does the user need to do after installing this version?
     Most of the time: nothing. If nothing: say so explicitly. -->

1. Install the update from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools) or via **Extensions → Update**.
2. **Reload Window** (`Developer: Reload Window`) to ensure all new providers activate correctly.
3. <!-- Any additional step, e.g. "Re-run the onboarding command if you want updated step-glob suggestions." -->

---

## 📖 Documentation Updates

<!-- Link every doc page that changed in this release. -->

- [`docs/getting_started.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/getting_started.html) — Getting Started
- [`docs/gherkin_editing.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/gherkin_editing.html) — Gherkin Editing
- [`docs/diagnostics_and_fixes.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/diagnostics_and_fixes.html) — Diagnostics & Quick Fixes
- [`docs/python_behave.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/python_behave.html) — Python Behave Integration
- [`docs/run_and_debug.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/run_and_debug.html) — Run and Debug (Test Explorer)
- [`docs/gherkin_health.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/gherkin_health.html) — Gherkin Health & Analytics
- [`docs/configuration.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/configuration.html) — Configuration Reference
- [`docs/configuration_profiles.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/configuration_profiles.html) — Configuration Profiles
- [`docs/commands.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/commands.html) — Command Reference
- [`docs/cli.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/cli.html) — Standalone CLI
- [`docs/capability_contract.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/capability_contract.html) — Capability Contract
- [`docs/performance.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/performance.html) — Performance & Activation
- [`docs/compatibility.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/compatibility.html) — Framework Compatibility
- [`docs/troubleshooting.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/troubleshooting.html) — Troubleshooting
- [`docs/architecture.md`](https://carlos-camara.github.io/vscode-gherkin-powertools/architecture.html) — Architecture
- [`CHANGELOG.md`](../CHANGELOG.md) — Full change history

---

## 🧪 What Was Tested

<!-- Brief summary of the test coverage for this release.
     Helps users trust the release without reading CI logs. -->

- ✅ All unit and integration tests pass across **Ubuntu, macOS, and Windows** (see CI matrix)
- ✅ E2E tests cover formatter, linter, quick fixes, IntelliSense, hover, Go to Definition, statistics, onboarding, and all run/debug execution commands
- ✅ Manual smoke-tested on a real Behave workspace with multi-dialect `.feature` files

---

## 🔒 Security Notes

<!-- Relevant for any release touching the execution engine. -->

- All Behave invocations use **array-based `vscode.ProcessExecution` or `child_process.spawn({ shell: false })`** — no shell-string concatenation, no injection risk.
- No new permissions requested in `package.json`.

---

## 👥 Contributors

<!-- Thank everyone who contributed to this release. -->

Thanks to everyone who filed issues, left reviews, and contributed code.

---

## 🚧 Known Limitations

<!-- Be transparent about anything that doesn't work perfectly yet. -->

- <!-- e.g. "Test Explorer does not yet support running `.feature` files in workspaces with no `behave.ini`." -->
- None identified at release time.

---

## 💬 Feedback & Reviews

Love this release? [⭐ Star us on GitHub](https://github.com/carlos-camara/vscode-gherkin-powertools) or [leave a review on the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=carloscamara.vscode-gherkin-powertools) — it helps other Gherkin developers discover the extension!

Have feedback or found a bug? [Open an issue →](https://github.com/carlos-camara/vscode-gherkin-powertools/issues/new/choose)
