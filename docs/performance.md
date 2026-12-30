# Performance and Activation

Gherkin PowerTools is designed to remain lightweight and unobtrusive, even in very large enterprise codebases with thousands of `.feature` and `.py` files.

## Activation Lifecycle

The extension uses **lazy activation** (`onLanguage:feature`). It will not start, load dependencies, or consume memory until you open a Gherkin document.

## Workspaces without Python BDD

If you open a Gherkin document in a project that does not use Python Behave or `pytest-bdd`, Gherkin PowerTools gracefully functions as a pure formatter, TextMate/semantic highlighter, and structural linter. When no Python step files or `pytest-bdd` modules are detected, the symbol index stays empty with minimal background overhead and zero Python AST parsing.

## Large-Workspace Behavior

When Behave or `pytest-bdd` is detected, the extension builds a robust index to provide navigation and IntelliSense.

- **Deferred Indexing**: Heavy workspace scanning is deferred asynchronously (default `2000ms` delay via `DeferredBootstrap`) on the Extension Host event loop so activation stays instant and editor features (like formatting and syntax highlighting) are immediately available.
- **Fault-Isolated Capabilities**: Core systems (like Symbol Cache and Workspace Graph) boot up as isolated capabilities. If an optional cache takes too long or fails to read from the disk due to locking, it automatically retries with exponential backoff without halting the essential file-watching systems, ensuring immediate responsiveness.
- **Debounced Watchers**: File system changes are debounced. Rapid modifications during saving or git branch switches will not flood the system with redundant re-indexing events.
- **Batched Linter Invalidation**: The Linter engine aggregates file events (`documentOpened`, `documentChanged`, `stepDefinitionsUpdated`) into a shared, debounced invalidation queue.
  This buffers event spikes and executes validation in concurrent batches governed by a strict concurrency limit (maximum 5 concurrent parses).
  During massive branch switches where hundreds of documents might update simultaneously, this architecture entirely prevents CPU starvation and Extension Host freezing, while still ensuring diagnostics eventually stabilize.
- **Dormant Linter Execution**: When `gherkinPowerTools.linter.enabled` is set to `false`, the Linter skips AST parsing and diagnostic emission on flush, keeping CPU usage negligible on file modifications.
- **Weighted LRU AST Caching (Soft Memory Budget)**: Gherkin document parsing is centralized via the `AstRepository`. When multiple language features request the abstract syntax tree simultaneously, they share the exact same parsed object.
  To safely handle massive workspaces (e.g. 1000+ files), the AST cache dynamically tracks estimated memory size and enforces a **~50MB soft limit**, selectively evicting only the oldest documents to keep hit ratios maximized without exhausting Extension Host memory limits.
- **Robust Autocomplete Syntax Fallback**: While active typing in a `.feature` file might temporarily break the Abstract Syntax Tree (e.g., before finishing a step or a table), the autocomplete engine features an instantaneous, constrained text-scanning fallback to guarantee perfectly fluid keystroke responses and parameter suggestions without stuttering.
- **O(1) Autocomplete Hot-Path**: Replacing legacy O(N) line-by-line regex scanning, the interactive IntelliSense
  hot-path now uses a strict `CompletionContextCache`. The engine fetches semantic tags and local step texts directly
  from the memoized AST, binding the context snapshot to the document version. Subsequent completions fetch this
  context in `~0.0004ms`, rendering the autocomplete engine completely independent of file size.
- **Reference Resolution (<kbd>Shift+F12</kbd>)**: Because every `StepNode` maintains a direct structural link to its `StepDefNode`, resolving usages globally does not require a workspace-wide grep or regex search. It operates in `O(1)` time, returning results instantly regardless of project scale.
- **Transactional Mass Updates**: During massive file changes (e.g., switching git branches where thousands of files change simultaneously), the `WorkspaceGraph` employs an immutable `WorkspaceGraphGeneration` model. It coalesces all file events, safely aborts stale index requests, and commits updates atomically.
  This guarantees O(1) structural indexing across the entire workspace without locking the extension host or causing event-loop delays.
- **Authoritative Feature Discovery**: The `FeatureDiscoveryService` acts as a single, debounced source of truth for all `*.feature` files, avoiding redundant file system scans by the Test Explorer, diagnostics engine, and caching layers.
- **Optimized Behave File Discovery**: The `BehaveFileDiscoveryService` and `FeatureDiscoveryService` avoid blindly
  destroying and recreating file system watchers. They cache active configuration globs and only reconstruct watchers
  when resolved patterns genuinely change. In multi-root workspaces, they selectively rebuild only the affected
  workspace folders. Furthermore, they aggressively deduplicate overlapping concurrent file-system events into a
  single pending state per URI, neutralizing "thundering herd" bursts (like `git reset --hard`) before they reach
  downstream components.
- **Targeted Cache Invalidation**: When profile-based configurations change (e.g., via `.gherkin-powertoolsrc.json`),
  the Workspace Event Bus emits fine-grained `stepDiscoveryConfigChanged` and `featureDiscoveryConfigChanged` events.
  The `SymbolCache` and `FeatureCache` intercept these events to flush and rebuild *only* the specific workspace
  folder's cache that was affected, avoiding costly, full-workspace rebuilds.
- **Impact Analysis CodeLenses**: The real-time Blast Radius CodeLenses rely on the `WorkspaceGraph` to resolve usages instantaneously, ensuring that no file-system scanning is performed when you open a Python step definition file.
- **Proactive BDD Anti-pattern Analysis**: When generating the Gherkin Health Dashboard, the Anti-pattern Engine actively fetches and parses all `.feature` and `.py` files to ensure 100% accurate coverage. This one-off deep scan guarantees accuracy but is isolated to the execution of that specific command, preserving editor responsiveness during normal typing.

### Execution Engine Overhead (CodeLens & UI Sync)
- **Blast Radius CodeLens Updates:** `< 1ms`
- **Reference Provider Lookups (Find All References):** `< 5ms`
- **Gherkin Health Dashboard Sync:** `< 15ms`
- **Test Explorer Discovery & Refresh:** `< 10ms` (Independent of total workspace nodes due to virtualized DOM updates)

## Extension Host Latency Budget

To maintain a smooth 60fps typing experience, the extension strictly governs its main-thread execution time:
- The native `@cucumber/gherkin` parser executes synchronously, blocking the Extension Host event loop during the parse.
- Benchmarks show that 99% of real-world `.feature` files (under 1,000 scenarios) parse in `<20ms`, fitting perfectly within acceptable Extension Host latency budgets without the severe IPC overhead of `worker_threads`.
- Massive, pathologically large files (>10,000 scenarios or >1MB) may block the thread for `~75ms`, causing a momentary stutter upon opening or pasting, but remain well below the 500ms critical threshold.
- Aggressive *debouncing* ensures this synchronous parse only fires when the user pauses typing, completely eliminating typing latency.

## Parser Diagnostics & Developer Metrics

To monitor the performance of the `AstRepository`, you can enable parser metrics by setting `"gherkinPowerTools.diagnostics.metricsEnabled": true` in your configuration. This activates the **Gherkin PowerTools: Show Developer Metrics** command, which provides:
- **Parse Durations:** Track how long it takes to generate ASTs.
- **Cache Hit Ratios:** See how often the extension successfully reuses AST objects instead of reparsing documents.
- **Cache Evictions & Memory:** Monitor how many AST objects are evicted under the 50MB budget and the estimated current memory footprint of the repository cache.
- **Document Complexity:** Monitor the total number of features, scenarios, and steps parsed.
- **Parser Failures:** Track documents that failed to parse due to malformed Gherkin.

<div align="center">
  <img src="https://raw.githubusercontent.com/carlos-camara/vscode-gherkin-powertools/main/assets/metrics-snapshot.gif" alt="Output Channel showing Developer Metrics" width="680" />
</div>

These metrics are collected independently of any provider (formatter, linter) and impose zero performance penalty when the setting is left disabled (the default).
The `MetricsLogger` efficiently subscribes to VS Code configuration changes to cache its enabled state.
This ensures logging operations remain strictly allocation-light and avoid synchronous IPC overhead during hot paths.

To ensure long-term stability across rapid configuration changes and Extension Host test runs, all telemetry and diagnostic loggers formally track their own lifecycles via the extension context.
This guarantees zero-overhead cleanup and strict state isolation when deactivated or reset.

## Large Execution Dataset Benchmarks (`npm run bench:execution`)

To validate Execution Inspector scalability across large enterprise test runs (`100`, `1,000`, and `5,000` executable cases) and adversarial workloads (large Scenario Outlines, sustained long logs, 50% failure bursts, and rapid multi-step bursts), run the deterministic benchmark suite:

```bash
npm run bench:execution
# Machine-readable JSON output:
node scripts/benchmark-execution-datasets.js --json
```

### Baseline Environment & Raw Measurements
- **Recorded:** `2026-12-13T17:08:26Z`
- **Runtime:** Node `v26.14.0` (V8 `14.6.202.34-node.58`)
- **Machine:** 12th Gen Intel(R) Core(TM) i7-12700H (20 logical cores, 31.7 GB RAM) on `win32 10.0.26300 (x64)`

| Workload | Events | Store Ingest (ms) | Throughput (ev/s) | Analytics (ms) | Snapshot Build (ms) | Snapshot JSON (KB) | HTML Render (ms) | Truncated |
|---|---:|---:|---:|---:|---:|---:|---:|:---:|
| 100 cases (standard + comparison) | 1,002 | 1.00 | 1,002,000 | 2.95 | 3.93 | 450.6 | 1.14 | No |
| 1,000 cases (standard + comparison) | 10,002 | 5.41 | 1,849,175 | 24.56 | 28.56 | 3,363.5 | 9.04 | No |
| 5,000 cases (enterprise scale) | 50,002 | 20.86 | 2,397,074 | 67.10 | 93.59 | 15,734.8 | 35.61 | No |
| Large Outline (1,000 outline rows) | 10,002 | 2.83 | 3,529,661 | 16.29 | 20.64 | 4,127.1 | 9.12 | No |
| Long Logs (500 cases × 2KB logs) | 4,502 | 2.54 | 1,773,977 | 6.98 | 9.42 | 2,751.6 | 3.87 | Yes |
| High Failures (1,000 cases, 50% fail) | 10,002 | 4.19 | 2,388,651 | 17.05 | 24.52 | 3,814.2 | 6.75 | No |
| Burst Events (2,000 cases × 5 steps) | 30,002 | 12.83 | 2,338,936 | 35.83 | 47.31 | 8,885.5 | 24.93 | No |

### Optimization Impact & Justified Thresholds
Benchmarking the 1,000-row outline and 5,000-case workloads uncovered two quadratic bottlenecks in Scenario Outline projection:
1. `buildAllScenarioOutlineResults` previously scanned all leaf scenarios once per outline group (`O(N × G)`). Replacing it with single-pass `buildDeduplicatedScenarioOutlineResults` (`O(N)`) cut 1,000-row outline analytics from `99.16 ms` to `16.29 ms` (**6.1× faster**).
2. `InspectorRunDetail` previously serialized the entire outline table under every row's `scenarioId` key (`O(R²)` in JSON). Storing deduplicated `outlineResultsByKey` plus compact `outlineKeyByScenarioId` pointers reduced 1,000-row outline snapshot JSON from `17.89 MB` to `4.13 MB` (**-76.9%**) and 5,000-case snapshot JSON from `38.86 MB` to `15.73 MB` (**-59.5%**).

Thresholds enforced by `scripts/benchmark-execution-datasets.js` keep Extension Host snapshots responsive while tolerating slower CI runners:
- **100 cases:** ingest `<= 250 ms`, analytics `<= 50 ms`, snapshot `<= 100 ms`, HTML `<= 100 ms` (interactive single-feature feedback).
- **1,000 cases:** ingest `<= 1,000 ms`, analytics `<= 250 ms`, snapshot `<= 400 ms`, HTML `<= 400 ms` (below VS Code's 500 ms responsiveness warning).
- **5,000 cases:** ingest `<= 4,000 ms`, analytics `<= 1,200 ms`, snapshot `<= 2,000 ms`, HTML `<= 2,000 ms` (linear scaling guard against accidental `O(N²)` regressions).

## Webview Snapshot & Rendering Update Optimization

`ExecutionInspectorController` (`src/executionInspector/webview/controller.ts`) and the modular client script (`src/executionInspector/webview/renderers/outputAndEvents.ts`) minimize IPC serialization and DOM churn during live test runs:

- **Burst Coalescing & Immediate Terminal Flushes:** Rapid `ExecutionResultStore` updates within `throttleMs` coalesce into a single trailing flush, while terminal run transitions (`run_finished`, `run_cancelled`, `run_errored`) bypass throttling and flush the authoritative final snapshot immediately.
- **Hidden-Panel Gating & Resync on Reveal/Reopen:** When `panel.visible === false`, the controller marks state dirty and skips snapshot construction and `postMessage` completely. When `onDidChangeViewState` restores visibility or the panel is reopened (`ready`), it immediately resyncs a full consistent snapshot.
- **Versioned Incremental Host Patches (`protocolVersion: 1`):**
  - `selection_patch` updates tab, scenario, step, output drawer toggle, or sidebar visibility within the same run without rebuilding analytics or re-serializing all scenarios (>10× smaller payloads on medium/large runs).
  - `output_patch` coalesces safe streaming `output_appended` chunks into a single append delta when buffers are not truncated or memory-trimmed.
  - Monotonic `version` numbers prevent stale out-of-order patches from overwriting newer client state.
- **Dropped-Update Recovery:** If `panel.webview.postMessage(...)` resolves to `false`, rejects, or throws synchronously, the controller marks the panel desynced and automatically escalates the recovery retry (and next visibility/event sync) to an authoritative full `snapshot`.
- **Three-Slot Client DOM Deduplication & Focus Preservation:** The webview renders into `#ei-toolbar-slot`, `#ei-main-slot`/`#ei-main-content`, and `#ei-output-slot`, skipping `innerHTML` writes when unchanged.
- **Direct Output Appends & Interaction Stability:** Unfiltered `output_patch` updates append directly to `.output-pre.textContent`, while full updates preserve scroll offsets, active input focus, and `[selectionStart, selectionEnd]` text ranges.

## Large Examples & Scenario Table Optimization

To keep the Execution Inspector responsive on 5,000-row `Scenario Outline` tables and large suites without adding a frontend framework:

- **Bounded DOM via Paging & Windowing:**
  - `Scenario Outline Results` paginates rows (`25` / `50` / `100` / `200`, default `50` rows/page) while keeping multi-block `Examples:` headers and accurate per-block counts.
  - The Timeline scenario `<select>` renders a centered window of at most `200` options around the selected scenario instead of 5,000 `<option>` nodes.
  - The `Failures` sidebar list paginates failed scenarios (`25` / `50` / `100`, default `50`/page), and `Overview` Execution Map `Features` mode caps per-feature inline cells at `200` with a one-click jump to paginated `Grid` view.
  - The `Outline Examples` sibling strip caps expanded chips at `100` and points larger tables to the paginated `Scenario Outline Results` grid.
- **Stable Keys, Accessible Keyboard Navigation & Filter Preservation:**
  - Every table row carries a deterministic `data-row-key` (`outlineKey::b<block>::r<row>::<scenarioId>`), ARIA grid metadata (`role="grid"`, `aria-rowcount`, `aria-rowindex`, `aria-selected`), and roving `tabindex`.
  - Keyboard navigation supports `ArrowDown`, `ArrowUp`, `PageDown`, `PageUp`, `Home`, `End`, and `Enter`/`Space` across page boundaries while restoring focus by stable `data-row-key`.
  - Table, Failures, and Execution Map filters never silently overwrite `snapshot.selection.scenarioId`; when a filter hides the selected row, an explicit banner preserves selection with a one-click reset (plus **Go to Selected** when on another page).
- **Long-Cell Bounds & Responsive `resize` Handling:** Cell text and tooltips are bounded before HTML serialization (`160` / `96` / `56` chars by viewport tier `wide` / `medium` / `compact`, tooltips capped at `400` chars with length disclosure), updated on debounced `window.resize` events without losing selection.

## Large Workspace Indexing Benchmarks (`npm run bench:workspace`)

`scripts/benchmark-workspace-indexing.js` generates reproducible on-disk `.feature` and Python Behave step-definition workspaces (`100` to `10,000` test cases, plus excluded-folder noise and rapid-change bursts).
It exercises the compiled production `BehaveFileDiscoveryService`, `FeatureDiscoveryService`, `AstRepository`, `SymbolCache`, `FeatureCache`, and `WorkspaceGraph` modules while recording `monitorEventLoopDelay` responsiveness and heap delta.

### Measured Results (`release/1.8.9` vs Stable Release `v1.8.8` / `main`)

Recorded on `2026-12-13` using Node `v26.14.0` (V8 `14.6.202.34-node.58`) on an Intel Core i7-12700H (20 logical cores, 31.7 GB RAM, `win32 10.0.26300 x64`):

| Workload | Cases | Features / Steps | `v1.8.8` Cold (ms) | `1.8.9` Cold (ms) | `1.8.9` Warm (ms) | `1.8.9` Incr. (ms) | Graph Nodes | Heap Delta (MB) | Max Loop Lag (ms) |
|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|
| 100 cases | 100 | 5 / 5 | 2,012.95 | 60.24 | 1.37 | 308.65 | 286 | 5.07 | 34.67 |
| 1,000 cases | 1,000 | 25 / 17 | 8,174.16 | 62.06 | 5.20 | 305.80 | 3,343 | 8.26 | 13.35 |
| 5,000 cases | 5,000 | 100 / 36 | N/A | 568.13 | 21.93 | 312.23 | 17,412 | 40.93 | 21.02 |
| 10,000 cases | 10,000 | 200 / 50 | N/A | 2,012.43 | 41.13 | 304.62 | 34,776 | 69.69 | 37.26 |
| Excluded folders (800 noise) | 200 | 10 / 5 | 3,510.29 (40 leaked) | 39.44 (0 leaked) | 1.94 | 313.35 | 521 | -0.27 | 9.87 |
| Rapid changes (25 edits) | 200 | 10 / 5 | 3,458.46 (stale AST) | 13.05 | 1.59 | 314.29 | 521 | -19.40 | 0.00 |

### Bottlenecks Fixed & Regression Budgets
Benchmarking `v1.8.8` (`main`) uncovered three major indexing bottlenecks fixed in `release/1.8.9`:
1. `SymbolCache.ensureInitialized()` and `FeatureCache.ensureInitialized()` previously awaited the 300 ms interactive typing debounce sequentially per file (`O(F × 300 ms)`) and rebuilt global step indexes on every file (`O(F²)`).
   Batching cold-start reads (`CONCURRENCY = 12`) with a single `rebuildIndexes()` pass cut 100-case cold indexing **33.4×** (`2,012.95 ms → 60.24 ms`) and 1,000-case cold indexing **131.7×** (`8,174.16 ms → 62.06 ms`).
2. `WorkspaceGraph.initialize()` previously committed one `GraphTransaction` per file (cloning `Map<string, GraphNode>` `O(F × V)` times). Building the initial generation in one batched transaction with periodic `setImmediate` yields keeps `10,000` cases (`34,776` nodes) at `2,012 ms` cold start and `37.26 ms` max event-loop lag.
3. `BehaveFileDiscoveryService.getIgnoreGlobs()` omitted `**/.git/**` from its default ignore list (leaking `.git/hooks/steps/*.py` files); adding `**/.git/**` brings excluded-folder leakage to `0`.

Enforced regression budgets in `scripts/benchmark-workspace-indexing.js` (note: incremental times include the 300 ms interactive typing debounce):
- **100 cases:** discovery `<= 250 ms`, cold `<= 2,000 ms`, warm `<= 200 ms`, incremental `<= 500 ms`
- **1,000 cases:** discovery `<= 500 ms`, cold `<= 6,000 ms`, warm `<= 600 ms`, incremental `<= 600 ms`
- **5,000 cases:** discovery `<= 1,500 ms`, cold `<= 20,000 ms`, warm `<= 2,500 ms`, incremental `<= 1,000 ms`
- **10,000 cases:** discovery `<= 3,000 ms`, cold `<= 40,000 ms`, warm `<= 5,000 ms`, incremental `<= 1,500 ms`
- **Excluded folders:** `0` leaked excluded files, discovery `<= 1,500 ms`, cold `<= 3,000 ms`

### Mixed Behave + `pytest-bdd` Workspace Indexing Benchmark (`npm run bench:mixed`)

To guard mixed multi-root and `pytest-bdd` workspaces against quadratic invalidation or cross-root cache thrashing, `scripts/benchmark-mixed-workspace.js` (`npm run bench:mixed`, covered by `src/test/suite/mixedWorkspaceBenchmark.bench.test.ts`) measures cold/warm indexing and completion latency distributions (`min`/`p50`/`p95`/`max`).
It also exercises rapid step-edit bursts, nested `conftest.py` invalidation, and real committed fixtures:
- `PytestBddEditorIntelligenceService` caches parsed feature ASTs (`featureAstCache`) and per-index module visibility scopes (`scopeCacheByIndex`), avoids redundant disk reads during active step-line typing, and prevents Behave file changes from evicting unrelated `pytest-bdd` project caches.
- `WorkspaceGraph.runAtomicFullBuild()` reuses freshly indexed step resolutions and indexed `unsupportedDefinitions` from `SymbolCache`, avoiding `O(S × D)` rescans across mixed workspaces.

## Regular Expression Hardening & ReDoS Protection

User-authored Behave `re` step decorators, `parse`/`cfparse` templates, and custom `ignoreGlobs` patterns are validated and executed through a three-layer defense (`src/utils/safeRegex.ts`) so pathological backtracking cannot stall the VS Code Extension Host:

1. **Compile-Time Static AST Validation (`analyzeRegexSafety` / `compileSafeRegex`)**:
   - A recursive-descent regular expression parser inspects pattern structure before execution and rejects patterns with nested unbounded quantifiers without a disjoint mandatory delimiter (e.g. `(a+)+`, `([a-z]+)*`, `(\w+\s*)+`, `(\w+,\w+)+`), nullable quantified groups (`(a*)+`, `(a?)+`), or overlapping alternations under unbounded repetition (`(a|aa)+`, `(\w|[a-z])+`).
   - It also rejects quantified backreferences (`(a+)\1+`), adjacent overlapping unbounded quantifiers (`\w+\w+`, `a+a+`), excessive broad wildcards (`> 3` in user `re` or glob patterns), excessive nesting depth (`> 20`), excessive repetition bounds (`> 1000`), or length `> 2048`.
   - Valid complex real-world matchers are preserved without false positives, including named capture groups (`(?P<name>...)`), email/UUID/ISO-8601 regexes, disjoint alternations, negative lookaheads, and delimiter-separated linear repetitions (e.g. `cfparse` comma lists and domain labels `(?:[a-z0-9-]+\.)+[a-z]{2,6}`).
   - Built-in float specifiers (`:Number`, `:f`, `:g`, `:e`, `:F`) in `compileBehavePatternToRegex` use linear `\d+(?:\.\d*)?` instead of quadratic `\d+\.?\d*`.
2. **`O(N)` Ordered Literal Pre-Filter**:
   - Top-level mandatory literals are extracted during compilation and verified via `indexOf` before invoking regex matching, rejecting long non-matching step lines in `< 0.1 ms`.
3. **Bounded V8 VM Timeout Isolation & Runtime Circuit Breaker (`safeRegexTest` / `safeRegexExec`)**:
   - Inputs exceeding `65,536` characters return `{ matched: false, abortedReason: 'input_too_long' }` without silent false matches.
   - Long inputs (`>= 512` chars) or multi-wildcard patterns on medium inputs (`>= 128` chars for 2+ wildcards, `>= 64` chars for 3+ wildcards) run inside a reusable V8 `vm.Context` with a `25 ms` execution timeout.
   - If a cached `StepDefinition` ever times out at runtime, `SymbolCache` trips its per-definition circuit breaker (`evaluable = false`, `regex = undefined`, `regexSafetyIssue.code = 'runtime_timeout'`) so the offending pattern cannot repeatedly stall the host.
4. **Visible Reporting**:
   - Rejected or timed-out patterns are logged at `warn` level, annotated in **Hover** and **Completion** popups (`Unsupported Matcher`), exposed via `SymbolCache.getUnsupportedStepDefinitions()`, and summarized in **Gherkin PowerTools: Diagnose Workspace** (`Unsupported Matchers` + actionable warning).

## Non-Blocking Filesystem Operations & Probe Caching

Critical execution, test-discovery, onboarding, diagnostics, and source-navigation paths avoid blocking synchronous filesystem calls on the Extension Host main thread (`src/utils/asyncFs.ts`):

- **Async Interpreter & Execution Probes (`src/execution.ts`)**: `validateExplicitExecutable()`, `detectLocalWorkspaceVenvPython()`, `isDeletedWorkspaceFeatureFile()`, and `debugBehave()` event-file polling all use non-blocking `fs.promises` APIs.
  `detectLocalWorkspaceVenvPython()` caches outcomes in a bounded short-TTL `BoundedAsyncProbeCache` (`5 s`, max `32` roots) with in-flight coalescing so concurrent or repeated runs do not re-stat `.venv`/`venv`/`env`, while never caching transient I/O errors.
- **Error & Remote Distinctions**: `probeFileStat()`, `readTextFileAsync()`, and `readFileBufferAsync()` distinguish `missing` (`ENOENT`/`ENOTDIR`), `permission_denied` (`EACCES`/`EPERM`), and transient `error` results cleanly so permission errors are never misclassified as deleted files.
  Non-`file:` workspace URIs (e.g. `vscode-remote://`) skip local `fs` probes completely.
- **Async Test Parsing, Onboarding, Config & Diagnostics**: File parsing and pre-run source snapshots (`src/testController.ts`), Python step scanning (`findPythonFilesAsync` in `src/onboarding.ts`), and native config discovery (`loadBehaveProjectConfigAsync` with a shared `5 s` bounded cache in `src/behaveConfig.ts`) run asynchronously.
  Workspace diagnostics (`src/diagnostics.ts`) and Inspector source navigation (`src/executionInspector/webview/controller.ts`) also use non-blocking `fs.promises` reads.

## Activation & Startup Performance

The extension keeps `activationEvents` strictly scoped to `["onLanguage:feature"]` (no eager `*` or `onStartupFinished`) so workspaces without Gherkin files never load the extension unprompted.
When activated, essential editing, IntelliSense, formatting, and Testing commands register synchronously while optional heavy work is deferred until needed:

- **Lazy Execution Inspector Instantiation (`src/extension.ts`)**: `ExecutionInspectorController` is no longer instantiated eagerly during `activate()`.
  It is created on first demand when a user invokes an Execution Inspector command or opens the **Gherkin Execution** sidebar (`onDidChangeVisibility(true)`), keeping `webviewPanelsCreated = 0` when the panel is never opened.
- **Hidden Sidebar Refresh Gating (`src/executionInspector/sidebarProvider.ts`)**: `GherkinExecutionSidebar` skips TreeView provider refreshes while all three views are collapsed/hidden (updating only the Activity Bar badge) and runs an immediate catch-up refresh when any view becomes visible.
- **Coalesced Discovery Scan Cache & Subsumed Glob Deduplication (`src/featureDiscovery.ts`, `src/discovery.ts`)**: `FeatureDiscoveryService.getFeatureFiles()` and `BehaveFileDiscoveryService.getStepFiles()` share a short-TTL (`5 s`, max `16` keys) in-flight coalesced `BoundedAsyncProbeCache` invalidated immediately on watcher create/delete events, workspace folder changes, and disposal.
  `BehaveFileDiscoveryService` also deduplicates subsumed `**/features/steps/**/*.py` scans whenever `**/steps/**/*.py` is active, halving default step scans per workspace folder.
- **Deferred Unified Onboarding & Empty-Graph Fast-Path (`src/onboarding.ts`, `src/graph.ts`, `src/extension.ts`)**: Startup onboarding runs once after `DeferredBootstrap.whenFinished()`, reusing the cached feature scan and lightweight manifest probes to skip full `**/*.py` scans in No-Gherkin workspaces.
  `BehaveDetector.detectBehaveUsage()` also passes `discoveredPyPaths` directly into `checkStepGlobsCoverage()`.
  `WorkspaceGraph.initialize()` short-circuits immediately when there are zero features and zero step definitions, and initial eager linting skips non-Gherkin open editors.

### Repeatable Activation Benchmark (`v1.8.8` vs `release/1.8.9`)

Run the activation benchmark against the production bundle (`dist/extension.js`) with:

```bash
npm run bench:activation
```

Measured on `2026-12-14` using Node `v26.14.0` on `win32 x64` (`12th Gen Intel(R) Core(TM) i7-12700H`, median of 3 isolated fresh-process runs):

| Metric / Scenario | `v1.8.8` (`main`) | `1.8.9` Before | `1.8.9` After | Delta vs `v1.8.8` |
|---|---:|---:|---:|---:|
| Production bundle (`dist/extension.js`) | `497.63 KB` | `1,063.18 KB` | `1,066.46 KB` | `+568.83 KB` (Execution Inspector + analytics/security) |
| Cold module `require()` (median of 3) | `23.38 ms` | `34.53 ms` | `33.81 ms` | `+10.43 ms` (expected from bundle growth) |
| Cold `activate()` (No-Gherkin) | `29.11 ms` (`2` scans) | `29.42 ms` (`6` scans) | `29.51 ms` (`2` scans) | Parity (`-66.7%` scans vs pre-fix) |
| Warm `activate()` (No-Gherkin) | `3.10 ms` (`2` scans) | `1.82 ms` (`6` scans) | `1.73 ms` (`2` scans) | `-44.2%` latency, exact scan parity |
| Activation + Bootstrap (Normal: 25F / 10S) | `1.85 ms` (`3` scans) | `1.60 ms` (`7` scans) | `2.02 ms` (`4` scans) | `-42.9%` scans vs pre-fix (`0` webviews) |
| Activation + Bootstrap (Large: 200F / 50S) | `2.69 ms` (`3` scans) | `2.44 ms` (`7` scans) | `1.91 ms` (`4` scans) | `-29.0%` latency, `-42.9%` scans vs pre-fix |
| `ExecutionInspectorController` eager? | N/A | `true` | `false` (`0` webviews) | Deferred until user opens Inspector/sidebar |

## Memory Recovery After Repeated Executions

Long-running VS Code sessions execute dozens of runs, open and close the Execution Inspector repeatedly, cancel in-flight runs, stream large logs, and remove workspace roots.
To separate **expected bounded history** (`maxCompletedRuns = 5`, `maxTotalRetainedBytes = 8 MB`, `maxTotalRetainedRecords = 20,000`) from **unbounded leaks**, the extension enforces explicit teardown and resource recovery across every execution owner:

- **Workspace-Removal Retention Cleanup (`src/executionInspector/store.ts`, `src/extension.ts`, `src/testController.ts`, `src/execution.ts`)**: `ExecutionResultStore.removeWorkspaceFolder()` purges all retained runs, scenario/test-item lookup maps, and per-run selection state for removed roots while recovering `selection` to any remaining workspace and resynchronizing aggregate memory counters.
  `GherkinTestController.removeWorkspaceFolder()` also clears `runOriginItems` and visible editor decorations for the removed root, and `registerExecutionListeners()` invalidates both `sessionAdditionalArgs` and `localVenvProbeCache`.
- **Drift-Free Counter Sync & Stale Reference Release (`src/executionInspector/store.ts`, `src/executionInspector/webview/controller.ts`)**: `ExecutionResultStore.pruneCompletedRuns()` resynchronizes `approxRetainedBytes` and `approxRetainedRecords` immediately whenever completed runs are evicted by count, and `dispose()` resets `selection` cleanly.
  `ExecutionInspectorController` drops stale `compareRunId`/`dismissedRunId` references whenever runs are evicted or workspace history is purged (even while the panel is closed), and guards `open()` initialization so any HTML setup error disposes the webview panel immediately with zero leaked listeners.
- **Repeatable GC-Stabilized Verification (`scripts/benchmark-memory-recovery.js`)**: Run with explicit V8 garbage collection (`--expose-gc`) via:

```bash
npm run bench:memory
```

Measured on `2026-12-14` using Node `v26.14.0` on `win32 x64` (`12th Gen Intel(R) Core(TM) i7-12700H`, explicit `--expose-gc` stabilization; `50` webview panels created and `50` disposed, `0` leaked panel/tree listeners, final post-dispose heap `8.16 MB`):

| Scenario | Warmup Heap (MB) | Stabilized Heap (MB) | Delta (MB) | Retained Runs | Retained Budget (KB) | Evicted | Active Listeners | Result |
|---|---:|---:|---:|---:|---:|---:|---:|:---:|
| Repeated execution + open/close (40 cycles) | `8.57` | `8.87` | `+0.30` | `5` | `855.5` | `35` | `0` | `PASS` |
| Cancel loops (40 repeated cancellations) | `8.87` | `8.28` | `-0.59` | `5` | `81.8` | `75` | `0` | `PASS` |
| Huge logs (~75 MB total across 25 runs) | `8.28` | `8.37` | `+0.09` | `2` | `5,908.7` | `103` | `0` | `PASS` |
| Workspace removal (purge wsA then wsB) | `8.16` | `8.28` | `+0.12` | `0` | `0.0` | `103` | `0` | `PASS` |

## Large Workspace & Execution Stress Suite (`npm run test:stress`)

Heavy multi-root indexing, large Scenario Outlines, high-frequency event bursts, sustained long-log streaming, and failure-path stress scenarios are intentionally separated from the fast unit test suite (`npm test`) into a dedicated deterministic runner with explicit V8 garbage collection (`--expose-gc`):

```bash
npm run test:stress
# Machine-readable JSON report:
node --expose-gc scripts/stress-large-workspace-execution.js --json
```

Fast bounded stress regressions (covering normal baseline, 2,500-row multi-block outlines, active-floor event bursts with dropped `postMessage` recovery, multi-megabyte log budgets, and mid-burst crash/eviction/workspace-purge paths) also run inside the regular Extension Host suite (`src/test/suite/largeWorkspaceExecutionStress.test.ts`).

### Stress Hardening Fixes (`src/executionInspector/store.ts`)

Running combined large-outline, burst, and long-log stress scenarios uncovered three store edge cases fixed in `release/1.8.9`:

1. **Immediate Enqueue Memory Accounting:** `scenario_enqueued` now updates `approxRetainedRecords` (`+1`), `approxRetainedBytes` (`+256`), and invokes `enforceGlobalMemoryBudget(run.id)` immediately so large pre-enqueued runs cannot bypass budget eviction.
2. **O(1) Active-Floor Budget Guard:** Tracking `approxTrimmableBytes` and `approxLateDiagnosticRecords` alongside retained bytes/records allows `enforceGlobalMemoryBudget()` to return in `O(1)` when no evictable completed runs, trimmable logs, or late diagnostics remain.
   This prevents an `O(N²)` rescan cliff once a single active run crosses `maxTotalRetainedRecords` (`20,000`).
3. **Finalizing Run Self-Eviction Protection:** `finalizeRun()` now passes `run.id` as `protectedRunId` to `enforceGlobalMemoryBudget(run.id)` so a large run exceeding `maxTotalRetainedRecords` still evicts older runs and trims excess logs without self-evicting its own terminal state into an empty Inspector panel.

### Recorded Stress Baseline

Measured on `2026-12-21` using Node `v26.14.0` on `win32 10.0.26300 (x64)` with `--expose-gc` (final post-suite stabilized heap: `23.82 MB`, RSS: `183.11 MB`):

| Stress Scenario | Latency (ms) | Heap Delta (MB) | Key Correctness & Bound Invariants | Result |
|---|---:|---:|---|:---:|
| Large multi-root workspace (2,700 cases + 10-file edit burst) | `14,633.15` | `+15.68` | `60` features, `12` step files, `7,931` nodes, `0` leaked `.venv` files, `306.28 ms` edit burst | `PASS` |
| Large Scenario Outline (5,000 rows × 4 Examples blocks) | `248.39` | `+20.87` | `47.79 ms` ingest, `89.23 ms` analytics, `111.37 ms` snapshot, `1` deduplicated outline entry, exact parameter insights | `PASS` |
| Event burst + active-floor scaling (36,602 events / 30,000 records) | `105.13` | `+19.06` | `348,159 ev/s`, `36,600` coalesced, `2` host messages, dropped terminal delivery recovered, final status `failed` | `PASS` |
| Sustained long logs (~33.5 MB across 15 runs) | `2.19` | `+1.20` | `2,794.9 KB` retained (`<= 4,096 KB` cap), `13` runs evicted, `46` truncated buffers, failure errors preserved | `PASS` |
| Failure paths (mid-burst crash, late flood, eviction, ws purge) | `50.26` | `+1.47` | `1,000` scenarios finalized, `lateDiagnostics` capped at `50`, `2` workspace runs purged, `0` leaked listeners | `PASS` |

## Performance Troubleshooting

If you experience high CPU usage or delayed IntelliSense in massive monorepos, check the following:

1. **Verify your Ignored Globs**: Ensure your `gherkinPowerTools.behave.ignoreGlobs` correctly exclude virtual environments, `node_modules`, and compiled assets. If the extension attempts to parse thousands of third-party Python files inside a virtual environment, performance will degrade.
   ```json
   "gherkinPowerTools.behave.ignoreGlobs": [
       "**/node_modules/**",
       "**/.venv/**",
       "**/venv/**",
       "**/env/**",
       "**/.git/**"
   ]
   ```
2. **Narrow your Step Globs**: If your steps are isolated to specific directories (e.g., `tests/features/steps`), update `gherkinPowerTools.behave.stepGlobs` to strictly target those folders instead of scanning the entire workspace.
3. **Run the Diagnostic Command**: Execute `Gherkin PowerTools: Diagnose Workspace` from the Command Palette. The generated report will tell you exactly how many step files are currently being tracked by the internal watchers. If this number is unexpectedly high (e.g., in the thousands), your globs are likely too permissive.
