# Release Rollback and Recovery Procedure

This runbook defines the operational procedure for halting a faulty release candidate, triaging a post-release regression, rolling affected users back to the previous stable version, recovering when an archived artifact is unavailable, and shipping a forward corrective patch release for **Gherkin PowerTools** (`carloscamara.vscode-gherkin-powertools`).

## Publishing Architecture and Immutability Constraints

| Distribution Channel | How It Is Published | Rollback Capability | Immutability Rule |
| :--- | :--- | :--- | :--- |
| **GitHub Releases** | `.github/workflows/release.yml` (`workflow_dispatch`, `dry_run: true` default; live publish on `main` only) | Edit release notes with an advisory; archived `.vsix` releases stay downloadable | Never force-move or overwrite a published tag (`vX.Y.Z`); provenance scripts reject tag/SHA mismatches |
| **VS Code Marketplace** | Manual upload by the publisher (`carloscamara`) after verifying the GitHub Release `.vsix` | Users can pin or downgrade via **Install Specific Version** or local `.vsix`; Marketplace does not auto-downgrade installed users | Version numbers cannot be reused or silently replaced; permanent remediation requires a forward patch release (`v1.8.10`) |
| **Open VSX Registry** | Published to namespace `carloscamara` (`carloscamara.vscode-gherkin-powertools`) for Cursor, Windsurf, VSCodium, and Antigravity | Users can install a previous archived version or local `.vsix` | Published versions cannot be overwritten; ship a forward patch version |
| **Standalone CLI (`@carlos-camara/gherkin-pt`)** | Built via `npm run build:cli` (`dist-cli/`) and published manually when updated | Users can pin `@carlos-camara/gherkin-pt@<previous>` or deprecate the faulty version (`npm deprecate`) | Published npm versions are immutable; ship a forward patch version |

## Recovery Decision Flow

```mermaid
flowchart TD
    A["Issue Detected"] --> B{"Already Published to<br/>GitHub Release or Marketplace?"}
    B -->|No: Bad Candidate| C["Stop-Publish:<br/>Cancel release.yml run,<br/>halt manual Marketplace upload"]
    C --> D["Fix on release/feature branch,<br/>rebuild RC, re-run smoke tests"]
    B -->|Yes: Post-Release Regression| E["Triage Severity & Scope<br/>(Blocker / P1 / P2)"]
    E --> F{"Blocker or Severe Regression?"}
    F -->|Yes| G["Post Advisory on GitHub Release<br/>& Guide Rollback to v1.8.8"]
    G --> H{"Archived v1.8.8 VSIX<br/>Available & Hash Valid?"}
    H -->|Yes| I["Verify SHA-256 & Install<br/>gherkin-powertools-1.8.8.vsix"]
    H -->|No| J["Fallback: Rebuild Cleanly<br/>from Immutable Git Tag v1.8.8"]
    I --> K["Ship Forward Corrective Patch<br/>(v1.8.10) Through Full Release Gate"]
    J --> K
    F -->|No: Minor Defect| K
```

## Roles and Owners

| Role | Primary Owner | Responsibilities |
| :--- | :--- | :--- |
| **Release Maintainer / Publisher** | Repository Maintainer (`carloscamara`) | Triggers or cancels `.github/workflows/release.yml`, halts manual VS Code Marketplace / npm publishing, publishes GitHub Release advisories, approves forward hotfix releases |
| **Triage Owner** | On-call / Release Maintainer (`carloscamara`) | Reproduces reported failures, classifies severity, isolates affected hosts (Desktop, Remote, Restricted Mode, CLI), and documents reproduction fixtures |
| **CI / Build Operator** | Release Maintainer (`carloscamara`) | Verifies `provenance.json`, `checksums.txt`, and `smoke-test-report.json`, runs non-publishing recovery checks (`npm run check:recovery`), and builds verified rollback or hotfix candidates |
| **Communications Owner** | Release Maintainer (`carloscamara`) | Updates the affected GitHub Release notes, posts issue updates with exact rollback instructions, and announces the corrective release |

## Verified Previous Stable Baseline (`v1.8.8`)

Verified against GitHub Releases and repository tags before `v1.8.9`:

- **Release Tag:** `v1.8.8` (published `2026-12-07T23:36:21Z`)
- **Immutable Git Commit:** `1bc117a0b0e7cbbdf9e30c21d7b7717203b2467a` (`git rev-list -n 1 v1.8.8`)
- **Archived VSIX Asset:** `gherkin-powertools-1.8.8.vsix` (`1,244,655` bytes)
- **Download URL:** `https://github.com/carlos-camara/vscode-gherkin-powertools/releases/download/v1.8.8/gherkin-powertools-1.8.8.vsix`
- **Recorded SHA-256 Digest:** `5ea14b656ffebea27f774062954528f8ba312116a56d0c7e5f6957eed627a791`

## 1. Stop-Publish Procedure (Bad Candidate Before Release)

Use this procedure if any quality check, smoke test, VSIX integrity audit, or manual verification fails before public release.

1. **Inspect active release workflow runs:**

```bash
gh run list --workflow release.yml --limit 5
```

2. **Cancel any in-flight `release.yml` execution immediately:**

```bash
gh run cancel <run-id>
```

3. **Confirm no live publish occurred and verify the mandatory release gate blocks the bad candidate (read-only):**

```bash
gh release view v1.8.9 || echo "v1.8.9 not published yet"
node scripts/release-quality-gate.js --mode gate --workflow .github/workflows/release.yml --artifact-dir <artifact-dir> --expected-commit <sha> --require-smoke-report --job build-and-validate=failure
```

4. **Halt manual distribution channels:** Do not upload the `.vsix` to the VS Code Marketplace Publisher Portal, do not run `vsce publish`, and do not run `npm publish` from `dist-cli/`.
5. **Fix and rebuild cleanly:** Commit the fix on a dedicated branch, merge to the release branch, rebuild a fresh candidate from the new commit SHA (`scripts/smoke-test-release-candidate.js --mode build`), and re-run smoke tests (`--mode smoke --write-report`) before re-evaluating the release gate.

## 2. Post-Release Regression Triage

When a regression is reported after `v1.8.9` is published:

1. **Collect sanitized diagnostics:** Ask affected users to run `Gherkin PowerTools: Diagnose Workspace` (paths and secrets are automatically redacted) and attach VS Code version, OS, host type (Desktop, WSL, Remote-SSH, Dev Container, Restricted Mode), and Behave/Python versions.
2. **Classify severity within 24 hours (immediate for blockers):**
   - **Blocker (Immediate Rollback + Hotfix):** Extension fails to activate, data corruption in `.feature` or Python files, security boundary bypass (Workspace Trust, CSP, shell execution), or broken core formatting/Test Explorer execution for standard projects.
   - **High (Targeted Mitigation + Patch):** Regression limited to a specific capability (for example Execution Inspector rendering, Scenario Outline row execution, Health Dashboard, or standalone CLI SARIF output) with a documented workaround.
   - **Normal (Next Patch):** Cosmetic or edge-case issue with no workflow loss.
3. **Publish an advisory notice on the affected GitHub Release (without deleting the tag):**

```bash
gh release edit v1.8.9 --notes-file advisory_notes.md
```

4. **If standalone CLI (`@carlos-camara/gherkin-pt`) is affected on npm:** Deprecate the faulty npm version with a clear upgrade/rollback message:

```bash
npm deprecate @carlos-camara/gherkin-pt@1.8.9 "Regression detected; install 1.8.8 or upgrade to 1.8.10"
```

## 3. Previous-Version Rollback and Installation (`v1.8.8`)

Because VS Code Marketplace does not push automatic downgrades, guide affected users through verified installation of `v1.8.8`. All supported `v1.8.8` settings and commands remain backward compatible, so rolling back does not delete user settings.

### Option A: VS Code UI (Marketplace)

1. Open the **Extensions** view (`Ctrl+Shift+X` / `Cmd+Shift+X`).
2. Locate **Gherkin PowerTools** (`carloscamara.vscode-gherkin-powertools`).
3. Click the gear icon (or **Uninstall** dropdown) and select **Install Specific Version...**.
4. Choose **`1.8.8`**, reload VS Code, and optionally disable **Auto Update** until the corrective patch (`1.8.10`) is released.

### Option B: VS Code CLI (Marketplace)

```bash
code --install-extension carloscamara.vscode-gherkin-powertools@1.8.8 --force
code --list-extensions --show-versions | grep -i gherkin-powertools
```

### Option C: Verified Archived VSIX from GitHub Releases (Offline / Air-Gapped)

1. **Download the archived `v1.8.8` VSIX:**

```bash
gh release download v1.8.8 -p "gherkin-powertools-1.8.8.vsix" --dir /tmp/gpt-rollback
```

2. **Verify the exact SHA-256 digest and manifest version before installing (read-only):**

```bash
node scripts/verify-release-recovery.js \
  --mode verify-rollback \
  --vsix /tmp/gpt-rollback/gherkin-powertools-1.8.8.vsix \
  --expected-version 1.8.8 \
  --broken-version 1.8.9 \
  --expected-sha256 5ea14b656ffebea27f774062954528f8ba312116a56d0c7e5f6957eed627a791
```

3. **Install the verified VSIX (optionally test in an isolated profile first):**

```bash
code --install-extension /tmp/gpt-rollback/gherkin-powertools-1.8.8.vsix --force
code --list-extensions --show-versions
```

## 4. Handling an Unavailable or Corrupted Previous Artifact

If the archived `gherkin-powertools-1.8.8.vsix` is missing from GitHub Releases, unreachable due to network outage, or fails SHA-256 verification:

1. **Never install an unverified or checksum-mismatched VSIX.** `scripts/verify-release-recovery.js` exits non-zero (`UNAVAILABLE_ROLLBACK_ARTIFACT`, `CORRUPT_ROLLBACK_ARTIFACT`, or `ROLLBACK_HASH_MISMATCH`) without modifying the user's VS Code profile.
2. **Verify the immutable local/remote Git tag for `v1.8.8`:**

```bash
node scripts/verify-release-recovery.js --mode verify-tag-fallback --tag v1.8.8
```

3. **Rebuild the previous stable VSIX cleanly in an isolated detached worktree without disturbing the current working tree:**

```bash
git worktree add --detach /tmp/gpt-v1.8.8-rebuild v1.8.8
cd /tmp/gpt-v1.8.8-rebuild
npm ci
npx vsce package --out /tmp/gpt-rollback/gherkin-powertools-1.8.8.vsix
cd -
git worktree remove /tmp/gpt-v1.8.8-rebuild
```

4. **Validate the rebuilt VSIX manifest before distributing or installing:**

```bash
node scripts/verify-release-recovery.js \
  --mode verify-rollback \
  --vsix /tmp/gpt-rollback/gherkin-powertools-1.8.8.vsix \
  --expected-version 1.8.8 \
  --broken-version 1.8.9
```

## 5. Forward Corrective Patch Release (`v1.8.10`)

Never delete, re-tag, or overwrite `v1.8.9`. Always publish a strictly forward patch version:

1. **Verify the corrective patch version does not collide with any existing Git tag:**

```bash
node scripts/verify-release-recovery.js --mode plan-corrective --broken-version 1.8.9 --proposed-version 1.8.10
```

2. **Create a focused fix branch from `main`:**

```bash
git checkout main
git pull origin main
git checkout -b fix/release-1.8.10-hotfix
```

3. **Implement the minimal fix and add a regression test reproducing the post-release defect.**
4. **Bump versions strictly forward:**
   - Update `version` to `"1.8.10"` in `package.json` (and sync `package-lock.json`).
   - Add a `## [1.8.10] - YYYY-MM-DD` section to `CHANGELOG.md` explaining the fix and upgrade guidance.
   - Verify `SECURITY.md` tracks the active release line (`npm run check:security`).
5. **Run all local quality, release-notes, and RC smoke checks:**

```bash
npm run typecheck
npm run lint
npm run check:config
npm run check:security
npm run check:release-notes
npm run check:release-gate
npm run check:recovery
npm run test
```

6. **Merge via PR into `main`, then execute `.github/workflows/release.yml` with `dry_run: true` first.**
7. **Once the dry run and `release-quality-gate` (`--require-smoke-report`) pass, run `.github/workflows/release.yml` on `main` with `dry_run: false` to create tag `v1.8.10` and the GitHub Release.**
8. **Download the verified `gherkin-powertools-1.8.10.vsix` + `checksums.txt`, verify its SHA-256, and upload it to the VS Code Marketplace.**
9. **Update the `v1.8.9` GitHub Release advisory and open regression issues pointing users to `v1.8.10`.**

## 6. Non-Publishing Recovery Verification

Verify runbook completeness, tag fallback availability, and corrective version planning locally at any time without publishing:

```bash
npm run check:recovery
```

Automated tests covering bad candidates, post-release regressions, isolated profile rollback drills, unavailable old artifacts, and forward corrective release planning live in `src/test/suite/releaseRollbackRecovery.test.ts`.
