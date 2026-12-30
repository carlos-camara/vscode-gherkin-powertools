# Architecture

This document describes the high-level architecture of Gherkin PowerTools, focusing on how its internal services interact.

## High-Level System Overview

```mermaid
flowchart TD
    Watchers["VS Code Watchers and Editor Events"] --> Bus["WorkspaceEventBus"]
    Bus --> AST["AstRepository (Weighted LRU Cache)"]
    Bus --> SymCache["SymbolCache (Behave Steps)"]
    Bus --> PytestDisc["PytestBddDiscovery & Editor Service"]
    Bus --> FeatCache["FeatureCache (Workspace Tags)"]
    Bus --> EnvIdx["EnvironmentIndexService (environment.py)"]
    AST --> Graph["WorkspaceGraph (Transactional Snapshot)"]
    SymCache --> Graph
    Graph --> Providers["VS Code Providers (Hover, F12, F2, Completion, InlayHints, CodeLens)"]
    PytestDisc --> Providers
    AST --> EditorOps["Formatter, Linter, Outline and FoldingRangeProvider"]
    FeatCache --> Providers
    EnvIdx --> Providers
    Graph --> AntiPattern["AntiPatternEngine + Health Dashboard"]
    PytestDisc --> AntiPattern
    AST --> TestCtrl["GherkinTestController (Run and Debug)"]
    TestCtrl --> Adapter["Behave & pytest-bdd Execution Adapters"]
    Adapter --> ExecStore["ExecutionResultStore (Shared In-Memory State)"]
    ExecStore --> ExecSidebar["Gherkin Execution Activity Bar Sidebar"]
    ExecStore --> ExecInspector["Execution Inspector Webview (Overview, Timeline, Failures)"]
    AST --> CLI["Standalone CLI (@carlos-camara/gherkin-pt via vscode-mock)"]
    AntiPattern --> CLI
```

## Workspace Event Bus

To maintain high performance and decouple domain services from VS Code's extension lifecycle and file system watchers, Gherkin PowerTools uses a centralized **Workspace Event Bus** (`WorkspaceEventBus`).

### Why an Event Bus?
In earlier versions, each feature (like the Test Controller, Symbol Cache, and Linter) maintained its own `vscode.FileSystemWatcher` and subscribed independently to `vscode.workspace.onDidChangeTextDocument`. This caused:
- **Redundant Disk I/O:** Multiple services independently scanned the disk when files changed.
- **Race Conditions:** Different services updated their internal states at different times.
- **Memory Leaks:** It was difficult to ensure all watchers were properly disposed when features were toggled on or off.

### How the Event Bus Works
1. **Centralized Watchers (`extension.ts` and `discovery.ts`):**
   The extension initializes exactly *one* set of VS Code file system watchers and text document listeners. These are orchestrated from the composition root (`extension.ts`) and specific services (`discovery.ts`).
2. **Event Routing:**
   When a relevant VS Code event occurs (e.g., a `.feature` file is saved or a `step` file is modified), the root watchers convert it into a strongly typed `WorkspaceEvent` (e.g., `featureFileChanged` or `stepFileDeleted`).
3. **Publishing:**
   This event is published to the `WorkspaceEventBus`.
4. **Subscription & Debouncing:**
   Domain services inject the Event Bus as a dependency during initialization (`setEventBus`). They listen for specific event types. Services like the `GherkinLinter` or `FeatureCache` handle their own internal debouncing logic to ensure that rapid typing in the editor only triggers expensive operations (like AST parsing) once the user pauses.

### Event Payloads
The `WorkspaceEvent` union type includes payloads for:
- **Feature Files (`featureFileCreated`, `featureFileChanged`, `featureFileDeleted`)**: Triggers Test Explorer updates and Feature Cache invalidation.
- **Step Files (`stepFileCreated`, `stepFileChanged`, `stepFileDeleted`)**: Triggers Python parsing in the Symbol Cache to update step definitions.
- **Configuration & Discovery (`stepDiscoveryConfigChanged`, `featureDiscoveryConfigChanged`,
  `diagnosticsConfigChanged`, `formattingConfigChanged`, `executionConfigChanged`, `suppressionsChanged`)**: Highly
  granular events that trigger UI updates, specific cache invalidation, or targeted per-folder cache flushes only when
  relevant configuration sections mutate, completely replacing the legacy broad `configurationChanged` event to preserve
  unrelated cache state.
- **Editor State (`textDocumentOpened`, `textDocumentChanged`, `activeEditorChanged`)**: Drives real-time diagnostic linting and semantic highlighting.

### Execution Output & Custom Formatting
When running Behave tests through the Test Explorer, the extension spawns Behave as a child process and injects a custom Python formatter (`vscode_behave_formatter.py`).
This formatter translates Python-side test results and the final **Context Snapshot** into standardized JSON events (`##VSCODE_BEHAVE_EVENT:`).
These stdout events are piped directly back to the extension, enabling the Test Controller to seamlessly bridge real-time execution states and context variables into the VS Code UI.

### Secure Execution Gateway & Workspace Trust
To mitigate command injection vulnerabilities and protect users from malicious workspaces, test execution runs through a **Secure Execution Gateway**:
1. **Workspace Trust Integration**: Before any process is spawned, the extension verifies the environment using VS Code's native `workspace.isTrusted` API. Test execution is strictly blocked in untrusted workspaces.
2. **Structured Execution Model**: Instead of parsing free-form shell commands, the extension enforces a structured `behave.execution` object (separating the `executable` and its `arguments`).
3. **Safe Process Spawning**: The underlying child process is spawned securely using `cp.spawn` with `shell: false`, ensuring arguments are passed directly to the executable without shell evaluation, thereby neutralizing injection vectors.
4. **Machine-Specific Configuration Isolation**: To prevent absolute executable paths (e.g., local Python interpreters) from being inadvertently committed to version control in shared `.gherkin-powertoolsrc.json` or `.vscode/settings.json` files, the execution model introduces a strict `behave.localExecutable` override scoped exclusively to the user's machine settings.
5. **Zero-Config Virtual Environment Discovery**: To eliminate manual setup, the extension leverages the official Microsoft Python API to detect the active virtual environment. If a global interpreter is active, Gherkin PowerTools automatically scans the workspace and prioritizes local virtual environments (like `.venv`, `venv`, `env`) implicitly.

### Webview Content Security Policy & Asset Isolation
All webview surfaces (the **Execution Inspector** and the **Project Health Dashboard**, including its loading and error fallback views) build their `<meta http-equiv="Content-Security-Policy">` headers through centralized helpers in `src/webview/security.ts` (`generateWebviewNonce`, `assertValidWebviewNonce`, `sanitizeCspSource`, `isAllowedLocalWebviewAssetUri`, and `buildWebviewCsp`):
1. **Strict Baseline Directives**: Every webview enforces `default-src 'none'`, `base-uri 'none'`, `form-action 'none'`, and `object-src 'none'`, forbidding `'unsafe-eval'`, remote script origins, and inline event handlers.
2. **Cryptographic Nonces & Rotation**: Interactive views generate a fresh 128-bit cryptographic nonce on every render/reopen and lock scripts to `script-src 'nonce-...'`. Scriptless views (`getLoadingHtml`, `getDashboardErrorHtml`) enforce `script-src 'none'` and `style-src 'nonce-...'` without `'unsafe-inline'`. Missing or malformed nonces fail fast before HTML is emitted.
3. **Minimal Local Resource Scope**: `ExecutionInspectorController` sets `localResourceRoots: []`; the Project Health Dashboard restricts `localResourceRoots` strictly to `assets/vendor` and validates `chartJsSrc` via `isAllowedLocalWebviewAssetUri` so only the packaged offline `assets/vendor/chart.umd.min.js` asset can load (verified in `scripts/verify-vsix.js`).
4. **Safe Data Embedding & Inert Rendering**: Untrusted text is escaped with `escapeHtml` / `escapeHtmlAttribute` (neutralizing HTML, quotes, backticks, and control characters), CSS class tokens and numeric widths are validated (`sanitizeCssClassToken`, `sanitizeCssPercentage`, `sanitizeNonNegativeInt`), and inline JSON uses `safeJsonForInlineScript`.
   Dashboard tag leaderboards construct DOM nodes via `textContent` with zero `innerHTML`, Inspector copy buttons restore saved DOM nodes in memory instead of reading `data-orig-html`, and disallowed URLs render as inert text rather than clickable links across webviews and `MarkdownString` surfaces (`buildSafeMarkdownErrorMessage`, `escapeMarkdownText`).
5. **Typed Runtime Message & Target Validation**: Every incoming webview message is validated against versioned allowlisted schemas, bounded payload sizes, and non-polluted plain records (`src/webview/messagingPrimitives.ts`, `src/webview/healthDashboardMessaging.ts`, `src/executionInspector/webview/messageValidation.ts`).
6. **Unified Theme Tokens, Live Chart Sync & High-Contrast Accessibility (`src/webview/themeTokens.ts`)**: Both the Execution Inspector (`src/executionInspector/webview/styles.ts`) and the Project Health Dashboard (including `getLoadingHtml` and `getDashboardErrorHtml` in `src/statistics.ts`) consume one shared `--gpt-*` design-token layer mapped onto native VS Code theme variables.
   Activity Bar iconography (`assets/execution-inspector.svg`) adapts automatically via `currentColor` with zero hardcoded palette colors.
   Theme rules explicitly calibrate `body.vscode-light`, `body.vscode-high-contrast`, `body.vscode-high-contrast-light`, `forced-colors`, `prefers-reduced-motion`, `:focus-visible`, and high-contrast dashed disabled controls (`--gpt-disabled-fg`, `--gpt-disabled-border`), plus narrow-panel (`<= 480px` / `<= 420px`) breakpoints across both webviews.
   The Project Health Dashboard observes live `document.body` theme mutations via `MutationObserver` to repaint Chart.js series colors immediately without losing scroll or filter state, and distinguishes trend lines, severity badges, run pickers, and donut rings with non-color patterns, symbols, and ARIA labels.
7. **Keyboard Navigation & Screen-Reader Accessibility (`src/webview/accessibility.ts`)**: Both webviews expose semantic landmarks (`<header>`, `<main>`, `role="search"`, `role="tablist"`/`role="tabpanel"`), keyboard skip links (`.gpt-skip-link`), restrained `aria-live="polite"` status regions, and explicit accessible names on every icon button and chart.
   The Execution Inspector avoids `role="application"`, implements roving `tabindex` and `Arrow`/`Home`/`End` navigation across tabs, run-picker listboxes, and `Scenario Outline` grids without hijacking `Enter`/`Space` on row action buttons.
   Pressing `Escape` returns focus cleanly across menus, tooltips, and the Output Drawer with zero focus traps, and both webviews honor `prefers-reduced-motion` across CSS and programmatic scrolling.
   Responsive split-editor and zoom layouts clamp every card and master-detail grid with `minmax(min(100%, ...), 1fr)` and wrap critical action bars cleanly at narrow widths.
   Intentional horizontal table scrolling stays isolated inside keyboard-focusable `.outline-table-wrap` (`tabindex="0"`, `overscroll-behavior-x: contain`), while live resizes dismiss stale popovers and ignore zero or `NaN` hidden-tab widths during active runs.
   Host navigation and rerun/autofix commands enforce strict URI schemes without path traversal (`isAllowedOpenFileUri`), verify targets belong to the workspace, run, or report (`isAllowedRunSourceUri`, `isAllowedDashboardSourceUri`), reject stale run/scenario/step IDs without partial state mutation, and enforce Workspace Trust server-side.
8. **Scoped Webview State Persistence (`src/webview/statePersistence.ts`)**: `ExecutionInspectorController` persists only allowlisted, workspace-hashed (`computeWorkspaceStateSignature`) view and filter enums (`tab`, `showOutput`, sort/filter modes) in `context.workspaceState`, never storing execution logs, free-text queries, local paths, or ephemeral run IDs.
   When runs change, are evicted, or workspace roots change, both host and client reconcile stale run-bound references (`compareRunId`, `selectedStepId`, `failureClusterId`, `outputSearch`) before syncing `uiState`.
   Tab-changing `selectScenario` and `selectRun` transitions also persist updated view state, and the Project Health Dashboard similarly scopes `vscode.getState()`/`setState()` to `workspaceSignature`.

### Performance Characteristics
- **Debounced Updates**: Groups rapid file system events (e.g. typing or git checkouts) into 300ms windows to prevent thrashing.
- **Incremental Indexing**: Uses a diffing algorithm (via `computeDiff()`) so that only new, modified, or deleted Python files trigger regex extraction. Unchanged files are skipped entirely.
- **Resource Identity Canonicalization**: Utilizes the `ResourceIdentity` abstraction to determine canonical URIs dynamically. It correctly enforces case-sensitivity on Linux, WSL, and remote filesystems, while safely applying case-insensitive lowercasing only on macOS and Windows. This prevents duplicate keys and collision bugs across different operating systems.
- **Garbage Collection**: Deletes stale `StepDefinition` instances from memory when their parent file is deleted or when the workspace changes.

### Live Step Tracking
As the custom formatter receives step events, it emits a `step_start` payload precisely before a Python step function runs.
During Test Explorer **Run** sessions, these frames stream over stdout (`##VSCODE_BEHAVE_EVENT:`); during **Debug** sessions (`debugpy`), they write to an isolated `0o600` temporary NDJSON file (`VSCODE_BEHAVE_EVENTS_FILE`) so the Debug Console stays clean and editor focus never jumps away from Python breakpoints.
The Test Controller listens to these events and dynamically creates a transient text decoration in the active `vscode.TextEditor`, achieving real-time line-by-line tracking down the Gherkin feature file.

### Context-Aware Completion Ranking
To provide intelligent Behave step autocomplete locally and deterministically, the extension implements a local `CompletionRankingService` backed by the `WorkspaceGraph`.
1. **WorkspaceGraph (Transactional Snapshot Model & Atomic Full Rebuilds)**: Hooked into the `WorkspaceEventBus`, the graph lazily maps Gherkin steps to their Python `StepDefinition` implementations using immutable `WorkspaceGraphGeneration` snapshots.
   Incremental file updates apply copy-on-write `GraphTransaction` commits under a serialization mutex, and full graph rebuilds (`rebuildGraph()`) construct a fresh isolated candidate generation off-line, validate its structural invariants (`validateGraphTransaction`), and swap `currentGeneration` atomically only on success.
   While a rebuild is running (or if a rebuild fails), consumers (Impact Analysis, Health Dashboard, Anti-Pattern Engine, and Completion Ranking) continue reading the last known-good generation rather than observing an empty graph, with explicit staleness metadata (`isRebuilding`, `isStale`, `lastRebuildError`, `getRebuildStatus()`).
   Python `context.execute_steps(...)` usages receive deterministic, collision-free identities (`buildExecuteStepNodeId`) derived from canonical file URI, enclosing step-definition scope (`def:<line>` or `module`), source line, per-scope block ordinal, and step ordinal so node IDs remain stable across incremental updates and full rebuilds.
   It also maintains a **FeatureSnapshot** model that maps resolved definition frequency and tag affinity on a per-resource basis, applying atomic subtractions before adding updated state so global counters never leak or drift.
2. **LRU Cache Tracking**: When a user accepts a completion, an internal command (`gherkinPowerTools.internal.recordCompletion`) is fired, updating a Least Recently Used (LRU) cache to ensure recently used steps get a high priority boost.
3. **Deterministic Lexicographical Ranking**: When the user requests autocomplete, the `CompletionRankingService` applies a strict 5-tier Lexicographical Ranking model rather than an additive score. This ensures semantic relevance never gets outweighed by raw popularity:
   - **Tier 1 (Text Compatibility)**: Exact matches, token prefixes, or fuzzy compatibility with the typed text.
   - **Tier 2 (Semantic Compatibility)**: Evaluates strict Given/When/Then compatibility vs. generic `@step`.
   - **Tier 3 (Matcher Specificity)**: Penalizes highly greedy regex patterns compared to specific matchers.
   - **Tier 4 (Context Affinity)**: Rewards steps heavily used in the current `.feature` file or neighboring scenarios.
   - **Tier 5 (Learned Signals)**: Evaluates global usage counts across the workspace and LRU (Least Recently Used) cache presence.
   The resulting tier mapping (e.g., `00-00-01-02-99-pattern`) is assigned to the `sortText` property, forcing VS Code's IntelliSense to present the most relevant steps at the top without floating-point arithmetic conflicts.

4. **Hot-Path Context Bounding (`CompletionContextCache`)**: To eliminate `O(N)` regex scanning of large documents
   during the interactive IntelliSense hot-path, the completion engine employs a strict `CompletionContextCache`.
   On the first completion request for a document version, it extracts semantic tags and local step texts directly
   from the memoized `AstRepository`. It caches this `CompletionContextSnapshot` bound to the document version.
   Subsequent keystrokes fetch this context in `O(1)` time (~0.0004ms), rendering the autocomplete engine completely
   independent of file size, even on 10,000+ line documents. It guarantees correctness by falling back to text-based
   regex if the AST is severely malformed.

### Lifecycle & Disposal
`WorkspaceEventBus` (`src/eventBus.ts`) derives the `WorkspaceEvent` union and `TypedWorkspaceEventBus` contract directly from `WorkspaceEventMap`, enforcing compile-time payload safety across publishers, subscribers (`onEvent` / `onEventType`), and `DeferredBootstrap` with zero `any` contracts.
It prevents duplicate delivery when the same handler is registered more than once while keeping each returned `vscode.Disposable` independently idempotent, isolates throwing listeners, and rejects late publishes or subscriptions after disposal.

Explicit resource ownership and idempotent teardown are enforced across every long-lived service:
- **Tracked Watchers & Subscriptions:** `BehaveFileDiscoveryService` (`src/discovery.ts`), `FeatureDiscoveryService` (`src/featureDiscovery.ts`), and `EnvironmentIndexService` (`src/environmentIndex.ts`) store and dispose every `FileSystemWatcher` and every `onDidCreate`/`onDidChange`/`onDidDelete` listener subscription.
  They clear Event Bus references on teardown and expose `getResourceCounts()` / `activeSubscriptionCount` for deterministic baseline verification.
- **Timers, Registries & Bounded Caches:** `GherkinLinter` clears its `flushDebounceTimer` and `invalidationQueue` on idempotent `dispose()`, and `AntiPatternDiagnosticsManager` clears its `antiPatternRegistry` and `eventBusDisposable`.
  `CompletionContextCache` (max `10` canonical-URI LRU entries, evicted on `onDidCloseTextDocument`) and `EnvironmentIndexService` (max `100` LRU entries) bound memory growth deterministically.
- **Workspace Folder Removal:** `vscode.workspace.onDidChangeWorkspaceFolders` routes removed workspace roots through `FileLifecycleCoordinator` (`src/fileLifecycle.ts`) to `discoveryService`, `featureDiscoveryService`, `symbolCache`, `featureCache`, `workspaceGraph`, `environmentIndex`, `astRepository`, `completionContextCache`, `testController`, `linter`,
  `antiPatternDiagnostics`, `executionStore`, `execution` session arguments, and canonical-URI `localVenvProbeCache` invalidation so removed roots release watchers, debounce timers, caches, graph nodes, diagnostics, and `TestItem`s without disrupting sibling roots (even with identical folder names).
- **Module-Level Panels, Channels & Active Runs:** `ExtensionLifecycle` owns `registerExecutionListeners()` and `completionContextCache`.
  `deactivate()` idempotently tears down the Project Health Dashboard panel (`disposeProjectHealthDashboard`), diagnostic output channels (`disposeDiagnosticsChannel`, `disposeCompletionDiagnosticsChannel`), `MetricsLogger`, `disposeAllActiveExecutions()`, and discovery services so resource counts return to baseline `0`.
- **Truthful Loading & Indexing Feedback (`src/indexingFeedback.ts`, `src/bootstrap.ts`):** `DeferredBootstrap` emits real state transitions via `onDidChangeState` and exposes `canRetry()` / `retryFailedCapabilities()` strictly for terminal failed capabilities without re-running healthy services.
  `IndexingFeedbackController` surfaces a non-blocking status bar indicator (delayed `250 ms` so fast startups never flicker, with zero fabricated percentages) and the `gherkinPowerTools.showIndexingStatus` QuickPick, reconciling recovered services back into `ExtensionLifecycle` and clearing all timers on cancellation or disposal.

## First-Run Onboarding Experience

To provide a zero-configuration setup experience, Gherkin PowerTools includes a dedicated `FirstRunExperience` module.

### How Onboarding Works
1. **Non-Blocking Deferred Trigger:** After `DeferredBootstrap.whenFinished()` settles, `src/extension.ts` invokes `runDeferredOnboarding(context, configService, lifecycle.token)` (`src/onboarding.ts`).
   It chains `showOnboardingNotificationIfNeeded` and `FirstRunExperience.checkAndRun` cooperatively against `lifecycle.token` without blocking provider registration or scanning `**/*.py` in workspaces without `.feature` files.
2. **State Tracking:** The extension queries `context.globalState` to determine if the user has previously completed or dismissed the onboarding.
3. **Workspace Discovery:** If it is a first run in a Gherkin workspace, `BehaveDetector` reuses discovered Python paths to detect Behave indicators and surfaces a welcome notification. If no Behave indicators are found, the extension remains silent to avoid distracting non-Behave users.
4. **Actionable Outcomes:** The notification routes users directly to the Walkthrough or the Gherkin Health Dashboard.

## AST Repository

To optimize performance and eliminate redundant parsing of the same document across multiple providers (formatter, linter, hover, definitions, completions), Gherkin PowerTools centralizes Gherkin parsing through the **AST Repository** (`AstRepository`).

### AST-Based Parameter Completion
The AST Repository serves as the authoritative structural model for `Scenario Outline` parameter completions (e.g. `<var>`). By traversing the parsed table structure rather than executing raw regex on string buffers, the autocomplete engine deterministically resolves `Examples` block column headers without being fooled by escaped characters or localized dialect keywords.

### Safe-Unit Formatting Model
The formatter leverages the AST Repository to implement a **Safe-Unit Expansion Model** for range formatting.
Instead of resolving selections to purely hierarchical AST nodes (which often over-expanded to entire Scenarios),
the AST is mapped into a flat array of contiguous multi-line groups (`groupIds`) for atomic units (DataTables, DocStrings, Tag Blocks).
The range formatter performs O(1) bounds-checking on this array to securely contain formatting edits to the absolute minimum safe lines, radically reducing structural blast radius.

### Formatter Error UX Separation
To provide a native and non-intrusive VS Code experience, the extension strictly decouples the error reporting behavior of formatting based on the invocation context:
1. **Automatic Invocations (e.g., Format on Save):** If the AST Repository detects structural syntax errors, the formatter silently returns no edits. It completely suppresses toast warnings (`showWarningMessage`) to ensure the user's typing flow is never interrupted by popups while drafting incomplete documents.
2. **Explicit Invocations (Command Palette / Shortcuts):** Explicitly requested formatting commands proactively check the AST for errors and provide a concise, actionable toast warning if formatting cannot proceed, confirming to the user why their manual action was rejected.

### How the Repository Works
1. **Memoization:** When a provider requests the AST for a document, the repository checks its cache. If a cached `ParseResult` exists for the current document version, it is returned immediately.
2. **Thundering Herd Protection:** The repository caches the *Promise* of the parse operation. If multiple providers request the AST simultaneously before the first parse completes, they all await the exact same Promise, guaranteeing the document is only parsed once per version.
3. **Resilient Module Loader:** The extension dynamically loads the official `@cucumber/gherkin` ESM libraries via a robust retry strategy. If module resolution fails intermittently (e.g., during Extension Host initialization), the cached rejection is safely evicted and retried (up to 3 times) to ensure the parser recovers automatically without a window reload.
4. **Event-Driven Invalidation:** The repository listens to the `WorkspaceEventBus`. When a `featureFileChanged` or `featureFileDeleted` event fires, the repository automatically purges the stale AST from its internal LRU cache.
5. **Memory Management:** To safely index massive enterprise workspaces without exhausting the VS Code Extension Host process limits, the repository enforces a **Soft Memory Budget** (Weighted LRU cache).
   The budget is statically capped at ~50MB. Rather than arbitrarily evicting files based on count, it dynamically estimates AST size based on character count and sheds the oldest documents only when memory pressure demands it.
6. **Diagnostics & Telemetry:** If metrics are enabled, the repository integrates with the `MetricsLogger` to track parse durations, cache hit ratios, cache evictions, real-time memory usage, and parser failures. The logger uses an event-driven configuration listener to avoid synchronous IPC polling, imposing zero overhead when disabled.
   To prevent memory leaks and ensure stable test environments, the `MetricsLogger` lifecycle is formally bound to the extension's initialization phase (`extension.activate()`). Its configuration listeners are explicitly tracked via `context.subscriptions`, and its state is actively isolated between Extension Host test runs using a dedicated `reset()` mechanism.

### Synchronous Execution & Threading Model
The native `@cucumber/gherkin` parser operates synchronously within the VS Code Extension Host. While a `worker_threads` architecture was evaluated, benchmark audits revealed that 99% of real-world `.feature` files (under 1,000 scenarios) parse in `<20ms`.
Serializing the enormous JSON AST across IPC to a background worker would consistently exceed this 20ms baseline, effectively making the extension slower for typical workloads.

As a result, parsing remains on the main Extension Host thread. Massive, pathologically large files (>10,000 scenarios) may cause momentary stuttering (~75ms Event Loop delay) but fall well below VS Code's critical 500ms warning threshold. The repository mitigates UI blocking entirely through strict *debouncing* (memoization), ensuring the parser only runs when document edits stabilize.

### Architecture Validation
To ensure long-term stability and prevent regressions in these core architectural patterns, Gherkin PowerTools employs an **Architecture Validation Test Suite**. This suite runs in CI and automatically validates that:
- Every command declared in `package.json` is successfully registered in the extension context.
- Every registered provider (CodeLens, Hover, Definition, CodeAction, Completion, Folding, InlayHints, Rename, References) is properly pushed to the context subscriptions for disposal.
- The `feature` language contribution declares a valid, parseable `language-configuration.json` and built-in TextMate grammar (`syntaxes/gherkin.tmLanguage.json`), and `contributes.configurationDefaults` only permits `[feature]`-scoped entries.
- All file watchers and the Event Bus are correctly disposed during deactivation.
- All core modules and services initialize successfully without exceptions during bootstrap.
- No duplicate command registrations exist.
- The production TypeScript module graph (`src/` excluding `src/test/`) remains a strict DAG with zero circular dependencies (`src/test/suite/moduleArchitectureAudit.test.ts`).

### Module Dependency Graph & Shared Helpers
- **Removed Cycles:** The previous 3-module cycle (`statistics.ts` ↔ `antiPatternEngine.ts` and `statistics.ts` ↔ `history.ts`) was removed by extracting `ProjectHealthMetrics` into `src/healthMetricsTypes.ts` (re-exported by `statistics.ts` for compatibility).
  All remaining production modules form an acyclic graph (`0` strongly connected components).
- **Decoupled Shared Helpers:** Webview security primitives (`escapeHtml`, `safeJsonForInlineScript`, `isAllowedOpenFileUri`) live in `src/webview/security.ts` (re-exported by `statistics.ts`), decoupling Execution Inspector webview modules from the Project Health Dashboard graph.
  ANSI escape stripping in `src/execution.ts` reuses the canonical `stripAnsi` from `src/executionInspector/core.ts` instead of a local duplicate.
- **Justified External Lazy Imports:** Only two intentional external `require()` sites remain: `src/parser.ts` (lazy `@cucumber/gherkin` / `@cucumber/messages` loader with `ERR_REQUIRE_ESM` dynamic `import()` fallback for CJS Mocha tests vs esbuild bundles) and `src/dialect.ts` (`@cucumber/gherkin/dist/gherkin-languages.json`).
  Client-side `escapeHtml` in `src/executionInspector/webview/renderers/sharedHelpers.ts` is intentionally emitted into the isolated browser webview `<script>` runtime and cannot share Node imports.

## Deferred Activation Lifecycle

To optimize VS Code startup time and ensure extension stability, Gherkin PowerTools employs a minimal composition root pattern in `extension.ts` and delegates capability registration to specialized modules (`src/activation/*`). It delays the initialization of heavy components (such as caches, indexes, and workspace graph traversal) and the registration of file watchers.

This process is strictly orchestrated by the `DeferredBootstrap` component, which replaces simple and unsafe timeouts with a deterministic, cancellable state machine.

### Activation Submodules
The extension bootstrap is broken down into clean submodules under `src/activation/`:
1. **`lifecycle.ts`**: Coordinates each activation generation via `ExtensionLifecycle`, propagating a cooperative `CancellationToken`, preventing late registrations after disposal (`register()`), tracking `degraded` vs `failed` states, disposing partially initialized services in LIFO order, and safely superseding prior generations on repeated activation.
2. **`migration.ts`**: Handles graceful upgrades of legacy settings (e.g. `behave.command`).
3. **`contextService.ts`**: Configures internal VS Code "when" contexts for dynamic UI.
4. **`commands.ts`**: Registers all user-facing Command Palette commands.
5. **`walkthrough.ts`**: Registers interactive walkthrough and demo commands (`gherkinPowerTools.format`, `gherkinPowerTools.demoQuickFix`, `gherkinPowerTools.demoGoToDefinition`). *(First-run onboarding lives in `src/onboarding.ts`.)*

### Lifecycle Diagram

```mermaid
sequenceDiagram
    participant VSCode
    participant Extension
    participant DeferredBootstrap
    participant CancellationToken
    participant Watchers
    participant Caches

    VSCode->>Extension: activate()
    Extension->>DeferredBootstrap: new(delayMs = 2000)
    Extension->>DeferredBootstrap: start()
    Extension-->>VSCode: Promise<void> resolved

    alt Normal Execution
        Note over DeferredBootstrap: 2 seconds pass
        DeferredBootstrap->>CancellationToken: isCancellationRequested?
        DeferredBootstrap->>Watchers: setupWatchers() & eventBusListeners (Essential, Sync)
        Note over DeferredBootstrap: Watchers run immediately

        par Symbol Chain
            DeferredBootstrap->>Caches: runWithRetry(symbolCache)
            Caches-->>DeferredBootstrap: symbolCache ready
            DeferredBootstrap->>Caches: runWithRetry(workspaceGraph)
            Caches-->>DeferredBootstrap: workspaceGraph ready
            DeferredBootstrap->>Caches: impactCodeLens refresh
        and Feature Cache
            DeferredBootstrap->>Caches: runWithRetry(featureCache)
        end

        Caches-->>DeferredBootstrap: Settled (Ready or Failed)
        Note over DeferredBootstrap: Capability state updated

    else Cancelled (VSCode deactivates)
        VSCode->>DeferredBootstrap: dispose()
        DeferredBootstrap->>CancellationToken: cancel()
        DeferredBootstrap->>DeferredBootstrap: cleanup()
    end
```

### Initialization Contract

Capabilities managed by `DeferredBootstrap` must adhere to a strict asynchronous initialization contract:
- **Success:** The component resolves its initialization `Promise`.
- **Failure:** The component must **reject** its initialization `Promise`.

It is a strict anti-pattern for a component to catch its own initialization error, set a failed internal state, and resolve the promise silently.
By rejecting explicitly, `DeferredBootstrap.runWithRetry()` cleanly intercepts the failure, automatically schedules exponential backoff retries, marks the capability as `failed` in the diagnostics map, and safely prevents downstream dependent capabilities (e.g., `WorkspaceGraph`) from initializing against broken baseline state.

### Capability-Based Fault Isolation
To ensure high availability of critical services (like file watchers), the initialization process is broken down into isolated **Capabilities**.
- **Essential Capabilities** (e.g., File Watchers, Event Bus): Run synchronously. If they fail, the error is logged, but they don't halt other services.
- **Optional Capabilities** (e.g., Feature Cache, Workspace Graph): Initialized concurrently. A failure in an optional capability does not affect essential systems.
- **Dependent Capabilities** (e.g., Workspace Graph): Only execute if their parent (Symbol Cache) initializes successfully.

### Safety & Idempotency
- **Bounded Cancellable Retries**: I/O-bound caches utilize `runWithRetry` with a cancellable backoff timer (`cancellableDelay`), recovering from transient read errors (up to 3 attempts) while immediately clearing timer handles on deactivation.
- **Cooperative Cancellation & No Late Registrations**: `ExtensionLifecycle` links its cooperative `CancellationToken` to `activate()`, `DeferredBootstrap`, `SymbolCache`, `FeatureCache`, `WorkspaceGraph`, and watcher callbacks.
  Any disposable passed to `register()` after cancellation or disposal is immediately disposed instead of being pushed to `context.subscriptions`.
- **Degraded Tracking & Visible Essential Failures**: `DeferredBootstrap.getHealthSummary()` and `ExtensionLifecycle.getSnapshot()` track `healthy`, `degraded`, `failed`, `cancelled`, and `disposed` phases plus `ownedDisposableCount`.
  Optional and dependent failures record degraded state without crashing core features, whereas essential failures surface a visible error notification and dispose partially initialized services in LIFO order.
- **Post-Disposal Guards & Leak Verification**: `deactivate()` clears singleton caches (`clearBehaveProjectConfigCache()`, `clearCaseSensitivityCache()`), detaches stale `configService` references from discovery singletons, and disposes active execution reservations (`disposeAllActiveExecutions()`).
  `getOrCreateExecutionInspector()` refuses late instantiation once `ExtensionLifecycle` is cancelled or disposed, and `GherkinExecutionSidebar` guards all timers and refreshes with a strict `disposed` flag (`getLifecycleResourceCounts()`).
  Dedicated lifecycle regression tests (`src/test/suite/extensionLifecycleResourceLeaks.test.ts` and `src/test/suite/memoryRecovery.test.ts`) verify repeated activation/deactivation cycles, mid-indexing and mid-run deactivation, repeated panel open/close cycles, and failure-path cleanup with zero leaked resources or late updates.

## Workspace Relationship Graph

To enable instantaneous, O(1) semantic queries across massive projects, the extension introduces the **Workspace Relationship Graph** (`WorkspaceGraph`).

### VFS URI Canonicalization (Cross-Platform Matcher)
All resource keys, `TestItem` IDs, execution scopes, suppression lookups, and Execution Inspector comparisons share a single pure URI canonicalizer (`src/utils/uriCanonicalizer.ts`) exposed through `ResourceIdentity` (`src/utils/resourceIdentity.ts`) and `normalizeCanonicalComparisonUri` (`src/executionInspector/core.ts`).
Schemes are lowercased per RFC 3986, and remote or virtual authorities and paths (`vscode-remote://`, `vscode-vfs://`, `untitled:`) always preserve case and authority identity.
Windows drives unify `C:\`, `file:///C:/`, and `%3A`/`%3a` into one canonical `%3A` form without cross-drive collisions, Linux paths stay strictly case-sensitive, and macOS probes actual volume case sensitivity (`probeFilesystemCaseSensitivity`) so APFS Case-Sensitive volumes never collide.
Root containment and relative-path checks (`ResourceIdentity.isUriUnderRoot`, `ResourceIdentity.getRelativePath`) enforce matching scheme/authority and strict `/` segment boundaries without blanket `.toLowerCase()` or basename keys.

## Source Location Presentation (Multi-Root Clarity)

Gherkin PowerTools guarantees accurate, clear, and un-leaked source path presentation across all hover, IntelliSense, and completion UIs. To address the inherent ambiguity of having multiple `steps.py` or similar basenames across modern monorepos, we abstract path calculation into a unified `SourceLocationPresenter`.

### URI Canonicalization and Rendering Strategy

1. **Workspace Boundary Identification:** The presenter maps the absolute `StepDefNode.uri` against the active `vscode.workspace.workspaceFolders`.
2. **Path Relativization:** If the step definition falls within a known root, the absolute prefix is securely stripped, presenting a concise relative path (e.g., `features/steps/auth.py`).
3. **Multi-Root Disambiguation:** In multi-root workspaces, if the step is local to a workspace, the workspace folder name is prefixed (e.g., `auth-service • features/steps/auth.py`) to eliminate cross-project collisions.
4. **Fallback Safety:** For non-file URIs or external dependencies outside the workspace, the presenter gracefully falls back to the basename to prevent leaking sensitive absolute local user paths.

## Centralized Semantic Step Resolution

To prevent redundant document parsing and handle continuation keywords (`And`, `But`, `*`) reliably, Gherkin PowerTools centralizes semantic type resolution in the `DialectService` instead of distributing ad-hoc parsing across individual language features.

1. **Forward-Scanning Context (`resolveKeywordSemanticType`):** Used during AST generation (`outline.ts`, `linter.ts`), this method processes tokens sequentially. It receives the `currentContext` (the last seen `Given`/`When`/`Then` block) and correctly inherits it for continuation keywords, completely eliminating expensive `O(N²)` backward scans.
2. **Backward-Scanning Lookup (`resolveDocumentLineSemanticType`):** Used for cursor-based on-demand features (Hover, Completion, Definition). Rather than parsing the entire document, it scans upwards from the cursor to find the closest `Given`/`When`/`Then` bounding keyword, strictly stopping at `Scenario` or `Background` boundaries to prevent context leakage across test cases.

### Transactional & Immutable Generation Model
To prevent race conditions during heavy background indexing and ensure dependent services query a stable state, the graph operates on a strictly **transactional model** utilizing an immutable generation container (`WorkspaceGraphGeneration`).

1. **Immutable Reads (`currentGeneration`):** All access to graph data (nodes, steps, usages) is performed through `graph.currentGeneration`. This guarantees that readers (such as the Test Explorer, Language Server providers, or Impact Analyzer) observe a consistent snapshot of the graph that cannot mutate during a read cycle.
2. **Atomic Writes (`executeTransaction`):** Any modification to the graph (adding files, updating step definitions) must happen inside an `executeTransaction` block. This block creates a mutable clone of the graph's internal state.
3. **Concurrency Isolation:** The transaction mechanism uses a `commitMutex` to ensure writes are serialized. Crucially, if a newer file update supersedes a pending transaction (detected via `updateRequests`), the stale transaction is safely dropped, preventing out-of-order writes from corrupting the graph.
4. **Failure Safety:** If an error occurs during parsing or inside a transaction block, the transaction is cleanly aborted, and the last known-good `currentGeneration` remains entirely unaffected.

### Cache Invalidation & Asynchronous Index Consistency
To prevent stale asynchronous reads, out-of-order delete/recreate events, or lingering diagnostics across rapid edits, renames, and canceled indexing:
- **Per-URI Monotonic Generations (`SymbolCache`, `FeatureCache`, `AstRepository`, `EnvironmentIndexService`):** Every `updateFile`, `removeFile`, `clear`, and `invalidate` bumps a per-URI canonical generation counter. Async disk reads and parses re-check both file and global clear generations (plus `CancellationToken`) before committing so slower superseded writes are silently discarded.
- **Disk Content Signatures in `AstRepository`:** Disk reads (`version <= 0`) include a fast SHA-1 content signature alongside `version`, ensuring re-parses when files change on disk without an open editor version bump, and canonical invalidation clears both raw and canonical URI keys across `featureFileCreated`, `featureFileChanged`, `featureFileDeleted`, and `textDocumentClosed`.
- **Coordinated File Create, Delete & Rename Lifecycle (`FileLifecycleCoordinator`):** `vscode.workspace.onDidCreateFiles`, `onDidRenameFiles`, and `onDidDeleteFiles` run serialized phase-ordered updates that cancel conflicting watcher queues (`cancelPendingUnderRoot`), expand renamed directories safely, swap `SymbolCache` and `FeatureCache` atomically,
  commit a single `WorkspaceGraph` `GraphTransaction`, update `GherkinTestController` items with per-URI `fileParseGeneration` guards, clear stale diagnostics (`clearUnderRoot`), and publish typed `filesRenamed` / `filesDeleted` events so cross-root moves, directory renames, delete/recreate cycles, and burst changes never leave ghost definitions, scenarios, or `TestItem`s.
- **Canonical Event Coalescing (`FeatureDiscoveryService`, `BehaveFileDiscoveryService`):** Both watchers coalesce rapid `create` / `change` / `delete` bursts per canonical URI with monotonic `eventSeq` guards and verify disk existence via `vscode.workspace.fs.stat` before emitting,
  preventing inverted `create`/`delete` ordering or dropped deletes during atomic saves, delete/recreate cycles, and renames.
- **Stale-Safe Linter Diagnostics (`GherkinLinter`):** Clears diagnostics on `featureFileDeleted`/`textDocumentClosed`, rejects superseded `requestId` passes, re-validates when `SymbolCache.getGeneration()` advances mid-lint, and drains invalidations queued while `flush()` is active.
- **Stale-Safe Anti-Pattern Diagnostics (`AntiPatternDiagnosticsManager`):** Clears deleted URIs immediately and discards stale `runAnalysis()` passes using a monotonic `analysisGeneration`.

### How the Graph Works
1. **Incremental, Event-Driven Construction:** Subscribes to the `WorkspaceEventBus`. When a Gherkin document or Python step file is changed, the graph updates only the affected nodes via `executeTransaction`.
2. **Zero-Overhead Parsing:** Instead of re-parsing text, it natively consumes the memoized AST from the `AstRepository` and the pre-indexed symbols from the `SymbolCache`.
3. **Semantic Mapping & Stable Identity:** The graph establishes bi-directional edges between Gherkin steps and
   Python step definitions (`StepNode` <-> `StepDefNode`). It utilizes a deterministic **Step Definition Identity**
   (`StepDefinitionId`) built from the semantic type, matcher type, normalized pattern, relative URI, and function name.
   This stable contract prevents node collisions when distinct functions share the same matcher pattern, ensuring perfectly
   accurate `StepDefNode` indexing. Crucially, it also tracks `semanticType` (Given/When/Then) context for continuation
   keywords (`And`, `But`), preventing ambiguous step errors.
4. **O(1) Queries & Known Mutation Limits:** Powers ultra-fast operations like `getUsages`, `getReferences`, `getImpactedScenarios`, and `getDuplicateImplementations` without iterating over regex patterns on every hover or go-to-definition request.
   Algorithmic optimizations using the robust `StepDefinitionId` mapping have eliminated previous O(N²) bottlenecks during full-workspace regex re-evaluations, scaling efficiently even in workspaces with 5,000+ steps.
5. **Dashboard Webviews:** The graph directly powers the Gherkin Health Dashboard. The backend queries the graph for complexity metrics, tag distributions, unused, duplicated, and ambiguous nodes, serializes them into a JSON payload, and injects them into an HTML Webview.
   Standard VS Code message passing (`acquireVsCodeApi().postMessage`) bridges the UI clicks back to the extension host to trigger `vscode.window.showTextDocument` for interactive file navigation.
   The extension also uses `MetricsHistory` to persist a lightweight snapshot of the metrics securely inside VS Code's `ExtensionContext.workspaceState`.
   This local storage enables the dashboard to render Historical Trend Analysis charts using a locally vendored copy of Chart.js (`assets/vendor/chart.umd.min.js`)
   enforced by a strict per-render cryptographic nonce Content Security Policy (`default-src 'none'; script-src 'nonce-...'`), working 100% offline without external CDN requests or data exfiltration.
   - **Metrics Versioning & Isolation:** The storage architecture guarantees resilience by enforcing a strict schema (`HistorySchemaV1`).
     It implements branch-isolated metrics mapping by reading `.git/HEAD` directly from the filesystem (supporting standard repos, detached HEAD, and linked Git worktrees without spawning shell subprocesses).
     Deduplication logic further compresses the storage footprint by intelligently ignoring consecutive identical snapshots.
6. **Encapsulation:** Internal diagnostics rules (such as `OversizedFeatureRule`, `DuplicatedStepsRule`, etc.) and configuration profiles remain strongly encapsulated.

### BDD Anti-Pattern Detection Engine

The extension implements a dedicated `AntiPatternEngine` that operates asynchronously to decouple heavy workspace analysis from real-time syntax linting. The engine was recently redesigned to use a strongly typed Rule Contract using the Strategy pattern.

1. **Rule Contract (`AntiPatternRule<T>`)**: Every rule implements a standardized contract enforcing separation between objective Correctness errors and subjective heuristics (Reliability, Maintainability, Style).
2. **Dynamic Configuration & Profiles**: Rules define default severities and parameters via `RuleMetadata`. The engine supports Object-based configuration to dynamically scale subjective thresholds (like `maxSteps`) without manual configuration noise.
3. **Event-Driven Execution**: The engine subscribes to `WorkspaceEventBus` and re-evaluates the active graph generation after a 500ms debounce window following file modifications.
4. **Decoupled from Linter**: Both the `GherkinLinter` (which performs concurrent AST syntax checks) and the `AntiPatternEngine` (which analyzes the entire `WorkspaceGraph` for semantic debt) operate asynchronously on decoupled debounce schedules. This separation guarantees that typing remains 100% responsive without blocking the extension host.
5. **Diagnostics & Dashboard Integration**: The engine pushes VS Code `Diagnostic` objects to the Problems view, while also calculating aggregate metrics (Maintainability, Complexity) that power the Gherkin Health Dashboard.

## Linter Engine

The `GherkinLinter` validates `.feature` files in real-time, leveraging the shared AST Repository.

### Batched Invalidation Queue
To protect the Extension Host against catastrophic event spikes (such as a large `git checkout` mutating 500 files at once), the Linter acts as an event sink. Event Bus events (`textDocumentOpened`, `textDocumentChanged`, `diagnosticsConfigChanged`, `stepDefinitionsUpdated`, `stepFileDeleted`, and `suppressionsChanged`) are deduplicated into an `invalidationQueue`.

### Concurrency Limiting
A centralized `flush()` cycle executes after a short debounce window. During flushing, the Linter processes invalidated documents concurrently, but relies on a strict concurrency limiter (e.g., maximum 5 concurrent AST operations) to maintain a low Extension Host CPU profile.

### Correctness-First Global Re-linting
When a global dependency changes (such as `stepDefinitionsUpdated` or `stepFileDeleted`), the Linter intentionally enqueues all currently open `.feature` documents in `vscode.workspace.textDocuments`, prioritizing diagnostic correctness above partial filtering.

### Diagnostic to Code Action Communication
To maintain strict independence between human-readable copy and machine-readable data, Gherkin PowerTools does **not** encode data payloads (like replacement text or parsed step syntax) into the user-facing `Diagnostic.message` or `DiagnosticRelatedInformation`.
Instead, the Linter engine populates an internal `diagnosticRegistry` utilizing a custom `RuleDiagnostic` model.
The `CodeActionProvider` queries this internal registry via the diagnostic reference, ensuring that fixes apply precise, strongly-typed operations.
Furthermore, Code Actions enforce a strict `document.version` validation check before applying an edit, protecting users against applying a stale payload if the document was modified prior to executing the Quick Fix.

### VS Code Integrations
Gherkin PowerTools strictly implements standard VS Code Language Server Protocol interfaces rather than reinventing custom wheels:

- `GherkinFormattingEditProvider` (`DocumentFormattingEditProvider`, `DocumentRangeFormattingEditProvider`, `OnTypeFormattingEditProvider`): Full AST document formatting, safe-unit range formatting, and live on-type table alignment (`|` and `\n`).
- `GherkinDocumentSymbolProvider` (`DocumentSymbolProvider`): Generates Outline View and Breadcrumb nodes.
- `GherkinFoldingRangeProvider` (`FoldingRangeProvider`): Computes AST-backed semantic folding ranges (Features, Rules, Backgrounds, Scenarios, Examples, Data Tables, DocStrings) and consecutive `#` comment blocks across 70+ dialects.
- `GherkinDefinitionProvider` (`DefinitionProvider`): Maps AST step and `@tag`/`@fixture.*` nodes to Python step definitions and `environment.py` hooks/fixtures.
- `GherkinHoverProvider` (`HoverProvider`): Provides rich Markdown tooltips for step definitions, Scenario Outline row previews, and `environment.py` tag blast radius.
- `GherkinInlayHintsProvider` (`InlayHintsProvider`): Displays inline Python parameter names next to matched step arguments.
- `GherkinCompletionProvider` (`CompletionItemProvider`): The hot-path execution engine for context-aware step, `<placeholder>`, and `@tag` / `@fixture.*` autocomplete (triggered on `' '`, `'<'`, and `'@'`).
- `GherkinRenameProvider` (`RenameProvider`): Native workspace-wide step rename (`F2`) with Refactor Preview for high-impact edits.
- `GherkinReferenceProvider` (`ReferenceProvider`): Maps a Gherkin step or a Python decorator to all its native usages across the entire workspace by querying `WorkspaceGraph.currentGeneration.getUsages()`.
- `ImpactCodeLensProvider` (`CodeLensProvider`): Displays Blast Radius and ambiguity CodeLenses directly above Python step definitions.
- **CodeActions & Diagnostics**: Resolves Quick Fixes (creating steps, switching mismatched keywords, fixing structural typos, or suppressing anti-patterns) via `GherkinCodeActionProvider`.

## Code Generation & I/O Hardening

To guarantee data integrity during code generation (such as extracting steps or generating new Python step definitions), Gherkin PowerTools implements a hardened I/O strategy:

1. **Workspace-Aware Destination Resolution**: Rather than hardcoding generation paths (e.g., `features/steps`), the extension queries the internal `ConfigService` for `stepGlobs` to intelligently derive safe target directories based on the project's actual structure, falling back to a QuickPick menu when ambiguity exists.
2. **In-Memory State Prioritization**: When appending code to an existing file, the extension strictly prioritizes `vscode.workspace.textDocuments` over the file system. This ensures that new step definitions are safely appended to the unsaved, in-memory state of the editor, eliminating race conditions where uncommitted changes could be overwritten.
3. **Safe Concurrent Creation**: Code actions utilize `WorkspaceEdit.createFile` with strict `{ overwrite: false, ignoreIfExists: false }` flags. This blocks concurrent file creation collisions if multiple users or processes attempt to bootstrap a step definition file simultaneously.
4. **Graceful Read Fallbacks**: If a target file exists but becomes unreadable (e.g., due to permission changes or remote disconnection), the generator safely aborts with a user warning instead of silently appending boilerplate.

## Real-Time Impact Analysis Engine

Leveraging the `WorkspaceGraph`, the extension provides a real-time Impact Analysis engine (`ImpactAnalyzer`).

### How Impact Analysis Works
1. **Complete Graph Traversal (`calculateImpact` & `calculateFileImpact`)**: `ImpactAnalyzer` runs a cycle-safe BFS over direct usages and transitive shared steps (`context.execute_steps(...)`), propagates Feature and Rule `Background` steps strictly within their enclosing `Feature`/`Rule` scopes,
   resolves exact matching `Scenario Outline` rows (`ExampleNode.rowLines` and `StepNode.outlineRowLinesByDef`), and deduplicates all affected features, scenarios, outline rows, and executable cases (`affectedCases`) across single definitions or multi-file change sets.
2. **Explicit Unsupported Dependencies**: Non-evaluable step definitions (dynamic/malformed/ReDoS/custom matchers), opaque custom types, bounded outline expansions, top-level Python `execute_steps` outside decorators, `environment.py` hooks, parse errors, ambiguous matches,
   and deleted/unindexed files are recorded in `unsupportedDependencies` (`isIncomplete`) instead of being hidden or mislabeled as `Unused`.
3. **Presentation**: `ImpactCodeLensProvider` places interactive CodeLenses directly above Python decorators showing severity, scenario/outline-row counts, ambiguity, or `Impact: Uncertain (Unsupported Matcher)` when static impact is incomplete. Clicking the lens displays affected usages or the explicit incompleteness reason.

## Contextual Feature Discovery

To help users naturally discover advanced capabilities (like formatting, step generation, or the dashboard) without intrusive onboarding popups, the extension implements the **ContextualFeatureDiscoveryService**.

### How Discovery Works
1. **Event-Driven Heuristics:** The service subscribes directly to `vscode.workspace.onDidSaveTextDocument` and `vscode.window.onDidChangeActiveTextEditor` to apply lightweight heuristic checks when a feature would be genuinely helpful.
2. **Heuristic Checks:** Built-in checks (`checkFormatterRule`, `checkGenerateStepRule`, `checkDashboardRule`, `checkCommandCenterRule`) evaluate workspace state, for example firing on save when `>= 3` spacing/indentation diagnostics or `>= 2` undefined-step diagnostics exist.
3. **State Tracking (Dismissals):** To ensure a non-intrusive experience, the service persists the state of recommendations in VS Code's `ExtensionContext.globalState`. If a user dismisses a recommendation or clicks "Don't show again", that specific rule is permanently silenced.
4. **Notification Throttling:** The service prevents repeated prompts once dismissed or triggered, ensuring users are not overwhelmed during fast editing sessions.

## Dynamic UI Contexts

To reduce UI clutter and ensure contextual relevance, Gherkin PowerTools dynamically manages VS Code context keys (e.g., `gherkinPowerTools.isCursorOnStep`) to control the visibility of context menu commands.

### How Dynamic Context Works
1. **Selection Listening:** The extension subscribes to `vscode.window.onDidChangeTextEditorSelection`.
2. **Lightweight Evaluation:** On selection changes, `updateCursorContext()` checks synchronously whether the active line matches a valid Gherkin step pattern.
3. **Context Injection:** The result is injected into VS Code's context using `executeCommand('setContext', ...)`. This drives the `when` clauses in `package.json` to dynamically show or hide commands like **Rename Step** only when applicable, maintaining a clean editor context menu.

## Command Line Interface (CLI) Build Architecture

To bring the Workspace Intelligence Engine into CI/CD environments without duplicating logic or maintaining two separate codebases, Gherkin PowerTools exposes a standalone CLI (`@carlos-camara/gherkin-pt`).

### How the CLI Reuses the Extension Core
1. **Shared Domain Logic:** The CLI directly imports and runs the core services (e.g. `WorkspaceGraph`, `AstRepository`, `Linter`, `Formatter`) that the extension uses.
2. **Build-Time Mocking:** Because the domain logic relies on `vscode` APIs (like `vscode.Uri`, `vscode.Range`, `vscode.Diagnostic`), the CLI cannot run in standard Node.js without a reference to `vscode`. Instead of refactoring the entire codebase to abstract away the `vscode` namespace, the build system (`esbuild.js`) configures an alias to `src/cli/vscode-mock.ts`.
3. **The VS Code Shim & Package Assembly:** During `npm run esbuild` (`esbuild.js`), any `import * as vscode from 'vscode'` in the CLI bundle (`dist/cli.js`) is redirected to `src/cli/vscode-mock.ts`, providing a lightweight pure-Node.js shim for `Uri`, `Position`, `Range`, and diagnostic severities.
   Then `npm run build:cli` (`scripts/build-npm-cli.js`) copies `dist/cli.js` and generates the publishable npm package in `dist-cli/`.
4. **Unified Configuration Layer (`defaults.ts`)**: To guarantee 100% feature parity between the CLI and the VS Code Extension, all default configuration values, schema validations, and precedence hierarchies are strictly centralized in a pure-TypeScript module (`defaults.ts`). This ensures both environments resolve profiles and settings identically without code duplication.
5. **Output Generation & CI Parity:** The CLI loads `.gherkin-powertoolsrc.json` and `.gherkin-pt-suppressions.json` identically to VS Code, translating diagnostics into human-readable tables, raw JSON, **SARIF 2.1.0** (`--format sarif`), or **Markdown** (`--format markdown`), with configurable severity gates (`--fail-on error|warning|info|hint|none`).

## `environment.py` Indexing & Native Behave Config

1. **Environment Index (`src/environmentIndex.ts`):** Lazily discovers and watches `**/environment.py` files, parsing Behave lifecycle hooks (`before_tag`, `after_tag`, `before_scenario`, etc.) and `@fixture` decorators. Powers `@tag` / `@fixture.*` autocompletion, Tag Hover, and `F12` Go to Definition from `.feature` tags straight into `environment.py`.
2. **Native Behave Config Loader (`src/behaveConfig.ts`):** Reads `behave.ini`, `.behaverc`, `setup.cfg` (`[behave]`), and `pyproject.toml` (`[tool.behave]`) following Behave's precedence to automatically augment step discovery paths and enrich the `Diagnose Workspace` report.

## Configuration Loader Architecture

To support seamless configuration across local VS Code, remote development environments (SSH, Dev Containers, WSL), and the standalone CLI, the `ConfigurationService` decouples all file system interactions into a `ConfigurationLoader` interface.

### How Configuration Loading Works
1. **Abstraction:** The core `ConfigurationService` contains pure logic for resolving, merging, and caching configuration profiles. It does not import `fs` or `path`.
2. **VS Code Environment:** When running inside VS Code (`src/extension.ts`), it is injected with `VsCodeConfigurationLoader`. This loader utilizes `vscode.workspace.fs.readFile`, guaranteeing that configurations can be read over the network in remote workspaces without throwing `ENOENT` errors on the extension host.
3. **CLI Environment:** When running via the CLI (`src/cli/index.ts`), it is injected with `NodeConfigurationLoader`. This loader utilizes native `fs.promises` to read configuration files locally from disk.
4. **Resiliency:** Both loaders safely catch missing files or syntax errors in `.gherkin-powertoolsrc.json` and return a fallback state. The service translates these fallback states into non-blocking diagnostics in the problems view instead of crashing the bootstrap sequence.

## Multi-Framework Architecture (Behave & `pytest-bdd`)

To support Python Behave and Python `pytest-bdd` side by side (including mixed multi-root workspaces) without cross-framework state leaks or Behave regressions, `src/frameworks/` isolates framework ownership, static intelligence, trusted collection, and shared identity contracts:

- **Contracts, Registry & Ownership (`src/frameworks/contracts.ts`, `src/frameworks/registry.ts`, `src/frameworks/ownership.ts`, `src/frameworks/identities.ts`)**: Defines framework-independent detection, static analysis, collection, and execution capability contracts alongside deterministic per-project and per-feature ownership resolution (`resolved`, `ambiguous`, `unknown`, `error`), honoring explicit `gherkinPowerTools.framework` overrides before static evidence and separating feature/row identities from collection-local runtime `nodeid`s.
- **Zero-Execution Static `pytest-bdd` Pipeline (`src/frameworks/pytestBddDetection.ts`, `src/frameworks/pytestBddDiscovery.ts`, `src/frameworks/pytestBddBindings.ts`, `src/frameworks/pytestBddStepExtractor.ts`, `src/frameworks/pytestBddStepMatcher.ts`, `src/frameworks/pytestBddVisibility.ts`, `src/frameworks/pytestBddFixtures.ts`)**: Detects `pytest-bdd` statically (safe in Restricted Mode), watches `.feature`, `conftest.py`, Python test/step modules, and pytest config files per root, resolves `@scenario(...)`/`scenarios(...)` bindings and `bdd_features_base_dir`, compiles bounded `literal`/`parsers.parse`/`parsers.cfparse`/`parsers.re` matchers, and models `conftest.py` fixture visibility, shadowing, and `target_fixture` producers without importing workspace Python.
- **Editor, Refactoring & Workspace Analytics (`src/frameworks/pytestBddEditorService.ts`, `src/frameworks/pytestBddRefactoring.ts`, `src/frameworks/pytestBddWorkspaceAnalytics.ts`, `src/frameworks/testExplorerMetadata.ts`)**: Routes Hover, Go to Definition, References, Completion, Diagnostics, clean Python 3 step generation, scoped `F2` renames, Test Explorer metadata, Health Dashboard, Impact Analysis, and CLI/SARIF analysis strictly by resolved project ownership while surfacing explicit `Partial Static Analysis` uncertainty whenever dynamic bindings or custom parsers appear.
- **Trusted Runtime, Collection & Serial Guards (`src/pythonRuntime.ts`, `src/projectConfigResolution.ts`, `src/utils/toolchainMatrix.ts`, `src/frameworks/pytestBddReadiness.ts`, `src/frameworks/pytestBddCollection.ts`, `src/frameworks/pytestBddSelection.ts`, `src/frameworks/pytestExecutionModeGuard.ts`)**: Shares 4-tier Python interpreter resolution, validated `python -m <module>` spawning (`shell: false`), mode-`0o600` temp IPC channels, pinned toolchain matrix evaluation, trusted `pytest --collect-only` collection (`assets/vscode_pytest_bdd_collector.py`), exact BDD `nodeid` selection (excluding ordinary pytest unit tests), and serial-execution guards rejecting `pytest-xdist` and retry/repeat flags.

## Gherkin Execution Inspector Architecture

To deliver live execution observability without duplicating test discovery, test controllers, or runner processes, the **Gherkin Execution Inspector** (`src/executionInspector/`) consumes normalized events through framework-independent `ExecutionAdapter` contracts resolved by `GherkinTestController`.

```mermaid
flowchart TD
    TC["GherkinTestController\n(Single Native TestController)"] -->|"resolve(uri, root)"| REG["ExecutionAdapterRegistry\n(src/executionInspector/adapter.ts)"]
    REG -->|"Behave Root / Fallback"| BA["BehaveExecutionAdapter\n(src/executionInspector/behaveAdapter.ts)"]
    REG -->|"pytest-bdd Root"| PA["PytestBddExecutionAdapter\n(src/executionInspector/pytestBddAdapter.ts)"]
    REG -.->|"Synthetic / Custom"| SA["Custom ExecutionAdapter\n(NormalizedExecutionEvent)"]
    BA -->|"NormalizedExecutionEvent"| TC
    PA -->|"NormalizedExecutionEvent"| TC
    SA -.->|"NormalizedExecutionEvent"| TC
    TC -->|"NormalizedExecutionEvent"| ES["ExecutionResultStore\n(src/executionInspector/store.ts)"]
    ES -->|"Throttled updates"| SB["GherkinExecutionSidebar\n(3 Native TreeDataProviders)"]
    ES -->|"Throttled snapshot"| IP["ExecutionInspectorController\n(Shared WebviewPanel)"]
    SC["SymbolCache"] -.->|"Fallback step lookup"| IP
    IP -.->|"Validated messages\n(Rerun / Debug / Open Source)"| TC
```

### Core Design Principles
1. **Framework-Independent Execution Contracts (`src/executionInspector/adapter.ts`, `defaultAdapters.ts`, `behaveAdapter.ts`, `pytestBddAdapter.ts`, `pytestBddReporter.ts`, `pytestOutcomes.ts`, `models.ts`):** `GherkinTestController` resolves an `ExecutionAdapter` per workspace root and ownership decision via `ExecutionAdapterRegistry`.
   `BehaveExecutionAdapter` (`src/executionInspector/behaveAdapter.ts`) wraps `runBehaveForTestRun`, `BehaveEventNormalizer`, and Behave debug commands (`assets/vscode_behave_formatter.py`).
   `PytestBddExecutionAdapter` (`src/executionInspector/pytestBddAdapter.ts`) launches `python -m pytest` with strictly validated collected BDD `nodeid`s passed after `--`, streams bounded schema-`1` NDJSON events from `assets/vscode_pytest_bdd_reporter.py` through `PytestBddEventNormalizer` (`src/executionInspector/pytestBddReporter.ts`) and `src/executionInspector/pytestOutcomes.ts`, and supports `debugpy` debugging in an isolated debug lifecycle.
   Adapters emit `NormalizedExecutionEvent`s and declare `ExecutionCapabilities`, enabling capability-gated debugging/outline-row actions and mixed multi-root execution partitioning while keeping UI and analytics free of single-framework assumptions.
2. **Deterministic Lifecycle & Idempotent Finalization (`models.ts`, `store.ts`, `testController.ts`):** Explicit legal transition tables (`LEGAL_RUN_TRANSITIONS`, `LEGAL_SCENARIO_TRANSITIONS`, `LEGAL_STEP_TRANSITIONS`) keep every terminal outcome immutable.
   Late errors after cancellation or duplicate/out-of-order events never override the first authoritative status and are captured separately in bounded `lateDiagnostics`.
   Centralized finalization (`finalizeRun`, `finalizeScenarioChildren`, and idempotent native `TestRun` finalization) guarantees zero active child scenarios or steps after any terminal run while distinguishing `skipped`, `not_executed`, and `unknown`.
   Before any async interpreter lookup or spawn begins, `tryReserveExecution` (`src/execution.ts`) synchronously reserves a scoped `(workspaceRoot, canonicalUri, line)` slot and releases it in `finally` on every failure, cancellation, or completion, preventing duplicate runs while preserving multi-root concurrency.
   Cancellation is idempotent across `runBehaveForTestRun`, `debugBehave`, and `GherkinTestController`: owned processes are terminated with platform-appropriate process-tree cleanup (`terminateOwnedProcessTree` via `taskkill /T /F` on Windows and detached process groups `-pid` on POSIX).
   Stream/lifecycle listeners and safety timers are detached upon settlement, and extension teardown invokes `disposeAllActiveExecutions()` alongside `GherkinTestController.dispose()` cancellation so no orphan processes or active runs survive deactivation.
   Startup errors (`ENOENT`, `EACCES`/`EPERM`), formatter import failures (`vscode_behave_formatter`), missing Behave installations, malformed/truncated JSON event frames, and unexpected exits are mapped via `classifySpawnError` and `classifyRunnerOutputFailure` into actionable diagnostics, preserving partial scenario results and never inferring `passed` from missing events.
   Temporary session arguments (`setSessionExecutionArgs`) are isolated in memory by `(workspaceRoot, framework)`, snapshotted synchronously at launch (`snapshotExecutionAdditionalArgs`) so mid-run edits cannot mutate in-flight commands, evicted automatically on workspace folder removal or deactivation, and never persisted to Workspace Settings when secret-like tokens are detected.
   All execution entry points (native Test Explorer, editor commands, and Execution Inspector reruns) share consistent target resolution: `request.exclude` decomposes containers strictly into non-excluded subtrees/leaves and `rerunRun` preserves original exclusions.
   Deleted or edited source targets are re-validated before launch without silently broadening scope, and unsupported debug or outline-row reruns are explicitly gated.
   Concurrent runs are isolated end-to-end by unique `runId`, canonical `workspaceId`, per-run active-step editor decoration ownership, and per-launch debug session correlation tokens (`__gherkinPowerToolsSessionId`).
   Within the same workspace root, `tryReserveExecution` (`hasOverlappingExecution`) blocks exact duplicates and overlapping file-level (`#all`) vs scenario-level (`#line`) runs on the same `.feature` file while allowing disjoint files, disjoint scenario lines, and separate workspace roots (even with identical names) to run concurrently.
   Cross-run scenario comparisons (`getScenarioComparisonKey` and `computeRunComparisonDelta` in `models.ts`) distinguish within-run `id` from structured `(project, framework, canonicalResource, ruleName, scenarioName, exampleGroup, exampleRowValues)` identity so same-named files, multiple `Examples` blocks, 3+ column rows, and line-shift edits never collide.
   Duplicate rows or ambiguous scenario keys are never overwritten or guessed; they are surfaced explicitly via `ambiguousScenarioIds` / `ambiguousMatches` in the Inspector and Markdown summary, while renamed scenarios stay cleanly separated in `unmatchedScenarioIds` / `removedPreviousScenarioIds`.
   Every comparison is classified as `full`, `partial`, or `non_comparable` using recorded run `selection` metadata (`kind`, safe `filterSummary`, `environmentId`), execution mode, and baseline coverage.
   Pass-rate and accumulated-time deltas are computed strictly over unambiguously matched common cases with explicit denominators; `added`, `removed`, `notSelected`, and `unknown` counts are surfaced separately; and wall-clock deltas or misleading percentages are suppressed on partial, different-environment, or zero-baseline runs.
   Scenario Outline results (`buildScenarioOutlineResults` and `buildAllScenarioOutlineResults` in `models.ts`) preserve ordered `Examples` blocks, original column headers, and unescaped cell values (including escaped pipes/backslashes and long values).
   Duplicate rows stay distinct with per-row status, duration, exact row line navigation, and capability-gated row rerun/debug in the Inspector Timeline without introducing a second execution engine.
   Historical runs retain immutable copies of source snapshots (`SourceFileSnapshot` SHA-256 content hashes captured at run start), row columns/values, and step locations (terminal runs reject retroactive `setStepImplementationLocation` mutations).
   When rendering history, `buildInspectorSnapshot` probes live files read-only via `assessHistoricalSourceFreshness` to surface `modified` (stale navigation) or `deleted` (disabled navigation) banners without reconstructing old results from edited files, and labels any missing metadata explicitly as `Unknown`.
   All execution timings carry explicit provenance (`framework`, `observed`, `estimated`, `mixed`, or `unavailable`) validated with `sanitizeDurationMs` and `computeObservedElapsedMs` so negative values, `NaN`, or backward clock skew (`endTime < startTime`) stay `undefined` instead of collapsing to `0ms`.
   Parallel scenario overlap is detected via `hasParallelOverlap` so accumulated scenario durations are never summed as wall-clock time, and every Inspector chart and Markdown summary labels its timing provenance explicitly.
   Execution counters and statistics share a single executable leaf denominator (`getExecutableLeafScenarios`) and canonical status taxonomy (`classifyExecutionStatus`, `computePassRatePercent`, `computeExecutionCounts`).
   Each `Scenario Outline` `Examples` row is counted once and `selected`, `discovered`, and `executed` agree identically across store, sidebar, Overview, Timeline, Failures, breakdowns, and Markdown exports.
   `GherkinTestController` resolves Behave events strictly to executable leaf items without double-counting outline containers and never infers `passed` in native Testing for unrecognized or `unknown` statuses.
   Failure grouping (`buildFailureSignature` and `computeFailureClusters` in `models.ts`) computes deterministic versioned fingerprints (`fp:v1:<hash>`) from reliable exception types, application source frames, and conservatively normalized headlines.
   `normalizeVolatileFailureTokens` normalizes only known volatile tokens (UUIDs, ISO timestamps, hex addresses, and labeled/prefixed dynamic IDs) while preserving HTTP codes and assertion values.
   Raw error records remain preserved locally in memory while secrets and home paths are redacted via `redactSensitiveFailureText` in fingerprints, signatures, and Markdown exports; ambiguous failures without reliable detail are isolated per scenario, and all UI/export labels present clusters explicitly as **similar failures** rather than proven root causes.
   Step performance aggregation (`computeCumulativeStepCosts` and `resolveStepImplementationIdentity`) groups invocations by stable implementation identity (`impl:<canonicalUri>:<line>`, enriched with Behave's `impl_name` / `impl_pattern`) instead of rendered step text so parameterized calls roll up cleanly.
   Each aggregate reports `callCount`, `measuredCount`, `missingDurationCount`, `totalDurationMs`, `averageDurationMs`, `medianDurationMs` (P50), `p95DurationMs`, `maxDurationMs`, `distinctVariantCount`, and `hasParallelOverlap`, while keeping `unresolved` and `ambiguous` steps strictly separated from resolved implementations.
   Selection and navigation state (`ExecutionSelectionState` and `InspectorUiState` in `models.ts`, `store.ts`, and `inspectorPanel.ts`) tracks stable `runId`, `scenarioId`, `exampleId`, and `stepId` identifiers and remembers per-run selections across tab switches, run switches, and panel close/reopen.
   Webview filters (`InspectorUiState`) persist in the panel controller across tab switches and reopen without silently overwriting a filtered-out `scenarioId`, evicted runs fall back gracefully to the latest retained run, and `openSourceUri` blocks deleted files, clamps out-of-range lines, and warns when historical files changed on disk.
   Capability and metadata availability (`computeExecutionAvailability` and `sanitizeExecutionError` in `models.ts`) gates every Inspector view, sidebar item, host action, and Markdown export by declared `ExecutionCapabilities` and actual recorded data.
   Views explicitly distinguish `unsupported`, `unknown`/`unavailable`, genuine `zero`, and `empty` states without fabricating hooks, timings, Timeline axes, Wall-Clock overhead, or expected/actual diffs.
   Reproducibility metadata (`buildExecutionFingerprint` in `models.ts` and `captureExecutionFingerprint` in `fingerprint.ts`) attaches an immutable, strictly allowlisted execution fingerprint (`efp:v1:<16-hex>`) capturing framework/version, safe project name, safe profile ID, and allowlisted selection flags.
   Raw environment variables, secrets, user paths, and arbitrary arguments are excluded unconditionally (`omittedUnsafeArgs`), and unknown fields remain explicitly labeled across Overview, sidebar, and Markdown exports.
3. **Bounded In-Memory State & Global Execution Memory Budget (`src/executionInspector/store.ts`, `core.ts`):** Retains active runs and up to 5 completed runs per session under both per-buffer limits (`maxRunOutputChars` 512 KB, `maxScenarioOutputChars` 64 KB, `maxStepOutputChars` 16 KB, `maxErrorTextChars` 32 KB) and a global aggregate budget.
   The global budget caps aggregate memory (`maxTotalRetainedBytes` 8 MB) and retained records (`maxTotalRetainedRecords` 20,000).
   Under budget pressure, `enforceGlobalMemoryBudget` reclaims memory in deterministic priority order: oldest completed runs are evicted first (updating selection safely), followed by verbose passing logs before failing logs and active runs, never evicting active runs or losing active status/error accuracy.
   Oversized messages and trimmed logs are visibly truncated (`outputTruncated`, `outputOmittedChars`, `error.truncated`), and `getMemoryBudgetSnapshot()` projects live budget/eviction telemetry into `InspectorSnapshot` without persisting logs to disk or transmitting data off-machine.
4. **Modular Webview & Strict Security (`src/executionInspector/inspectorPanel.ts`, `src/executionInspector/webview/`, `src/webview/`):** `inspectorPanel.ts` acts as a thin backwards-compatible facade over dedicated modules (`types.ts`, `messageValidation.ts`, `emptyErrorStates.ts`, `viewModels.ts`, `styles.ts`, `htmlTemplate.ts`, `controller.ts`, `renderers/*`) with zero external UI frameworks.
   Shared theme, accessibility, messaging, security, and state-persistence primitives live in `src/webview/{accessibility,healthDashboardMessaging,messagingPrimitives,security,statePersistence,themeTokens}.ts`.
   Renderer scripts are split by concern (`sharedHelpers.ts`, `overviewView.ts`, `timelineView.ts`, `failuresView.ts`, `outputAndEvents.ts`).
   Enforces a nonce-locked `script-src` CSP (`buildInspectorCsp`), zero inline event handlers (`data-action` delegation checked by `scripts/lint-ts.js` across `src/executionInspector/webview/`), HTML escaping for untrusted output, allowlisted URI schemes (`isAllowedOpenFileUri`), Workspace Trust checks, and versioned typed messaging contracts (`WEBVIEW_PROTOCOL_VERSION = 1`).
   Shared runtime validation primitives (`src/webview/messagingPrimitives.ts`) and discriminated-union validators (`validateInspectorMessage`, `validateInspectorHostMessage`, `validateHealthDashboardMessage` in `src/webview/healthDashboardMessaging.ts`) guard every webview boundary.
   Both the Execution Inspector and Project Health Dashboard enforce command/type allowlists, exact allowed keys, payload byte caps, control-char-free bounded IDs, and disposed-panel guards.
5. **Pure Execution Analytics Services (`src/executionInspector/core.ts`, `src/executionInspector/analytics/`):** Domain primitives (`core.ts`), canonical status vocabulary (`vocabulary.ts`), pytest outcome semantics (`pytestOutcomes.ts`), and deterministic analytics/export services (`analytics/{statistics,grouping,comparison,parameterInsights,reports,index}.ts`) have zero VS Code dependencies and run directly in pure Node (`npm run test:analytics`).
   `models.ts` acts as a thin backwards-compatible barrel re-exporting `./core` and `./analytics` with one canonical implementation (`computeRunAnalytics`, `computeRunDurationMs`, `resolveBaselineRun`, `getComparableRuns`, `findPreviousCompletedRun`, `formatExecutionSummaryMarkdown`, `formatExecutionReportJson`, `formatExecutionReportCsv`).
   `ExecutionResultStore`, `GherkinExecutionSidebar`, `buildInspectorSnapshot`, and report exports all share the exact same baseline resolution and pure calculations without mutating inputs.

## Subsystem Ownership, Identity & Disposal Reference

The table below maps actual `v1.9.0` runtime ownership, identity rules, and teardown boundaries in code:

| Subsystem / Module | Ownership | Identity & Isolation | Teardown / Disposal |
| --- | --- | --- | --- |
| **Activation & Lifecycle** (`src/extension.ts`, `src/activation/lifecycle.ts`) | `ExtensionLifecycle` owns generation token, degraded state, and registered disposables. | Monotonic `generation`; late `register()` after cancel/dispose disposes immediately. | `deactivate()` disposes `ExtensionLifecycle` LIFO plus module-level panels/channels. |
| **Deferred Startup** (`src/bootstrap.ts`, `src/indexingFeedback.ts`) | `DeferredBootstrap` runs essential/optional/dependent startup with safe failed-only retry. | Capability IDs (`watchers`, `symbolCache`, `workspaceGraph`, `featureCache`, `impactCodeLens`). | Linked to `lifecycle.token`; `IndexingFeedbackController` clears timers and status bar. |
| **Event Bus & Files** (`src/eventBus.ts`, `src/fileLifecycle.ts`) | `TypedWorkspaceEventBus` fans out events; `FileLifecycleCoordinator` handles root removal. | Canonical URI via `ResourceIdentity.getCanonicalUriString()` (`src/utils/resourceIdentity.ts`). | `ExtensionLifecycle` disposes Event Bus, watchers, and folder listeners. |
| **Semantic Index & Graph** (`src/ast.ts`, `src/cache.ts`, `src/graph.ts`) | `AstRepository` (50 MB LRU), `SymbolCache`, `FeatureCache`, transactional `WorkspaceGraph`. | Canonical file URI + `StepDefinitionIdentity`; mutations via `graph.executeTransaction()`. | Cleared per removed workspace root and disposed on deactivation. |
| **Multi-Framework & `pytest-bdd`** (`src/frameworks/ownership.ts`, `src/frameworks/pytestBddDiscovery.ts`, `src/frameworks/pytestBddEditorService.ts`) | `PytestBddDiscoveryService` and `PytestBddEditorIntelligenceService` own per-root static bindings, visibility, and fixture caches. | Deepest-root ownership key `(projectRoot, framework)` and `CollectionIdentityMap` without display-name guessing. | Cleared per removed root and disposed via `ExtensionLifecycle`. |
| **Execution & Adapters** (`src/testController.ts`, `src/execution.ts`, `src/pythonRuntime.ts`, `src/executionInspector/adapter.ts`, `src/executionInspector/pytestBddAdapter.ts`) | Single `GherkinTestController` resolves Behave or `pytest-bdd` `ExecutionAdapter` via `ExecutionAdapterRegistry`. | `(workspaceRoot, canonicalUri, line)` slot lock, unique `runId`, `(root, framework)` session args, `0o600` temp IPC channels. | `GherkinTestController.dispose()` cancels runs and disposes registered adapters; `disposeAllActiveExecutions()` cleans processes. |
| **Store & Webviews** (`src/executionInspector/store.ts`, `sidebarProvider.ts`, `src/statistics.ts`) | `ExecutionResultStore` keeps active + 5 completed runs (8 MB / 20k records including index/snapshot/active-event bytes); lazy Inspector. | Multi-root `workspaceId` isolation, scoped state persistence, `protocolVersion = 1` validation. | `store.dispose()`, `ExecutionInspectorController.dispose()`, `disposeProjectHealthDashboard()`. |

### End-to-End Event Flow & Teardown Boundary

```mermaid
flowchart TB
    subgraph Editing["Static Editing & Indexing Pipeline"]
        Files["Workspace .feature & .py Files"] --> Watchers["Discovery Watchers (Behave & pytest-bdd)"]
        Watchers --> Bus["TypedWorkspaceEventBus"]
        Bus --> Caches["AstRepository / SymbolCache / FeatureCache / PytestBddEditorService"]
        Caches --> Graph["Transactional WorkspaceGraph + PytestBddWorkspaceAnalytics"]
        Graph --> Providers["Formatter, Linter, Hover, Def, Completion, CodeLens, Dashboard"]
    end
    subgraph Execution["Framework-Independent Execution Pipeline"]
        TestUI["Native Testing View / Editor Commands"] --> Controller["GherkinTestController"]
        Controller --> Registry["ExecutionAdapterRegistry"]
        Registry --> Adapter["ExecutionAdapter (Behave, pytest-bdd, or Custom)"]
        Adapter -->|"NormalizedExecutionEvent"| Store["ExecutionResultStore (Bounded In-Memory)"]
        Store --> Sidebar["GherkinExecutionSidebar (Lazy)"]
        Store --> Webview["ExecutionInspectorController (Lazy Webview)"]
    end
    Lifecycle["ExtensionLifecycle (Generation Token + LIFO Disposal)"] -.->|"Owns & Disposes"| Editing
    Lifecycle -.->|"Owns & Disposes"| Execution
```
