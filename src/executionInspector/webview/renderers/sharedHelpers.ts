/**
 * Client-side bootstrap state, escaping, formatting, filtering, toolbar,
 * empty-state, outline-table, and SVG icon helpers for the Execution Inspector webview.
 */
export function getSharedHelpersScript(serializedSnapshot: string): string {
    return `(function () {
    const vscode = acquireVsCodeApi();
    const PROTOCOL_VERSION = 1;
    function postToHost(msg) {
        if (!msg || typeof msg !== 'object') { return; }
        vscode.postMessage(Object.assign({ protocolVersion: PROTOCOL_VERSION }, msg));
    }
    let lastLiveAnnouncement = '';
    let lastLiveAnnouncementTs = 0;
    function announcePolite(rawMessage) {
        try {
            const region = document.getElementById('ei-live-region');
            if (!region || typeof rawMessage !== 'string') { return; }
            const normalized = rawMessage.replace(/[\\x00-\\x1F\\x7F]+/g, ' ').replace(/\\s+/g, ' ').trim();
            if (!normalized) { return; }
            const nowTs = Date.now();
            if (normalized === lastLiveAnnouncement && (nowTs - lastLiveAnnouncementTs) < 1000) { return; }
            if ((nowTs - lastLiveAnnouncementTs) < 250) { return; }
            lastLiveAnnouncement = normalized;
            lastLiveAnnouncementTs = nowTs;
            region.textContent = normalized;
        } catch {
            // Live announcements are non-fatal enhancements
        }
    }
    function prefersReducedMotion() {
        try {
            return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
        } catch {
            return false;
        }
    }
    let snapshot = ${serializedSnapshot};

    const initialUi = (snapshot && snapshot.uiState) || {};
    const ui = {
        mapFilter: initialUi.mapFilter || 'all',
        mapSearch: initialUi.mapSearch || '',
        mapTagFilter: initialUi.mapTagFilter || '',
        mapViewMode: initialUi.mapViewMode || 'auto',
        mapSort: initialUi.mapSort || 'default',
        featureSort: initialUi.featureSort || 'default',
        collapsedSections: {
            map: Boolean(initialUi.collapsedSections && initialUi.collapsedSections.map),
            failed: Boolean(initialUi.collapsedSections && initialUi.collapsedSections.failed),
            features: Boolean(initialUi.collapsedSections && initialUi.collapsedSections.features),
            perf: Boolean(initialUi.collapsedSections && initialUi.collapsedSections.perf)
        },
        tagsExpanded: false,
        siblingsExpanded: false,
        mapPage: 1,
        mapPageSize: { list: 20, grid: 200, features: 5 },
        featurePage: 1,
        failedSummaryPage: 1,
        failedSummaryView: initialUi.failedSummaryView || 'auto',
        perfView: initialUi.perfView || 'cumulative',
        timelineSearch: initialUi.timelineSearch || '',
        timelineStatusFilter: initialUi.timelineStatusFilter || 'all',
        timelineSort: initialUi.timelineSort || 'order',
        outlineSearch: initialUi.outlineSearch || '',
        outlineStatusFilter: initialUi.outlineStatusFilter || 'all',
        outlineParamFilter: null,
        outlineInsightParam: '',
        outlineInsightExpanded: false,
        outlinePage: 1,
        outlinePageSize: 50,
        outlineLastKey: null,
        outlineLastAutoSelectionId: null,
        selectedStepId: initialUi.selectedStepId || (snapshot && snapshot.selection && snapshot.selection.stepId) || null,
        failureSearch: initialUi.failureSearch || '',
        failureClusterId: initialUi.failureClusterId || 'all',
        failurePage: 1,
        failurePageSize: 50,
        failureLastAutoSelectionId: null,
        clustersExpanded: false,
        regressionsOnly: Boolean(initialUi.regressionsOnly),
        erroredOnly: false,
        outputScope: initialUi.outputScope || 'run',
        outputSearch: initialUi.outputSearch || '',
        runPickerOpen: false,
        viewportTier: (typeof window !== 'undefined' && typeof window.innerWidth === 'number' && Number.isFinite(window.innerWidth) && window.innerWidth > 0)
            ? (window.innerWidth < 640 ? 'compact' : (window.innerWidth < 960 ? 'medium' : 'wide'))
            : 'wide'
    };
    let lastSyncedUiJson = '';
    function persistUiState() {
        const payload = {
            mapFilter: ui.mapFilter,
            mapSearch: ui.mapSearch,
            mapTagFilter: ui.mapTagFilter,
            mapViewMode: ui.mapViewMode,
            mapSort: ui.mapSort,
            featureSort: ui.featureSort,
            collapsedSections: {
                map: Boolean(ui.collapsedSections && ui.collapsedSections.map),
                failed: Boolean(ui.collapsedSections && ui.collapsedSections.failed),
                features: Boolean(ui.collapsedSections && ui.collapsedSections.features),
                perf: Boolean(ui.collapsedSections && ui.collapsedSections.perf)
            },
            failedSummaryView: ui.failedSummaryView,
            perfView: ui.perfView,
            timelineSearch: ui.timelineSearch,
            timelineStatusFilter: ui.timelineStatusFilter,
            timelineSort: ui.timelineSort,
            outlineSearch: ui.outlineSearch,
            outlineStatusFilter: ui.outlineStatusFilter,
            selectedStepId: ui.selectedStepId,
            failureSearch: ui.failureSearch,
            failureClusterId: ui.failureClusterId,
            regressionsOnly: ui.regressionsOnly,
            outputScope: ui.outputScope,
            outputSearch: ui.outputSearch
        };
        const serialized = JSON.stringify(payload);
        if (serialized !== lastSyncedUiJson) {
            lastSyncedUiJson = serialized;
            postToHost({ type: 'syncUiState', uiState: payload });
        }
    }
    const requestedStepImpls = new Set();
    const requestedScenarioDetails = new Set();
    const requestedRunOutputs = new Set();
    let activeRevision = (snapshot && typeof snapshot.revision === 'number' && Number.isInteger(snapshot.revision) && snapshot.revision >= 1)
        ? snapshot.revision
        : 1;
    let liveClockInterval = null;
    let resizeDebounceTimer = null;
    let lastRenderedTab = null;
    let lastRenderedRunId = null;
    let lastAppliedVersion = 0;
    let lastToolbarHtml = null;
    let lastMainHtml = null;
    let lastOutputHtml = null;

    function computeViewportTier() {
        const w = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : NaN;
        if (!Number.isFinite(w) || w <= 0) {
            return (ui && ui.viewportTier) ? ui.viewportTier : 'wide';
        }
        if (w < 640) { return 'compact'; }
        if (w < 960) { return 'medium'; }
        return 'wide';
    }

    function getOutlineCellMaxChars() {
        if (ui.viewportTier === 'compact') { return 56; }
        if (ui.viewportTier === 'medium') { return 96; }
        return 160;
    }

    function formatBoundedCellText(val, maxChars) {
        const s = val === null || val === undefined ? '' : String(val);
        if (s.length <= maxChars) { return s; }
        const chars = Array.from(s);
        if (chars.length <= maxChars) { return s; }
        return chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd() + '…';
    }

    function formatBoundedTooltip(val) {
        const s = val === null || val === undefined ? '' : String(val);
        if (s.length <= 400) { return s; }
        const chars = Array.from(s);
        if (chars.length <= 400) { return s; }
        return chars.slice(0, 397).join('').trimEnd() + '… (' + chars.length + ' chars)';
    }

    function esc(str) {
        if (str === null || str === undefined) { return ''; }
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;')
            .replace(/\\u0060/g, '&#96;');
    }

    function escAttr(str) {
        if (str === null || str === undefined) { return ''; }
        return esc(String(str).replace(/[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]/g, ''));
    }

    function safeCssToken(str, fallback) {
        if (typeof str === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(str)) {
            return str;
        }
        return fallback || 'unknown';
    }

    function safeNum(val, fallback) {
        return typeof val === 'number' && Number.isFinite(val) ? val : (fallback || 0);
    }

    function safePct(val, min, max) {
        const lo = typeof min === 'number' && Number.isFinite(min) ? min : 0;
        const hi = typeof max === 'number' && Number.isFinite(max) ? max : 100;
        if (typeof val !== 'number' || !Number.isFinite(val)) { return lo; }
        return Math.max(lo, Math.min(hi, val));
    }

    function safeLine(val, fallback) {
        const fb = typeof fallback === 'number' && Number.isFinite(fallback) ? fallback : 1;
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 1) { return fb; }
        return Math.floor(val);
    }

    function isSafeSourceUri(rawUri) {
        if (typeof rawUri !== 'string') { return false; }
        const trimmed = rawUri.trim();
        if (!trimmed || trimmed.length > 2048 || /[\\x00-\\x1F\\x7F]/.test(trimmed)) { return false; }
        if (!/^(?:file|untitled|vscode-remote|vscode-vfs):/i.test(trimmed)) { return false; }
        if (/(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)/.test(trimmed) || /(?:^|[\\\\/]|%2f|%5c)(?:\\.%2e|%2e\\.|%2e%2e)(?:[\\\\/]|%2f|%5c|$)/i.test(trimmed)) {
            return false;
        }
        const lower = trimmed.toLowerCase();
        if (!lower.startsWith('untitled:')) {
            const afterScheme = trimmed.slice(trimmed.indexOf(':') + 1);
            if (!afterScheme || afterScheme === '/' || afterScheme === '//' || afterScheme === '///') {
                return false;
            }
        }
        return true;
    }

    function fmtMs(ms) {
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) { return '—'; }
        if (ms < 1000) { return Math.round(ms) + 'ms'; }
        const s = ms / 1000;
        if (s < 60) { return s.toFixed(2) + 's'; }
        const m = Math.floor(s / 60);
        const rem = Math.round(s % 60);
        return m + 'm ' + rem + 's';
    }

    function statusSymbol(status) {
        const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
        switch (key) {
            case 'passed': return '✓';
            case 'failed': return '✗';
            case 'errored': return '!';
            case 'running':
            case 'starting': return '●';
            case 'pending': return '○';
            case 'skipped': return '–';
            case 'not_executed': return '◦';
            case 'unknown': return '◌';
            case 'cancelled': return '⊘';
            case 'undefined': return '?';
            case 'ambiguous': return '≈';
            default: return '◌';
        }
    }

    function statusLabel(status) {
        const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
        switch (key) {
            case 'all': return 'All';
            case 'passed': return 'Passed';
            case 'failed': return 'Failed';
            case 'errored': return 'Error';
            case 'running': return 'Running';
            case 'starting': return 'Starting';
            case 'pending': return 'Pending';
            case 'skipped': return 'Skipped';
            case 'not_executed': return 'Not Executed';
            case 'unknown': return 'Unknown';
            case 'cancelled': return 'Cancelled';
            case 'undefined': return 'Undefined';
            case 'ambiguous': return 'Ambiguous';
            default: return 'Unknown';
        }
    }

    function runStatusLabel(status) {
        const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
        switch (key) {
            case 'starting': return 'Starting';
            case 'running': return 'Running';
            case 'passed': return 'Passed';
            case 'failed': return 'Failed';
            case 'errored': return 'Process Error';
            case 'cancelled': return 'Cancelled';
            default: return 'Unknown';
        }
    }

    function statusDescription(status) {
        const key = typeof status === 'string' ? status.trim().toLowerCase() : '';
        switch (key) {
            case 'passed': return 'Executed and passed.';
            case 'failed': return 'Executed and failed an assertion or step check.';
            case 'errored': return 'Failed due to an unexpected runtime, lifecycle hook, or parser error.';
            case 'starting': return 'Test runner is initializing.';
            case 'running': return 'Currently executing.';
            case 'pending': return 'Queued to execute in the active run.';
            case 'skipped': return 'Explicitly skipped by a tag filter, lifecycle hook, or runner rule.';
            case 'not_executed': return 'Selected for this run, but never reached before execution ended.';
            case 'unknown': return 'Outcome could not be confirmed by the test runner or status token is unrecognized.';
            case 'cancelled': return 'Stopped before completion after the run was cancelled.';
            case 'undefined': return 'No matching step definition was found for this step.';
            case 'ambiguous': return 'Multiple step definitions matched this step.';
            default: return 'Outcome could not be confirmed by the test runner or status token is unrecognized.';
        }
    }

    function isFail(status) {
        return status === 'failed' || status === 'errored' || status === 'undefined' || status === 'ambiguous';
    }

    function getScenarioFreshness(run, sc) {
        if (!sc) { return null; }
        if (sc.sourceFreshness) { return sc.sourceFreshness; }
        if (run && run.sourceFreshnessByUri && sc.featureUri && Object.prototype.hasOwnProperty.call(run.sourceFreshnessByUri, sc.featureUri)) {
            return run.sourceFreshnessByUri[sc.featureUri];
        }
        return null;
    }

    function formatScenarioTitle(sc) {
        if (!sc || typeof sc !== 'object') { return 'Unnamed Scenario'; }
        const cleanName = typeof sc.scenarioName === 'string'
            ? sc.scenarioName.replace(/[\\x00-\\x1F\\x7F]+/g, ' ').replace(/\\s+/g, ' ').trim()
            : '';
        const baseName = cleanName || 'Unnamed Scenario';
        const cleanExample = typeof sc.exampleLabel === 'string'
            ? sc.exampleLabel.replace(/[\\x00-\\x1F\\x7F]+/g, ' ').replace(/\\s+/g, ' ').trim()
            : '';
        return cleanExample ? (baseName + ' [' + cleanExample + ']') : baseName;
    }

    function shortenErrPaths(line) {
        return String(line || '')
            .replace(/"(?:[A-Za-z]:[\\\\/]|\\/)[^"\\r\\n]*?[\\\\/]([^\\\\/"\\r\\n]+)"/g, '"$1"')
            .replace(/\\b(?:[A-Za-z]:[\\\\/]|\\/)[^\\s:"'\\r\\n]*?[\\\\/]([^\\\\/:\\s"'\\r\\n]+\\.(?:feature|py|ts|js|java|cs))/gi, '$1');
    }

    function cleanErrorText(text) {
        const str = String(text || '').trim();
        if (!str) { return ''; }
        const filtered = str.split(/\\r?\\n/).filter(l => !/^\\s*USING RUNNER:\\s*/i.test(l));
        return filtered.join('\\n').trim() || str;
    }

    function isVisualDiffGuideLine(line) {
        const trimmed = String(line || '').trim();
        return !trimmed || /^(?:\\?\\s*[\\^~+\\-\\s]+|[\\^~+\\-=?|]+(?:\\s+[\\^~+\\-=?|]+)*)$/.test(trimmed);
    }

    function extractErrorHeadline(sc) {
        const failedStep = sc.steps ? sc.steps.find(st => isFail(st.status)) : null;
        const origin = sc.failureOrigin || (sc.error && sc.error.failureOrigin);
        const preferScenarioError = Boolean(
            sc.error &&
            (origin === 'setup' || origin === 'teardown' || origin === 'collection' || !failedStep)
        );
        const err = preferScenarioError ? sc.error : ((failedStep && failedStep.error) || sc.error);
        if (!err) { return 'Execution failed'; }
        const pickFromText = (text) => {
            if (!text) { return null; }
            const lines = String(text)
                .split(/\\r?\\n/)
                .map(l => l.trim())
                .filter(Boolean)
                .filter(l => !/^Step:\\s*/i.test(l) && !/^USING RUNNER:\\s*/i.test(l))
                .filter(l => !isVisualDiffGuideLine(l));
            if (!lines.length) { return null; }
            const parseIdx = lines.findIndex(l => /^ParserError:\\s*Failed to parse\\s+"([^"]+)"/i.test(l));
            if (parseIdx !== -1) {
                const fileMatch = lines[parseIdx].match(/Failed to parse\\s+"([^"]+)"/i);
                const rawFile = fileMatch ? fileMatch[1] : '';
                const baseFile = rawFile.split(/[\\\\/]/).pop() || rawFile;
                const detailLine = lines.slice(parseIdx + 1).find(l => !/^File\\s+"/.test(l) && !/^Traceback\\b/i.test(l));
                if (detailLine) {
                    const lineMatch = detailLine.match(/\\bat\\s+line\\s+(\\d+)\\b/i);
                    const locTag = baseFile ? (lineMatch ? (baseFile + ':' + lineMatch[1]) : baseFile) : '';
                    const compactDetail = detailLine.replace(/^Parser failure\\s+in\\s+\\S+\\s+at\\s+line\\s+\\d+:\\s*/i, 'syntax error near ');
                    return locTag ? ('ParserError: ' + locTag + ' — ' + compactDetail) : ('ParserError: ' + detailLine);
                }
                return baseFile ? ('ParserError: Failed to parse ' + baseFile) : shortenErrPaths(lines[parseIdx]);
            }
            if (lines.some(l => /^Traceback \\(most recent call last\\):/i.test(l))) {
                let lastFrameIdx = -1;
                for (let i = 0; i < lines.length; i++) {
                    if (/^File\\s+"/.test(lines[i]) || /^at\\s+/.test(lines[i])) {
                        lastFrameIdx = i;
                    }
                }
                const tailStart = lastFrameIdx >= 0 ? lastFrameIdx + 1 : 0;
                for (let i = tailStart; i < lines.length; i++) {
                    const line = lines[i];
                    if (/^Traceback \\(most recent call last\\):/i.test(line) || /^File\\s+"/.test(line) || isVisualDiffGuideLine(line)) {
                        continue;
                    }
                    if (/^(?:[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure|Warning|Exit)\\b\\s*(?::|$)|ASSERT FAILED:)/i.test(line)) {
                        const bareHeader = /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure|Warning|Exit)\\s*:\\s*$/i.test(line);
                        if (bareHeader && i + 1 < lines.length && !isVisualDiffGuideLine(lines[i + 1])) {
                            return shortenErrPaths(line + ' ' + lines[i + 1]);
                        }
                        return shortenErrPaths(line);
                    }
                }
                for (let i = lines.length - 1; i >= 0; i--) {
                    const line = lines[i];
                    if (!/^Traceback \\(most recent call last\\):/i.test(line) && !/^File\\s+"/.test(line) && !isVisualDiffGuideLine(line)) {
                        return shortenErrPaths(line);
                    }
                }
            }
            const eBlocks = [];
            let currentEBlock = [];
            for (const line of lines) {
                const match = /^E(?:\\s+(.*))?$/.exec(line);
                if (match) {
                    const content = (match[1] || '').trim();
                    if (content && !isVisualDiffGuideLine(content)) {
                        currentEBlock.push(content);
                    }
                } else if (currentEBlock.length > 0) {
                    eBlocks.push(currentEBlock);
                    currentEBlock = [];
                }
            }
            if (currentEBlock.length > 0) {
                eBlocks.push(currentEBlock);
            }
            if (eBlocks.length > 0) {
                const lastBlock = eBlocks[eBlocks.length - 1];
                if (lastBlock.length > 0) {
                    return shortenErrPaths(lastBlock[0]);
                }
            }
            const nonFrame = lines.find(l => !/^File\\s+"/.test(l) && !/^at\\s+/.test(l) && !/^Traceback\\b/i.test(l));
            return shortenErrPaths(nonFrame || lines[0]);
        };
        const headline = pickFromText(err.message) || pickFromText(err.stackTrace);
        if (!headline) { return err.exceptionType || 'Execution failed'; }
        if (err.exceptionType && !headline.startsWith(err.exceptionType) && !/^ASSERT FAILED:/i.test(headline)) {
            return err.exceptionType + ': ' + headline;
        }
        return headline;
    }

    function formatErrorSnippetHtml(errText, isInfraError) {
        const str = String(errText || '');
        const m = str.match(/^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure)|ASSERT FAILED)\\s*:\\s*(.*)$/);
        if (m) {
            const cls = isInfraError ? 'err-prefix-error' : 'err-prefix-fail';
            return '<span class="' + cls + '">' + esc(m[1]) + ':</span> ' + esc(m[2]);
        }
        return esc(str);
    }

    function getFilteredTimelineScenarios(run) {
        if (!run) { return []; }
        const q = ui.timelineSearch.trim().toLowerCase();
        const filtered = run.scenarios.filter(sc => {
            if (ui.timelineStatusFilter !== 'all') {
                if (ui.timelineStatusFilter === 'failed') {
                    if (!isFail(sc.status)) { return false; }
                } else if (sc.status !== ui.timelineStatusFilter) {
                    return false;
                }
            }
            if (q) {
                const tagsStr = (sc.tags && sc.tags.length) ? (' ' + sc.tags.join(' ')) : '';
                const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + tagsStr).toLowerCase();
                if (!hay.includes(q)) { return false; }
            }
            return true;
        });
        if (ui.timelineSort === 'order') {
            return filtered;
        }
        return filtered.slice().sort((a, b) => {
            if (ui.timelineSort === 'slowest') {
                return (b.durationMs !== undefined ? b.durationMs : -1) - (a.durationMs !== undefined ? a.durationMs : -1);
            }
            if (ui.timelineSort === 'failures') {
                const fDiff = (isFail(a.status) ? 0 : 1) - (isFail(b.status) ? 0 : 1);
                return fDiff !== 0 ? fDiff : ((b.durationMs || -1) - (a.durationMs || -1));
            }
            if (ui.timelineSort === 'name') {
                return formatScenarioTitle(a).localeCompare(formatScenarioTitle(b));
            }
            return 0;
        });
    }

    function pickBestDefaultTimelineScenario(list) {
        if (!list || !list.length) { return null; }
        let best = null;
        let bestDur = -1;
        for (const sc of list) {
            const hasSteps = (sc.steps && sc.steps.length > 0) || (typeof sc.stepCount === 'number' && sc.stepCount > 0);
            if (hasSteps) {
                const dur = typeof sc.durationMs === 'number' ? sc.durationMs : -1;
                if (!best || dur > bestDur) {
                    best = sc;
                    bestDur = dur;
                }
            }
        }
        return best || list[0];
    }

    function getFilteredFailures(run) {
        if (!run) { return []; }
        const allFailed = run.scenarios.filter(s => isFail(s.status));
        const clusters = run.failureClusters || [];
        const regressionIds = new Set((run.comparisonDelta && run.comparisonDelta.regressionScenarioIds) || []);
        const activeCluster = clusters.find(cl => cl.id === ui.failureClusterId);
        const clusterScIds = activeCluster ? new Set(activeCluster.scenarioIds) : null;
        const q = ui.failureSearch.trim().toLowerCase();
        return allFailed.filter(sc => {
            if (ui.regressionsOnly && !regressionIds.has(sc.id)) { return false; }
            if (ui.erroredOnly && sc.status !== 'errored') { return false; }
            if (clusterScIds && !clusterScIds.has(sc.id)) { return false; }
            if (!q) { return true; }
            const failedSt = (sc.steps || []).find(st => isFail(st.status));
            const errText = ((failedSt && failedSt.error && failedSt.error.message) || (sc.error && sc.error.message) || '');
            const tagsStr = (sc.tags && sc.tags.length) ? (' ' + sc.tags.join(' ')) : '';
            const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + tagsStr + ' ' + errText).toLowerCase();
            return hay.includes(q);
        });
    }

    function renderStepMarkup(st) {
        const hookLabel = st.hookKind ? ('Hook: ' + st.hookKind) : 'Hook';
        const hook = st.isHook ? '<span class="meta-pill" style="margin-right:5px;padding:0 6px;font-size:10px;">' + esc(hookLabel) + '</span>' : '';
        const kw = st.keyword ? '<span class="kw">' + esc(st.keyword) + '</span>' : '';
        return hook + kw + esc(st.text);
    }

    function renderStepTextWithKw(stepText) {
        const str = String(stepText || '');
        const m = str.match(/^(Given|When|Then|And|But|Dado|Dada|Dados|Dadas|Cuando|Entonces|Y|E|Pero|Soit|Quand|Alors|Et|Mais|Angenommen|Wenn|Dann|Und|Aber|\\*)\\s+(.*)$/i);
        if (m) {
            return '<span class="kw">' + esc(m[1]) + '</span>' + esc(m[2]);
        }
        return esc(str);
    }

    function fmtPerfMs(ms) {
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) { return '—'; }
        if (ms === 0) { return '<1ms'; }
        return fmtMs(ms);
    }

    function renderPaginationBar(cfg) {
        const minSize = cfg.sizeOptions && cfg.sizeOptions.length ? cfg.sizeOptions[0] : cfg.pageSize;
        if (cfg.totalPages <= 1 && cfg.totalItems <= minSize) {
            return '';
        }
        const pages = [];
        const tp = cfg.totalPages;
        const cp = cfg.page;
        if (tp <= 7) {
            for (let i = 1; i <= tp; i++) { pages.push(i); }
        } else {
            pages.push(1);
            if (cp > 3) { pages.push('...'); }
            const start = Math.max(2, cp - 1);
            const end = Math.min(tp - 1, cp + 1);
            for (let i = start; i <= end; i++) { pages.push(i); }
            if (cp < tp - 2) { pages.push('...'); }
            pages.push(tp);
        }

        const navHtml = tp > 1
            ? '<div class="pagination-nav" role="navigation" aria-label="Pagination">' +
                '<button type="button" class="page-btn" data-action="' + esc(cfg.pageAction) + '" data-page="' + (cp - 1) + '"' + (cp <= 1 ? ' disabled' : '') + ' aria-label="Previous page">' + svgIcon('chevronLeft', 12) + '</button>' +
                pages.map(p => p === '...'
                    ? '<span class="page-ellipsis">…</span>'
                    : '<button type="button" class="page-btn' + (p === cp ? ' active' : '') + '" data-action="' + esc(cfg.pageAction) + '" data-page="' + p + '" aria-current="' + (p === cp ? 'page' : 'false') + '">' + p + '</button>'
                ).join('') +
                '<button type="button" class="page-btn" data-action="' + esc(cfg.pageAction) + '" data-page="' + (cp + 1) + '"' + (cp >= tp ? ' disabled' : '') + ' aria-label="Next page">' + svgIcon('chevronRight', 12) + '</button>' +
              '</div>'
            : '';

        const sizeHtml = cfg.sizeOptions && cfg.sizeAction
            ? '<select class="page-size-select" data-action="' + esc(cfg.sizeAction) + '" data-view="' + esc(cfg.viewKey || '') + '" aria-label="Items per page">' +
                cfg.sizeOptions.map(sz =>
                    '<option value="' + sz + '"' + (cfg.pageSize === sz ? ' selected' : '') + '>' + sz + ' / page</option>'
                ).join('') +
              '</select>'
            : '';

        const rangeLabel = cfg.totalItems > 0
            ? 'Showing ' + (cfg.startIdx + 1) + '–' + cfg.endIdx + ' of ' + cfg.totalItems + (cfg.unitLabel ? ' ' + cfg.unitLabel : '')
            : '';

        return '<div class="pagination-bar">' +
            '<span>' + esc(rangeLabel) + '</span>' +
            navHtml +
            sizeHtml +
        '</div>';
    }

    function getSelectedScenario(run, preferredFailureOnly) {
        if (!run || !run.scenarios.length) { return null; }
        const pool = preferredFailureOnly ? run.scenarios.filter(s => isFail(s.status)) : run.scenarios;
        if (!pool.length) { return null; }
        if (snapshot.selection.scenarioId) {
            const found = pool.find(s => s.id === snapshot.selection.scenarioId);
            if (found) { return found; }
        }
        return pool[0];
    }

    function getOutlineSiblings(run, sc) {
        if (!run || !sc || !sc.isOutlineExample) { return []; }
        const keyMap = run.outlineKeyByScenarioId;
        const targetKey = keyMap && keyMap[sc.id];
        if (targetKey) {
            return run.scenarios.filter(other => other.isOutlineExample && keyMap[other.id] === targetKey);
        }
        return run.scenarios.filter(other =>
            other.isOutlineExample &&
            other.featureId === sc.featureId &&
            (other.ruleName || '') === (sc.ruleName || '') &&
            other.scenarioName === sc.scenarioName
        );
    }

    function timingProvenanceLabel(src) {
        if (src === 'framework') { return 'Framework-measured'; }
        if (src === 'observed') { return 'Observed'; }
        if (src === 'estimated') { return 'Estimated'; }
        if (src === 'mixed') { return 'Mixed timing'; }
        return 'Timing unavailable';
    }

    function outcomeAnnotationLabel(annotation) {
        if (annotation === 'xfail') { return 'XFAIL'; }
        if (annotation === 'xpass') { return 'XPASS'; }
        if (annotation === 'strict_xpass') { return 'Strict XPASS'; }
        if (annotation === 'deselected') { return 'Deselected'; }
        if (annotation === 'interrupted') { return 'Interrupted'; }
        return '';
    }

    function failureOriginLabel(origin, phase) {
        const eff = origin || (phase === 'setup' ? 'setup' : (phase === 'teardown' ? 'teardown' : (phase === 'collection' ? 'collection' : '')));
        if (eff === 'setup') { return 'Setup / Fixture Error'; }
        if (eff === 'teardown') { return 'Teardown Error'; }
        if (eff === 'scenario_body') { return 'Scenario Body Failure'; }
        if (eff === 'collection') { return 'Collection Error'; }
        if (eff === 'process') { return 'Process Error'; }
        if (eff === 'step') { return 'Step Failure'; }
        return '';
    }

    function getActiveOutlineView(run, selected) {
        if (!run || !selected || !selected.isOutlineExample) { return null; }
        const outlineKey = run.outlineKeyByScenarioId && run.outlineKeyByScenarioId[selected.id];
        const view = (outlineKey && run.outlineResultsByKey && run.outlineResultsByKey[outlineKey])
            || (run.outlineResultsByScenarioId && run.outlineResultsByScenarioId[selected.id]);
        if (!view || !view.blocks || view.blocks.length === 0) { return null; }
        const fallbackKey = view.outlineScenarioId || ((view.featureUri || '') + '::' + (view.outlineName || ''));
        return { key: outlineKey || fallbackKey, view };
    }

    function getFilteredOutlineEntries(view, outlineKey, opts) {
        const q = (ui.outlineSearch || '').trim().toLowerCase();
        const stFilter = (opts && opts.skipStatusFilter) ? 'all' : (ui.outlineStatusFilter || 'all');
        const paramFilter = (!opts || !opts.skipParamFilter) && ui.outlineParamFilter && ui.outlineParamFilter.param
            ? ui.outlineParamFilter
            : null;
        const paramFilterExactVal = paramFilter ? String(paramFilter.value ?? '') : '';
        const syntheticBlocks = paramFilter ? new Set() : null;
        const paramColMap = paramFilter ? new Map() : null;
        if (paramFilter) {
            for (let b = 0; b < view.blocks.length; b++) {
                const blk = view.blocks[b];
                if (!blk) { continue; }
                if (isSyntheticOutlineBlock(blk)) {
                    syntheticBlocks.add(blk);
                    continue;
                }
                const cols = Array.isArray(blk.columns) ? blk.columns : [];
                let idx = -1;
                for (let c = 0; c < cols.length; c++) {
                    if (typeof cols[c] === 'string' && cols[c].trim() === paramFilter.param) {
                        idx = c;
                        break;
                    }
                }
                paramColMap.set(blk, idx);
            }
        }
        const entries = [];
        let globalIdx = 0;
        for (let bIdx = 0; bIdx < view.blocks.length; bIdx++) {
            const block = view.blocks[bIdx];
            const rows = block.rows || [];
            for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                const row = rows[rIdx];
                globalIdx++;
                if (stFilter !== 'all') {
                    if (stFilter === 'failed') {
                        if (!isFail(row.status)) { continue; }
                    } else if (row.status !== stFilter) {
                        continue;
                    }
                }
                if (paramFilter) {
                    const read = readOutlineEntryParamValue({ block, row }, paramFilter.param, syntheticBlocks, paramColMap);
                    if (read.state !== 'present' || read.value !== paramFilterExactVal) {
                        continue;
                    }
                }
                if (q) {
                    const rowVals = Array.isArray(row.values) ? row.values.join(' ') : '';
                    const hay = (
                        block.groupName + ' ' +
                        row.status + ' ' +
                        (row.line ? 'L' + row.line : '') + ' ' +
                        rowVals + ' ' +
                        (row.customParameterId || '') + ' ' +
                        (row.bindingName || '')
                    ).toLowerCase();
                    if (!hay.includes(q)) { continue; }
                }
                entries.push({
                    block,
                    blockIdx: bIdx,
                    row,
                    rowIdx: rIdx,
                    globalRowNumber: globalIdx,
                    rowKey: outlineKey + '::b' + bIdx + '::r' + rIdx + '::' + row.scenarioId
                });
            }
        }
        return entries;
    }

    function isSyntheticOutlineBlock(block) {
        const cols = Array.isArray(block && block.columns) ? block.columns : [];
        const rows = Array.isArray(block && block.rows) ? block.rows : [];
        return cols.length === 1 && cols[0] === 'Example' && rows.length > 0 && rows.every(r => Boolean(r && r.hasMissingMetadata));
    }

    function readOutlineEntryParamValue(entry, paramName, syntheticBlocks, blockColIdxMap) {
        if (!entry || !entry.row || (syntheticBlocks ? syntheticBlocks.has(entry.block) : isSyntheticOutlineBlock(entry.block))) {
            return { state: 'missing', value: '' };
        }
        const row = entry.row;
        const rowCols = Array.isArray(row.columns) && row.columns.length > 0 ? row.columns : null;
        const blockCols = Array.isArray(entry.block && entry.block.columns) ? entry.block.columns : [];
        let colIdx = -1;
        if (blockColIdxMap && blockColIdxMap.has(entry.block) && (!rowCols || rowCols.length === blockCols.length)) {
            colIdx = blockColIdxMap.get(entry.block);
        } else {
            const cols = rowCols || blockCols;
            for (let i = 0; i < cols.length; i++) {
                if (typeof cols[i] === 'string' && cols[i].trim() === paramName) {
                    colIdx = i;
                    break;
                }
            }
        }
        if (colIdx < 0) {
            return { state: 'missing', value: '' };
        }
        if (Array.isArray(row.missingColumnIndices) && row.missingColumnIndices.includes(colIdx)) {
            return { state: 'missing', value: '' };
        }
        const vals = Array.isArray(row.values) ? row.values : [];
        if (colIdx >= vals.length || vals[colIdx] === undefined || vals[colIdx] === null) {
            return { state: 'missing', value: '' };
        }
        const s = String(vals[colIdx]);
        if (s.trim().length === 0) {
            return { state: 'empty', value: '' };
        }
        return { state: 'present', value: s };
    }

    function computeClientOutlineParameterInsights(view, filteredEntries, entriesWithoutParamFilter) {
        const blocks = Array.isArray(view && view.blocks) ? view.blocks : [];
        const paramSeen = new Set();
        const availableParameters = [];
        const syntheticBlocks = new Set();
        let unfilteredTotalRows = 0;
        for (let b = 0; b < blocks.length; b++) {
            const blk = blocks[b];
            if (!blk) { continue; }
            const blkRows = Array.isArray(blk.rows) ? blk.rows : [];
            unfilteredTotalRows += blkRows.length;
            if (isSyntheticOutlineBlock(blk)) {
                syntheticBlocks.add(blk);
                continue;
            }
            const cols = Array.isArray(blk.columns) ? blk.columns : [];
            for (let c = 0; c < cols.length; c++) {
                const name = typeof cols[c] === 'string' ? cols[c].trim() : '';
                if (name && !paramSeen.has(name)) {
                    paramSeen.add(name);
                    availableParameters.push(name);
                }
            }
        }

        if (availableParameters.length === 0) {
            const totalRows = filteredEntries.length;
            const isFiltered = totalRows !== unfilteredTotalRows;
            return {
                availableParameters,
                selectedParameter: '',
                totalRows,
                unfilteredTotalRows,
                isFiltered,
                coveredRowCount: 0,
                missingRowCount: totalRows,
                emptyValueRowCount: 0,
                hasSmallSample: totalRows < 3,
                buckets: []
            };
        }

        const buildBlockColIdxMap = (paramName) => {
            const m = new Map();
            for (let b = 0; b < blocks.length; b++) {
                const blk = blocks[b];
                if (!blk || syntheticBlocks.has(blk)) { continue; }
                const cols = Array.isArray(blk.columns) ? blk.columns : [];
                let idx = -1;
                for (let c = 0; c < cols.length; c++) {
                    if (typeof cols[c] === 'string' && cols[c].trim() === paramName) {
                        idx = c;
                        break;
                    }
                }
                m.set(blk, idx);
            }
            return m;
        };

        // Pick default parameter across all rows in the outline so Group by stays stable while filtering
        let selectedParam = (ui.outlineInsightParam && paramSeen.has(ui.outlineInsightParam))
            ? ui.outlineInsightParam
            : '';
        if (!selectedParam) {
            selectedParam = availableParameters[0];
            if (availableParameters.length > 1 && unfilteredTotalRows > 0) {
                for (let p = 0; p < availableParameters.length; p++) {
                    const candidate = availableParameters[p];
                    const candColMap = buildBlockColIdxMap(candidate);
                    const distinct = new Set();
                    for (let b = 0; b < blocks.length && distinct.size <= 1; b++) {
                        const blk = blocks[b];
                        const blkRows = Array.isArray(blk && blk.rows) ? blk.rows : [];
                        for (let rIdx = 0; rIdx < blkRows.length; rIdx++) {
                            const r = readOutlineEntryParamValue({ block: blk, row: blkRows[rIdx] }, candidate, syntheticBlocks, candColMap);
                            if (r.state === 'present') {
                                distinct.add(r.value);
                                if (distinct.size > 1) {
                                    selectedParam = candidate;
                                    break;
                                }
                            }
                        }
                    }
                    if (distinct.size > 1) { break; }
                }
            }
        }

        // When filtering by the currently grouped parameter, keep sibling values visible for 1-click switching
        const activeParamMatchesSelected = Boolean(
            ui.outlineParamFilter &&
            ui.outlineParamFilter.param === selectedParam &&
            Array.isArray(entriesWithoutParamFilter)
        );
        const effectiveEntries = activeParamMatchesSelected ? entriesWithoutParamFilter : filteredEntries;
        const totalRows = effectiveEntries.length;
        const isFiltered = totalRows !== unfilteredTotalRows;

        const selectedColMap = buildBlockColIdxMap(selectedParam);
        const bucketMap = new Map();
        let coveredRowCount = 0;
        let missingRowCount = 0;
        let emptyValueRowCount = 0;

        for (let i = 0; i < totalRows; i++) {
            const entry = effectiveEntries[i];
            const read = readOutlineEntryParamValue(entry, selectedParam, syntheticBlocks, selectedColMap);
            if (read.state !== 'present') {
                missingRowCount++;
                if (read.state === 'empty') { emptyValueRowCount++; }
                continue;
            }
            coveredRowCount++;
            let bucket = bucketMap.get(read.value);
            if (!bucket) {
                bucket = {
                    value: read.value,
                    total: 0,
                    passed: 0,
                    failedTotal: 0,
                    skipped: 0,
                    notExecuted: 0,
                    unknown: 0,
                    cancelled: 0,
                    other: 0
                };
                bucketMap.set(read.value, bucket);
            }
            bucket.total++;
            const st = entry.row && entry.row.status;
            if (st === 'passed') { bucket.passed++; }
            else if (isFail(st)) { bucket.failedTotal++; }
            else if (st === 'skipped') { bucket.skipped++; }
            else if (st === 'not_executed') { bucket.notExecuted++; }
            else if (st === 'cancelled') { bucket.cancelled++; }
            else if (st === 'pending' || st === 'running') { bucket.other++; }
            else { bucket.unknown++; }
        }

        const buckets = Array.from(bucketMap.values())
            .map(b => {
                const executed = b.passed + b.failedTotal;
                const passRatePercent = executed > 0 ? Math.round((b.passed / executed) * 1000) / 10 : null;
                return Object.assign(b, {
                    executed,
                    passRatePercent,
                    isSmallSample: b.total < 3,
                    hasDuplicateValues: b.total > 1
                });
            })
            .sort((a, b) => (b.failedTotal - a.failedTotal) || (b.total - a.total) || a.value.localeCompare(b.value));

        const hasSmallSample = totalRows < 3 || buckets.some(b => b.isSmallSample);
        return {
            availableParameters,
            selectedParameter: selectedParam,
            totalRows,
            unfilteredTotalRows,
            isFiltered,
            coveredRowCount,
            missingRowCount,
            emptyValueRowCount,
            hasSmallSample,
            buckets
        };
    }

    let outlineParamBucketValues = [];

    function renderOutlineParameterInsights(view, filteredEntries, entriesWithoutParamFilter) {
        outlineParamBucketValues = [];
        const insights = computeClientOutlineParameterInsights(view, filteredEntries, entriesWithoutParamFilter);
        if (insights.unfilteredTotalRows === 0) { return ''; }

        if (insights.availableParameters.length === 0) {
            return '<div class="outline-param-insights" role="region" aria-label="Scenario Outline parameter breakdown">' +
                '<div class="outline-param-header">' +
                    '<span class="outline-param-title">Parameter Breakdown</span>' +
                    '<span class="meta-pill">n = ' + insights.totalRows + '</span>' +
                    '<span class="meta-pill delta-warn">' + insights.missingRowCount + ' missing metadata</span>' +
                '</div>' +
                '<div class="outline-param-notice">Structured parameter metadata was not recorded for these Examples rows.</div>' +
            '</div>';
        }

        const maxVisible = ui.outlineInsightExpanded ? 50 : 12;
        const visibleBuckets = insights.buckets.slice(0, maxVisible);
        const hiddenCount = Math.max(0, insights.buckets.length - visibleBuckets.length);
        const activeSearchNorm = (ui.outlineSearch || '').trim().toLowerCase();

        const paramSelectHtml = '<select class="run-select outline-param-select" data-action="outline-param-select" aria-label="Group Examples rows by parameter">' +
            insights.availableParameters.map(p =>
                '<option value="' + escAttr(p) + '"' + (p === insights.selectedParameter ? ' selected' : '') + '>' + esc(formatBoundedCellText(p, 48)) + '</option>'
            ).join('') +
        '</select>';

        const samplePill = insights.isFiltered
            ? '<span class="meta-pill" title="Sample size across currently filtered rows">n = ' + insights.totalRows + ' of ' + insights.unfilteredTotalRows + '</span>'
            : '<span class="meta-pill" title="Sample size across all rows in this Scenario Outline">' + insights.totalRows + ' row' + (insights.totalRows === 1 ? '' : 's') + ' · n = ' + insights.totalRows + '</span>';

        const missingPill = insights.missingRowCount > 0
            ? '<span class="meta-pill delta-warn" title="' + escAttr(insights.missingRowCount + ' row(s) missing a value for ' + insights.selectedParameter + (insights.emptyValueRowCount > 0 ? ' (' + insights.emptyValueRowCount + ' blank)' : '')) + '">' + insights.missingRowCount + ' missing</span>'
            : '';

        const smallSampleBucketCount = insights.buckets.filter(b => b.isSmallSample).length;
        const smallSampleLabel = insights.totalRows < 3
            ? 'Small sample (n < 3)'
            : ('Small sample (n < 3) on ' + smallSampleBucketCount + ' value' + (smallSampleBucketCount === 1 ? '' : 's'));
        const smallSamplePill = (insights.totalRows > 0 && insights.hasSmallSample)
            ? '<span class="meta-pill" title="One or more parameter values appear in fewer than 3 rows; treat counts as descriptive only">' + esc(smallSampleLabel) + '</span>'
            : '';

        const noticeText = insights.totalRows === 0
            ? 'No Examples rows match the active filter.'
            : ('Compare pass/fail rates across ' + insights.selectedParameter + ' values to spot failure patterns — click any card to filter rows (descriptive only, not causal).');

        const chipsHtml = visibleBuckets.length > 0
            ? '<div class="outline-param-grid" role="group" aria-label="' + escAttr('Observed counts by ' + insights.selectedParameter) + '">' +
                visibleBuckets.map((b, bIdx) => {
                    outlineParamBucketValues.push(b.value);
                    const bNorm = b.value.trim().toLowerCase();
                    const isActive = Boolean(
                        (ui.outlineParamFilter &&
                            ui.outlineParamFilter.param === insights.selectedParameter &&
                            ui.outlineParamFilter.value === b.value) ||
                        (!ui.outlineParamFilter && activeSearchNorm && activeSearchNorm === bNorm)
                    );
                    const countBits = [];
                    if (b.failedTotal === b.total && b.total > 0) {
                        countBits.push('<span class="param-stat failed">' + b.failedTotal + ' failed</span>');
                    } else if (b.passed === b.total && b.total > 0) {
                        countBits.push('<span class="param-stat passed">' + b.passed + ' passed</span>');
                    } else {
                        if (b.passed > 0) { countBits.push('<span class="param-stat passed">' + b.passed + ' ' + statusSymbol('passed') + '</span>'); }
                        if (b.failedTotal > 0) { countBits.push('<span class="param-stat failed">' + b.failedTotal + ' ' + statusSymbol('failed') + '</span>'); }
                        if (b.skipped > 0) { countBits.push('<span class="param-stat skipped">' + b.skipped + ' ' + statusSymbol('skipped') + '</span>'); }
                        if (b.notExecuted > 0) { countBits.push('<span class="param-stat skipped">' + b.notExecuted + ' ' + statusSymbol('not_executed') + '</span>'); }
                        if (b.unknown > 0) { countBits.push('<span class="param-stat skipped">' + b.unknown + ' ' + statusSymbol('unknown') + '</span>'); }
                        if (b.cancelled > 0) { countBits.push('<span class="param-stat skipped">' + b.cancelled + ' ' + statusSymbol('cancelled') + '</span>'); }
                        if (b.other > 0) { countBits.push('<span class="param-stat skipped">' + b.other + ' other</span>'); }
                    }
                    const passPctW = b.total > 0 ? Math.round((b.passed / b.total) * 100) : 0;
                    const failPctW = b.total > 0 ? Math.round((b.failedTotal / b.total) * 100) : 0;
                    const rateLabel = b.passRatePercent !== null ? (b.passRatePercent + '% pass') : '0 executed';
                    const rateStr = b.passRatePercent !== null ? (' · ' + b.passRatePercent + '% pass') : '';
                    const chipTitle = formatBoundedTooltip(
                        insights.selectedParameter + ' = ' + b.value +
                        ' (n=' + b.total + ': ' + b.passed + ' passed, ' + b.failedTotal + ' failed' +
                        (b.skipped > 0 ? ', ' + b.skipped + ' skipped' : '') +
                        (b.notExecuted > 0 ? ', ' + b.notExecuted + ' not executed' : '') +
                        (b.unknown > 0 ? ', ' + b.unknown + ' unknown' : '') +
                        (b.cancelled > 0 ? ', ' + b.cancelled + ' cancelled' : '') +
                        rateStr + (b.isSmallSample ? '; small sample' : '') + ')'
                    );
                    const paramValueAttr = b.value.length <= 200
                        ? ('data-param-value="' + escAttr(b.value) + '"')
                        : ('data-param-idx="' + bIdx + '"');
                    return '<button type="button" class="outline-param-chip' + (b.failedTotal > 0 ? ' has-failures' : '') + (isActive ? ' active' : '') + '" ' +
                        'data-action="outline-param-filter-value" data-param-name="' + escAttr(insights.selectedParameter) + '" ' + paramValueAttr + ' ' +
                        'aria-pressed="' + (isActive ? 'true' : 'false') + '" title="' + escAttr(chipTitle) + '">' +
                        '<div class="outline-param-card-top">' +
                            '<span class="outline-param-val">' + esc(formatBoundedCellText(b.value, 36)) + '</span>' +
                            '<span class="outline-param-counts">' + countBits.join('') + '</span>' +
                        '</div>' +
                        '<div class="outline-param-bar" aria-hidden="true">' +
                            (passPctW > 0 ? '<span class="outline-param-bar-seg passed" style="width:' + passPctW + '%"></span>' : '') +
                            (failPctW > 0 ? '<span class="outline-param-bar-seg failed" style="width:' + failPctW + '%"></span>' : '') +
                        '</div>' +
                        '<div class="outline-param-card-meta">' +
                            '<span>' + esc(rateLabel) + '</span>' +
                            '<span class="outline-param-n">n=' + b.total + '</span>' +
                        '</div>' +
                    '</button>';
                }).join('') +
                (hiddenCount > 0 && !ui.outlineInsightExpanded
                    ? '<button type="button" class="outline-param-chip outline-param-more" data-action="toggle-outline-insights-expand">+' + hiddenCount + ' more values</button>'
                    : (ui.outlineInsightExpanded && insights.buckets.length > 12
                        ? '<button type="button" class="outline-param-chip outline-param-more" data-action="toggle-outline-insights-expand">' + (hiddenCount > 0 ? ('Show less (+' + hiddenCount + ' omitted)') : 'Show less') + '</button>'
                        : '')) +
              '</div>'
            : '';

        return '<div class="outline-param-insights" role="region" aria-label="Scenario Outline parameter breakdown">' +
            '<div class="outline-param-header">' +
                '<span class="outline-param-title">Parameter Breakdown</span>' +
                '<span class="outline-param-group-label">Group by</span>' +
                paramSelectHtml +
                samplePill +
                missingPill +
                smallSamplePill +
            '</div>' +
            '<div class="outline-param-notice">' + esc(noticeText) + '</div>' +
            chipsHtml +
        '</div>';
    }

    function renderOutlineResultsCard(run, selected) {
        const activeOutline = getActiveOutlineView(run, selected);
        if (!activeOutline) { return ''; }
        const outlineKey = activeOutline.key;
        const view = activeOutline.view;

        if (ui.outlineLastKey !== outlineKey) {
            ui.outlineLastKey = outlineKey;
            ui.outlinePage = 1;
            ui.outlineLastAutoSelectionId = null;
            ui.outlineInsightParam = '';
            ui.outlineInsightExpanded = false;
            ui.outlineParamFilter = null;
        }

        const filteredEntries = getFilteredOutlineEntries(view, outlineKey);
        const entriesWithoutParamFilter = ui.outlineParamFilter
            ? getFilteredOutlineEntries(view, outlineKey, { skipParamFilter: true })
            : filteredEntries;
        const hasOutlineFilter = Boolean(
            (ui.outlineSearch && ui.outlineSearch.trim()) ||
            (ui.outlineStatusFilter && ui.outlineStatusFilter !== 'all') ||
            (ui.outlineParamFilter && ui.outlineParamFilter.param)
        );
        const pageSize = Math.max(10, Math.min(200, ui.outlinePageSize || 50));
        const totalFiltered = filteredEntries.length;
        const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));

        const selectedFilteredIdx = filteredEntries.findIndex(e => e.row.scenarioId === selected.id);
        const selectedPage = selectedFilteredIdx >= 0 ? (Math.floor(selectedFilteredIdx / pageSize) + 1) : -1;
        if (selectedPage > 0 && ui.outlineLastAutoSelectionId !== selected.id) {
            ui.outlinePage = selectedPage;
            ui.outlineLastAutoSelectionId = selected.id;
        }

        const curPage = Math.max(1, Math.min(totalPages, ui.outlinePage || 1));
        ui.outlinePage = curPage;
        const startIdx = (curPage - 1) * pageSize;
        const pageEntries = filteredEntries.slice(startIdx, startIdx + pageSize);

        const selectedHiddenByOutlineFilter = Boolean(hasOutlineFilter && selectedFilteredIdx === -1);
        const selectedOnOtherPage = Boolean(selectedPage > 0 && selectedPage !== curPage);
        const maxCellChars = getOutlineCellMaxChars();

        // Compute cross-block column width hints, mixed-status visibility, and latency outlier threshold
        const colMaxLen = new Map();
        const allOutlineDurs = [];
        let outlinePassedCount = 0;
        let outlineFailedCount = 0;
        let outlineSkippedCount = 0;
        let outlineOtherCount = 0;
        let outlineHasNotExecuted = false;
        for (const blk of view.blocks) {
            outlinePassedCount += blk.passedCount || 0;
            outlineFailedCount += blk.failedCount || 0;
            outlineSkippedCount += blk.skippedCount || 0;
            outlineOtherCount += blk.otherCount || 0;
            for (let cIdx = 0; cIdx < blk.columns.length; cIdx++) {
                const colName = blk.columns[cIdx];
                const cur = colMaxLen.get(colName) || Math.max(4, colName.length);
                colMaxLen.set(colName, cur);
            }
            for (const r of blk.rows) {
                if (r.status === 'not_executed') { outlineHasNotExecuted = true; }
                if (typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs > 0) {
                    allOutlineDurs.push(r.durationMs);
                }
                for (let cIdx = 0; cIdx < blk.columns.length; cIdx++) {
                    const colName = blk.columns[cIdx];
                    const cellStr = r.values[cIdx] !== undefined ? String(r.values[cIdx]) : '';
                    const boundedLen = Math.min(28, cellStr.length);
                    if (boundedLen > (colMaxLen.get(colName) || 0)) {
                        colMaxLen.set(colName, boundedLen);
                    }
                }
            }
        }
        const statusCategoriesPresent =
            (outlinePassedCount > 0 ? 1 : 0) +
            (outlineFailedCount > 0 ? 1 : 0) +
            (outlineSkippedCount > 0 ? 1 : 0) +
            (outlineOtherCount > 0 ? 1 : 0);
        const hasMixedStatus = statusCategoriesPresent > 1;
        let slowRowThresholdMs = null;
        let outlineMedianDurMs = null;
        if (allOutlineDurs.length >= 3) {
            allOutlineDurs.sort((a, b) => a - b);
            const p50Idx = Math.max(0, Math.min(allOutlineDurs.length - 1, Math.ceil(0.5 * allOutlineDurs.length) - 1));
            outlineMedianDurMs = allOutlineDurs[p50Idx];
            const maxOutlineDur = allOutlineDurs[allOutlineDurs.length - 1];
            const candidateThreshold = Math.max(20, outlineMedianDurMs * 2);
            if (maxOutlineDur >= candidateThreshold) {
                slowRowThresholdMs = candidateThreshold;
            }
        }
        const actionsColWidth = outlineFailedCount > 0 ? 142 : 112;

        const statusScopeEntries = (ui.outlineStatusFilter && ui.outlineStatusFilter !== 'all')
            ? getFilteredOutlineEntries(view, outlineKey, { skipStatusFilter: true })
            : filteredEntries;
        const outlineStatusCounts = {
            all: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            not_executed: 0,
            unknown: 0,
            cancelled: 0,
            pending: 0
        };
        for (const e of statusScopeEntries) {
            const r = e.row;
            outlineStatusCounts.all++;
            if (r.status === 'passed') { outlineStatusCounts.passed++; }
            else if (isFail(r.status)) { outlineStatusCounts.failed++; }
            else if (r.status === 'skipped') { outlineStatusCounts.skipped++; }
            else if (r.status === 'not_executed') { outlineStatusCounts.not_executed++; }
            else if (r.status === 'cancelled') { outlineStatusCounts.cancelled++; }
            else if (r.status === 'pending') { outlineStatusCounts.pending++; }
            else { outlineStatusCounts.unknown++; }
        }
        const visibleOutlineStatuses = ['all', 'passed', 'failed', 'skipped', 'not_executed', 'unknown', 'cancelled', 'pending'].filter(st =>
            st === 'all' || outlineStatusCounts[st] > 0 || ui.outlineStatusFilter === st
        );

        const activeParamPillHtml = (ui.outlineParamFilter && ui.outlineParamFilter.param)
            ? '<button type="button" class="tag-pill tag-chip-btn active" data-action="clear-outline-param-filter" title="Clear parameter filter">' +
                esc(ui.outlineParamFilter.param + ' = ' + formatBoundedCellText(ui.outlineParamFilter.value, 28)) +
                ' <span aria-hidden="true">×</span></button>'
            : '';

        const controlsHtml = (view.totalRows > 10 || hasOutlineFilter || hasMixedStatus)
            ? '<div class="outline-toolbar">' +
                '<div class="outline-toolbar-left">' +
                    '<span class="search-wrap outline-search-wrap">' +
                        '<span class="search-ico">' + svgIcon('search', 12) + '</span>' +
                        '<input class="search-input" type="search" placeholder="Filter rows or cell values..." value="' + esc(ui.outlineSearch) + '" data-action="outline-search" aria-label="Filter Scenario Outline rows"/>' +
                        (ui.outlineSearch
                            ? '<button type="button" class="search-clear-btn" data-action="clear-outline-search" aria-label="Clear table search" title="Clear search">×</button>'
                            : '') +
                    '</span>' +
                    '<select class="run-select" style="min-width:108px;max-width:156px;" data-action="outline-status-filter" aria-label="Filter Examples row status">' +
                        visibleOutlineStatuses.map(st =>
                            '<option value="' + st + '"' + (ui.outlineStatusFilter === st ? ' selected' : '') + '>' + esc(statusLabel(st) + ' (' + outlineStatusCounts[st] + ')') + '</option>'
                        ).join('') +
                    '</select>' +
                    activeParamPillHtml +
                    (hasOutlineFilter ? '<button type="button" class="btn compact" data-action="reset-outline-filters">Clear Filter</button>' : '') +
                '</div>' +
                '<div class="outline-toolbar-right">' +
                    (selectedOnOtherPage
                        ? '<button type="button" class="btn compact" data-action="outline-jump-selected" data-page="' + selectedPage + '" title="Jump to the page containing the selected Examples row">Go to Selected (p. ' + selectedPage + ')</button>'
                        : '') +
                    '<span class="map-count-pill">' + esc(hasOutlineFilter ? (totalFiltered + ' of ' + view.totalRows + ' rows') : (view.totalRows + ' rows')) + '</span>' +
                '</div>' +
              '</div>'
            : '';

        const hiddenSelectionBanner = selectedHiddenByOutlineFilter
            ? '<div class="banner warning" role="status" style="margin-bottom:8px;"><div>Selected row <strong>' + esc(formatScenarioTitle(selected)) + '</strong> is hidden by the table filter. Selection and step timeline remain preserved.</div><button type="button" class="btn compact" data-action="reset-outline-filters">Clear Table Filter</button></div>'
            : '';

        // Group only the current page's bounded rows by Examples block so DOM size stays O(pageSize)
        const groupedPageBlocks = [];
        const groupedByIdx = new Map();
        for (let i = 0; i < pageEntries.length; i++) {
            const entry = pageEntries[i];
            let bucket = groupedByIdx.get(entry.blockIdx);
            if (!bucket) {
                bucket = { block: entry.block, blockIdx: entry.blockIdx, entries: [] };
                groupedByIdx.set(entry.blockIdx, bucket);
                groupedPageBlocks.push(bucket);
            }
            bucket.entries.push({ entry, filteredIndex: startIdx + i });
        }

        const hasSelectedInPage = pageEntries.some(e => e.row.scenarioId === selected.id);
        let rovingAssigned = false;

        const filteredStatsByBlockIdx = new Map();
        if (hasOutlineFilter) {
            for (const fe of filteredEntries) {
                let st = filteredStatsByBlockIdx.get(fe.blockIdx);
                if (!st) {
                    st = { total: 0, passed: 0, failed: 0, skipped: 0, other: 0 };
                    filteredStatsByBlockIdx.set(fe.blockIdx, st);
                }
                st.total++;
                if (fe.row.status === 'passed') { st.passed++; }
                else if (isFail(fe.row.status)) { st.failed++; }
                else if (fe.row.status === 'skipped') { st.skipped++; }
                else { st.other++; }
            }
        }

        const blocksHtml = groupedPageBlocks.length === 0
            ? '<div style="color:var(--ei-muted);font-size:12px;padding:10px 2px;">No Examples rows match the current table filter.</div>'
            : groupedPageBlocks.map(bucket => {
                const block = bucket.block;
                const filteredStats = hasOutlineFilter ? filteredStatsByBlockIdx.get(bucket.blockIdx) : null;
                const blkPassed = filteredStats ? filteredStats.passed : block.passedCount;
                const blkFailed = filteredStats ? filteredStats.failed : block.failedCount;
                const blkSkipped = filteredStats ? filteredStats.skipped : block.skippedCount;
                const blkOther = filteredStats ? filteredStats.other : block.otherCount;
                const blkRowsLabel = (filteredStats && filteredStats.total !== block.rows.length)
                    ? (filteredStats.total + ' of ' + block.rows.length + ' rows')
                    : (block.rows.length + ' row' + (block.rows.length === 1 ? '' : 's'));
                const countsBits = [];
                if (blkPassed > 0) { countsBits.push('<span style="color:var(--ei-passed);">' + blkPassed + ' passed</span>'); }
                if (blkFailed > 0) { countsBits.push('<span style="color:var(--ei-failed);">' + blkFailed + ' failed</span>'); }
                if (blkSkipped > 0) { countsBits.push('<span>' + blkSkipped + ' skipped</span>'); }
                if (blkOther > 0) { countsBits.push('<span>' + blkOther + ' other</span>'); }

                const hasSafeFeatureUri = isSafeSourceUri(view.featureUri);
                const blockLineBtn = (hasSafeFeatureUri && run.capabilities.sourceNavigation && typeof block.groupLine === 'number' && Number.isFinite(block.groupLine))
                    ? '<button type="button" class="btn compact outline-block-line-btn" data-action="open-source" data-uri="' + escAttr(view.featureUri) + '" data-line="' + safeLine(block.groupLine, 1) + '" title="Open Examples block in feature file">' + svgIcon('file', 11) + '<span>L' + safeLine(block.groupLine, 1) + '</span></button>'
                    : '';

                const colWeights = block.columns.map(col => Math.max(6, (colMaxLen.get(col) || col.length) + 3));
                const totalColWeight = colWeights.reduce((acc, w) => acc + w, 0) || 1;
                const colgroupHtml = '<colgroup>' +
                    '<col style="width:94px"/>' +
                    '<col style="width:106px"/>' +
                    colWeights.map(w => '<col style="width:' + ((w / totalColWeight) * 62).toFixed(1) + '%"/>').join('') +
                    '<col style="width:86px"/>' +
                    '<col style="width:' + actionsColWidth + 'px"/>' +
                '</colgroup>';
                const headerColsHtml = block.columns.map(col => '<th scope="col">' + esc(col) + '</th>').join('');
                const colCount = block.columns.length + 4;
                const rowsHtml = bucket.entries.map(({ entry, filteredIndex }) => {
                    const row = entry.row;
                    const isSel = row.scenarioId === selected.id;
                    let isTabStop = false;
                    if (isSel) {
                        isTabStop = true;
                        rovingAssigned = true;
                    } else if (!hasSelectedInPage && !rovingAssigned) {
                        isTabStop = true;
                        rovingAssigned = true;
                    }
                    const cellsHtml = block.columns.map((_, colIdx) => {
                        const rawVal = row.values[colIdx] !== undefined ? String(row.values[colIdx]) : '';
                        const isEmptyCell = rawVal === '' && !(row.missingColumnIndices && row.missingColumnIndices.includes(colIdx));
                        const displayVal = isEmptyCell ? '(empty)' : formatBoundedCellText(rawVal, maxCellChars);
                        const titleVal = isEmptyCell ? 'Empty cell value' : formatBoundedTooltip(rawVal);
                        return '<td><span class="outline-cell-val"' + (isEmptyCell ? ' style="color:var(--ei-muted);font-style:italic;"' : '') + ' title="' + escAttr(titleVal) + '">' + esc(displayVal) + '</span></td>';
                    }).join('');
                    const safeRowLine = safeLine(row.line, 1);
                    const rowCanNav = Boolean(row.canNavigate && hasSafeFeatureUri);
                    const navTitle = row.sourceFreshness && row.sourceFreshness.state === 'deleted'
                        ? 'Source file was deleted after this execution'
                        : (row.sourceFreshness && row.sourceFreshness.state === 'modified'
                            ? ('Source file edited since this run — recorded line ' + safeRowLine + ' may be stale')
                            : (rowCanNav
                                ? ('Open exact Examples row (line ' + safeRowLine + ')')
                                : 'Source navigation unavailable for this row'));
                    const rerunTitle = row.canRerun
                        ? 'Rerun this Examples row via TestController'
                        : (!snapshot.isWorkspaceTrusted
                            ? 'Disabled in untrusted workspace'
                            : (run.isActive
                                ? 'Unavailable while run is active'
                                : (!run.capabilities.outlineExampleGranularity
                                    ? 'Row-level rerun unsupported by framework'
                                    : 'Source file unavailable')));
                    const debugTitle = row.canDebug
                        ? 'Debug this Examples row'
                        : (!run.capabilities.debugging ? 'Debugging unsupported by framework' : rerunTitle);
                    const rowFailed = isFail(row.status);
                    const isSlowRow = Boolean(
                        slowRowThresholdMs !== null &&
                        typeof row.durationMs === 'number' &&
                        Number.isFinite(row.durationMs) &&
                        row.durationMs >= slowRowThresholdMs
                    );
                    const durTitleAttr = isSlowRow && outlineMedianDurMs !== null
                        ? (' title="' + escAttr('Slower than outline median (' + fmtMs(outlineMedianDurMs) + ')') + '"')
                        : '';
                    const rowAnnLabel = outcomeAnnotationLabel(row.outcomeAnnotation);
                    const rowVariantBadge = row.customParameterId
                        ? '<span class="meta-pill" style="padding:0 5px;font-size:9.5px;margin-left:4px;" title="' + escAttr(row.runtimeNodeId || row.customParameterId) + '">[' + esc(formatBoundedCellText(row.customParameterId, 24)) + ']</span>'
                        : (row.bindingName && view.hasMultipleBindings
                            ? '<span class="meta-pill" style="padding:0 5px;font-size:9.5px;margin-left:4px;" title="' + escAttr(row.runtimeNodeId || row.bindingName) + '">' + esc(formatBoundedCellText(row.bindingName, 24)) + '</span>'
                            : '');
                    const rowBindingSub = (row.customParameterId && row.bindingName && view.hasMultipleBindings)
                        ? '<div style="font-size:10px;color:var(--ei-muted);margin-top:2px;">' + esc(formatBoundedCellText(row.bindingName, 32)) + '</div>'
                        : '';
                    return '<tr class="outline-row' + (isSel ? ' selected' : '') + (rowFailed ? ' is-failed' : '') + '" role="row" tabindex="' + (isTabStop ? '0' : '-1') + '" ' +
                        'data-action="open-timeline-scenario" data-outline-nav-row="1" data-row-key="' + escAttr(entry.rowKey) + '" ' +
                        'data-scenario-id="' + escAttr(row.scenarioId) + '" data-outline-index="' + filteredIndex + '" ' +
                        'aria-rowindex="' + (filteredIndex + 2) + '" aria-selected="' + (isSel ? 'true' : 'false') + '">' +
                        '<td><button type="button" class="outline-row-idx-btn" data-action="open-timeline-scenario" data-scenario-id="' + escAttr(row.scenarioId) + '" title="' + escAttr('Inspect step timeline for row #' + (entry.rowIdx + 1) + (row.runtimeNodeId ? ' (' + row.runtimeNodeId + ')' : '')) + '">#' + (entry.rowIdx + 1) + (typeof row.line === 'number' && Number.isFinite(row.line) && row.line > 0 ? ' · L' + safeRowLine : '') + '</button>' + rowBindingSub + '</td>' +
                        '<td><span class="meta-pill status-' + safeCssToken(row.status) + '" style="padding:1px 7px;font-size:11px;">' + statusSymbol(row.status) + ' ' + esc(statusLabel(row.status)) + '</span>' +
                            (rowAnnLabel ? ' <span class="meta-pill" style="padding:0 5px;font-size:9.5px;">' + esc(rowAnnLabel) + '</span>' : '') +
                            rowVariantBadge +
                        '</td>' +
                        cellsHtml +
                        '<td class="outline-dur' + (isSlowRow ? ' is-slow' : '') + '"' + durTitleAttr + '>' + esc(fmtPerfMs(row.durationMs)) + '</td>' +
                        '<td class="outline-actions-cell"><div class="outline-row-actions">' +
                            (rowFailed
                                ? '<button type="button" class="btn compact danger" data-action="open-failure-scenario" data-scenario-id="' + escAttr(row.scenarioId) + '" title="Inspect failure details" aria-label="' + escAttr('Inspect failure for row #' + (entry.rowIdx + 1)) + '">' + svgIcon('alert', 11) + '</button>'
                                : '') +
                            '<button type="button" class="btn compact" data-action="open-source"' + (rowCanNav ? ' data-uri="' + escAttr(view.featureUri) + '" data-line="' + safeRowLine + '"' : ' disabled') + ' title="' + escAttr(navTitle) + '" aria-label="' + escAttr('Open source for row #' + (entry.rowIdx + 1) + ': ' + navTitle) + '">' + svgIcon('file', 11) + '</button>' +
                            '<button type="button" class="btn compact" data-action="rerun-scenario" data-run-id="' + escAttr(run.id) + '" data-scenario-id="' + escAttr(row.scenarioId) + '"' + (row.canRerun ? '' : ' disabled') + ' title="' + escAttr(rerunTitle) + '" aria-label="' + escAttr('Rerun row #' + (entry.rowIdx + 1) + ': ' + rerunTitle) + '">' + svgIcon('play', 10) + '</button>' +
                            '<button type="button" class="btn compact" data-action="debug-scenario" data-run-id="' + escAttr(run.id) + '" data-scenario-id="' + escAttr(row.scenarioId) + '"' + (row.canDebug ? '' : ' disabled') + ' title="' + escAttr(debugTitle) + '" aria-label="' + escAttr('Debug row #' + (entry.rowIdx + 1) + ': ' + debugTitle) + '">' + svgIcon('bug', 11) + '</button>' +
                        '</div></td>' +
                    '</tr>';
                }).join('');

                return '<div class="outline-block" data-block-index="' + bucket.blockIdx + '" aria-label="' + esc(block.groupName) + '">' +
                    '<div class="outline-block-header">' +
                        '<span class="outline-block-title">' + esc(block.groupName) + ' <span style="font-weight:400;color:var(--ei-muted);">(' + esc(blkRowsLabel) + ')</span></span>' +
                        '<span class="outline-block-meta">' + countsBits.join(' · ') + blockLineBtn + '</span>' +
                    '</div>' +
                    '<div class="outline-table-wrap" tabindex="0" role="region" aria-label="' + escAttr('Scrollable table: ' + block.groupName) + '">' +
                        '<table class="outline-table" role="grid" aria-label="' + escAttr('Scenario Outline Results: ' + block.groupName) + '" aria-rowcount="' + (totalFiltered + 1) + '" aria-colcount="' + colCount + '">' +
                            colgroupHtml +
                            '<thead><tr role="row" aria-rowindex="1"><th scope="col">Row</th><th scope="col">Status</th>' + headerColsHtml + '<th scope="col" class="outline-col-dur">Duration</th><th scope="col" class="outline-col-actions">Actions</th></tr></thead>' +
                            '<tbody>' + rowsHtml + '</tbody>' +
                        '</table>' +
                    '</div>' +
                '</div>';
            }).join('');

        const outlinePaginationHtml = renderPaginationBar({
            page: curPage,
            totalPages,
            startIdx,
            endIdx: startIdx + pageEntries.length,
            totalItems: totalFiltered,
            unitLabel: 'rows',
            pageAction: 'outline-page',
            sizeAction: 'outline-page-size',
            viewKey: 'outline',
            pageSize,
            sizeOptions: [25, 50, 100, 200]
        });

        const parameterInsightsHtml = renderOutlineParameterInsights(view, filteredEntries, entriesWithoutParamFilter);

        return '<section class="section-card outline-results-card" aria-label="Scenario Outline Results">' +
            '<div class="section-header" style="margin-bottom:8px;">' +
                '<h3 class="section-title">Scenario Outline Results <span style="font-weight:400;color:var(--ei-muted);">(' + view.totalRows + ' row' + (view.totalRows === 1 ? '' : 's') + ' · ' + view.blocks.length + ' Examples block' + (view.blocks.length === 1 ? '' : 's') + ')</span></h3>' +
                (view.isPartialSelection
                    ? '<span class="meta-pill delta-warn" title="' + escAttr(outlineHasNotExecuted ? 'Only a subset of rows was selected for this run' : 'This run executed a partial selection of the workspace; all recorded rows for this Scenario Outline are shown below') + '">Partial selection</span>'
                    : '<span style="font-size:11.5px;color:var(--ei-muted);">Select a row (or use ↑/↓/PageUp/PageDown/Home/End)</span>') +
            '</div>' +
            controlsHtml +
            parameterInsightsHtml +
            hiddenSelectionBanner +
            blocksHtml +
            outlinePaginationHtml +
        '</section>';
    }

    function renderSiblingStrip(run, sc, targetTab) {
        const siblings = getOutlineSiblings(run, sc);
        if (siblings.length <= 1) { return ''; }
        const failedSiblings = siblings.filter(s => isFail(s.status));
        const orderedSiblings = targetTab === 'failures' && failedSiblings.length > 0
            ? failedSiblings.concat(siblings.filter(s => !isFail(s.status)))
            : siblings;
        const maxInline = ui.siblingsExpanded
            ? Math.min(orderedSiblings.length, 100)
            : (orderedSiblings.length <= 11 ? orderedSiblings.length : 10);
        let visible = orderedSiblings.slice(0, maxInline);
        if (!visible.some(s => s.id === sc.id)) {
            visible = visible.slice(0, maxInline - 1).concat([sc]);
        }
        const hiddenCount = Math.max(0, orderedSiblings.length - visible.length);
        const stripSummary = failedSiblings.length > 0
            ? ('Outline Examples (' + siblings.length + ' · ' + failedSiblings.length + ' failed):')
            : ('Outline Examples (' + siblings.length + '):');
        return '<div class="sibling-strip" role="region" aria-label="Scenario Outline examples">' +
            '<span style="font-size:11px;color:var(--ei-muted);margin-right:4px;">' + esc(stripSummary) + '</span>' +
            visible.map(sib =>
                '<button type="button" class="sibling-pill ' + safeCssToken(sib.status) + (sib.id === sc.id ? ' active' : '') + '" ' +
                    'data-action="' + (targetTab === 'failures' && isFail(sib.status) ? 'open-failure-scenario' : 'open-timeline-scenario') + '" ' +
                    'data-scenario-id="' + escAttr(sib.id) + '" title="' + escAttr(formatScenarioTitle(sib) + ' · ' + statusLabel(sib.status)) + '">' +
                    statusSymbol(sib.status) + ' ' + esc(formatBoundedCellText(sib.exampleLabel || 'Row', 48)) +
                '</button>'
            ).join('') +
            (hiddenCount > 0 && !ui.siblingsExpanded
                ? '<button type="button" class="sibling-pill" data-action="toggle-siblings-expand">+' + hiddenCount + ' more</button>'
                : (ui.siblingsExpanded && hiddenCount > 0
                    ? '<span style="font-size:11px;color:var(--ei-muted);margin-left:4px;">+' + hiddenCount + ' more in Scenario Outline Results table</span><button type="button" class="sibling-pill" data-action="toggle-siblings-expand">Show less</button>'
                    : (siblings.length > 11 ? '<button type="button" class="sibling-pill" data-action="toggle-siblings-expand">Show less</button>' : ''))) +
        '</div>';
    }

    function svgIcon(name, size) {
        const s = typeof size === 'number' && Number.isFinite(size) && size > 0 ? Math.round(size) : 13;
        const paths = {
            pulse: '<path d="M3 13H7.5L10 6.5L13.5 17.5L16 11L18 13H21"/>',
            refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>',
            copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
            check: '<polyline points="20 6 9 17 4 12"/>',
            terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
            beaker: '<path d="M9 3h6M10 3v5.5L5.2 17.8A2 2 0 0 0 7 20.5h10a2 2 0 0 0 1.8-2.7L14 8.5V3"/>',
            search: '<circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/>',
            play: '<polygon points="6 4 20 12 6 20 6 4"/>',
            bug: '<rect x="7" y="8" width="10" height="11" rx="5"/><path d="M9 8V6a3 3 0 0 1 6 0v2M4 13h3M17 13h3M5 9l2.5 1.5M19 9l-2.5 1.5M5 18l2.5-1.5M19 18l-2.5-1.5"/>',
            file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
            code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
            alert: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
            chevronLeft: '<polyline points="15 18 9 12 15 6"/>',
            chevronRight: '<polyline points="9 18 15 12 9 6"/>',
            chevronDown: '<polyline points="6 9 12 15 18 9"/>',
            clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>',
            zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
            activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
            info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'
        };
        const body = paths[name] || '';
        return '<span class="ico" aria-hidden="true"><svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg></span>';
    }

    const copiedBtnSavedNodes = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
    const copiedBtnTimers = typeof WeakMap !== 'undefined' ? new WeakMap() : null;

    function flashCopiedButton(btn) {
        if (!btn) { return; }
        if (copiedBtnTimers && copiedBtnTimers.has(btn)) {
            clearTimeout(copiedBtnTimers.get(btn));
        }
        const canCloneNodes = Boolean(
            copiedBtnSavedNodes &&
            btn.childNodes &&
            typeof btn.replaceChildren === 'function'
        );
        if (canCloneNodes && !copiedBtnSavedNodes.has(btn)) {
            copiedBtnSavedNodes.set(btn, Array.from(btn.childNodes).map(n => n.cloneNode(true)));
        }
        const fallbackText = !canCloneNodes ? (btn.textContent || '') : '';
        btn.classList.add('copied');
        if (typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof btn.replaceChildren === 'function') {
            const labelSpan = document.createElement('span');
            labelSpan.textContent = 'Copied';
            btn.replaceChildren(labelSpan);
        } else {
            btn.textContent = 'Copied';
        }
        const timer = setTimeout(() => {
            btn.classList.remove('copied');
            if (canCloneNodes && copiedBtnSavedNodes.has(btn)) {
                const saved = copiedBtnSavedNodes.get(btn);
                btn.replaceChildren(...saved.map(n => n.cloneNode(true)));
            } else {
                btn.textContent = fallbackText;
            }
            if (copiedBtnTimers) {
                copiedBtnTimers.delete(btn);
            }
        }, 1500);
        if (copiedBtnTimers) {
            copiedBtnTimers.set(btn, timer);
        }
    }

    function formatProcessErrorHeadline(raw) {
        if (typeof raw !== 'string') { return ''; }
        const lines = raw.split(/\\r?\\n/).map(l => l.trim()).filter(Boolean);
        if (lines.length === 0) { return ''; }
        const shortenPath = (s) => s
            .replace(/"(?:[A-Za-z]:[\\\\/]|\\/)[^"\\r\\n]*?[\\\\/]([^\\\\/"\\r\\n]+)"/g, '"$1"')
            .replace(/(?:[A-Za-z]:[\\\\/]|\\/)[^\\s:"'\\r\\n]*?[\\\\/]([^\\\\/:\\s"'\\r\\n]+\\.(?:feature|py|ts|js))/gi, '$1');
        const first = shortenPath(lines[0]);
        if (first.endsWith(':') && lines.length > 1) {
            const detail = lines.slice(1).find(l => !/^USING RUNNER:/i.test(l)) || lines[1];
            const combined = first + ' ' + shortenPath(detail);
            return formatBoundedCellText(combined.replace(/:+$/, ''), 180);
        }
        return formatBoundedCellText(first.replace(/:+$/, ''), 180);
    }

    function renderUnifiedToolbar(run) {
        const runs = snapshot.runs || [];
        const activeTab = snapshot.selection.tab || 'overview';
        const failCount = run ? run.counts.failedTotal : 0;

        const tabDef = [
            { id: 'overview', label: 'Overview', badge: run ? String(run.counts.total) : '', title: run ? (run.counts.discovered !== run.counts.selected ? ('Overview: ' + run.counts.discovered + ' discovered / ' + run.counts.selected + ' selected') : ('Overview: ' + run.counts.total + ' executable cases')) : '' },
            { id: 'timeline', label: 'Timeline', badge: run ? String(run.counts.discovered) : '', title: run ? ('Timeline: ' + run.counts.discovered + ' recorded scenario' + (run.counts.discovered === 1 ? '' : 's')) : '' },
            { id: 'failures', label: 'Failures', badge: String(failCount), isFail: failCount > 0, title: 'Failures: ' + failCount + ' failed or errored' }
        ];

        let statusPill = '';
        if (run) {
            const statusText = runStatusLabel(run.status);
            const statusInner = (run.isActive ? '<span class="live-dot" aria-hidden="true"></span>' : statusSymbol(run.status)) + ' ' + esc(statusText);
            if (run.status === 'errored' || run.status === 'failed') {
                const erroredCount = run.counts && typeof run.counts.errored === 'number' ? run.counts.errored : 0;
                const procMsg = formatProcessErrorHeadline(run.processError && run.processError.message);
                const hasSpecificProcMsg = Boolean(procMsg && !/^Execution process failed without diagnostic output\.?$/i.test(procMsg));
                let targetAction;
                let statusTooltip;
                if (run.status === 'errored') {
                    if (erroredCount > 0) {
                        targetAction = ' data-action="open-process-errors"';
                        const toggleHint = activeTab === 'failures' && ui.erroredOnly
                            ? 'Click to show all failures'
                            : 'Click to filter process/parser errors in Failures';
                        statusTooltip = hasSpecificProcMsg
                            ? ('Process Error: ' + formatBoundedTooltip(procMsg) + ' — ' + toggleHint)
                            : ('Process Error: ' + erroredCount + ' scenario' + (erroredCount === 1 ? '' : 's') + ' hit a runner, parser, or hook error outside normal step assertions — ' + toggleHint);
                    } else {
                        targetAction = ' data-action="toggle-output"';
                        statusTooltip = hasSpecificProcMsg
                            ? ('Process Error: ' + formatBoundedTooltip(procMsg) + ' — Click to toggle Execution Output')
                            : 'Process Error: Test runner process exited with an error before completing scenarios — Click to toggle Execution Output';
                    }
                } else {
                    const openFailures = failCount > 0 && activeTab !== 'failures';
                    targetAction = openFailures ? ' data-action="select-tab" data-tab="failures"' : ' data-action="toggle-output"';
                    const targetHint = openFailures ? 'Click to inspect in Failures' : 'Click to toggle Execution Output';
                    statusTooltip = 'Failed: ' + failCount + ' failed scenario' + (failCount === 1 ? '' : 's') + ' — ' + targetHint;
                }
                statusPill = '<button type="button" class="meta-pill clickable status-' + safeCssToken(run.status) + '"' + targetAction + ' title="' + escAttr(statusTooltip) + '" aria-label="' + escAttr(statusTooltip) + '">' + statusInner + '</button>';
            } else {
                statusPill = '<span class="meta-pill status-' + safeCssToken(run.status) + '" role="status" title="' + escAttr('Execution status: ' + statusText) + '" aria-label="Execution status: ' + escAttr(statusText) + '">' + statusInner + '</span>';
            }
        }

        const outPressed = snapshot.selection.showOutput ? 'true' : 'false';

        let pickerHtml = '<span style="font-weight:600;font-size:13px;letter-spacing:-0.01em;">Execution Inspector</span>';
        if (runs.length > 0 && run) {
            const safeActiveRunName = (typeof run.name === 'string' && run.name.trim()) ? run.name.trim() : ('Run #' + run.sequenceNumber);
            const triggerTitle = formatBoundedTooltip('Run #' + run.sequenceNumber + ' · ' + safeActiveRunName + ' (' + runStatusLabel(run.status) + ' · ' + new Date(run.startTime).toLocaleTimeString() + ')');
            const menuItemsHtml = ui.runPickerOpen
                ? '<div id="run-picker-listbox" class="run-picker-menu" role="listbox" aria-label="Execution history">' +
                    runs.map((r, idx) => {
                        const isSel = r.id === run.id;
                        const rFail = r.counts.failedTotal;
                        const badgeText = r.isActive ? 'Live' : (idx === 0 ? 'Latest' : 'History');
                        const badgeCls = r.isActive ? 'status-running' : (idx === 0 ? '' : 'historical');
                        const safeItemRunName = (typeof r.name === 'string' && r.name.trim()) ? r.name.trim() : ('Run #' + r.sequenceNumber);
                        return '<button type="button" role="option" tabindex="' + (isSel ? '0' : '-1') + '" aria-selected="' + (isSel ? 'true' : 'false') + '" class="run-picker-item' + (isSel ? ' selected' : '') + '" data-action="choose-run" data-run-id="' + escAttr(r.id) + '" title="' + escAttr(formatBoundedTooltip('#' + r.sequenceNumber + ' ' + safeItemRunName + ' (' + runStatusLabel(r.status) + ')')) + '">' +
                            '<span class="run-dot ' + safeCssToken(r.status) + '" style="margin-top:2px;" role="img" aria-label="Status: ' + escAttr(runStatusLabel(r.status)) + '">' + statusSymbol(r.status) + '</span>' +
                            '<span class="run-picker-item-body">' +
                                '<span class="run-picker-item-top">' +
                                    '<span style="color:var(--ei-muted);flex-shrink:0;">#' + r.sequenceNumber + '</span>' +
                                    '<span class="run-picker-item-title">' + esc(formatBoundedCellText(safeItemRunName, 64)) + '</span>' +
                                    '<span class="meta-pill ' + badgeCls + '" style="padding:0 6px;font-size:10px;margin-left:auto;">' + badgeText + '</span>' +
                                '</span>' +
                                '<div class="run-picker-item-sub">' +
                                    r.counts.passed + ' passed' +
                                    (rFail > 0 ? ' · <span style="color:var(--ei-failed);font-weight:600;">' + rFail + ' failed</span>' : '') +
                                    (r.counts.skipped > 0 ? ' · ' + r.counts.skipped + ' skipped' : '') +
                                    (r.counts.notExecuted > 0 ? ' · ' + r.counts.notExecuted + ' not executed' : '') +
                                    (r.counts.unknown > 0 ? ' · ' + r.counts.unknown + ' unknown' : '') +
                                    (r.counts.cancelled > 0 ? ' · ' + r.counts.cancelled + ' cancelled' : '') +
                                    ' · ' + esc(fmtMs(r.durationMs)) +
                                    ' · ' + esc(new Date(r.startTime).toLocaleTimeString()) +
                                '</div>' +
                            '</span>' +
                            (isSel ? '<span style="color:var(--ei-focus);margin-top:3px;">' + svgIcon('check', 13) + '</span>' : '') +
                        '</button>';
                    }).join('') +
                  '</div>'
                : '';

            pickerHtml = '<div class="run-picker-wrap">' +
                '<button id="run-picker-trigger" type="button" class="run-picker-trigger" data-action="toggle-run-picker" aria-haspopup="listbox" aria-controls="run-picker-listbox" aria-expanded="' + (ui.runPickerOpen ? 'true' : 'false') + '" aria-label="' + escAttr('Select execution run: ' + triggerTitle) + '" title="' + escAttr(triggerTitle) + '">' +
                    '<span class="run-dot ' + safeCssToken(run.status) + '" role="img" aria-label="Status: ' + escAttr(runStatusLabel(run.status)) + '">' + statusSymbol(run.status) + '</span>' +
                    '<span class="run-picker-num">#' + run.sequenceNumber + '</span>' +
                    '<span class="run-picker-name">' + esc(formatBoundedCellText(safeActiveRunName, 64)) + '</span>' +
                    '<span class="run-picker-chevron">' + svgIcon('chevronDown', 12) + '</span>' +
                '</button>' +
                menuItemsHtml +
            '</div>';
        }

        return '<header class="unified-bar">' +
            '<div class="bar-left">' +
                '<span class="brand-mark" title="Gherkin Execution Inspector">' + svgIcon('pulse', 14) + '</span>' +
                pickerHtml +
                statusPill +
                (run && run.isHistorical ? '<span class="meta-pill historical" title="Viewing a retained in-memory historical run">History</span>' : '') +
            '</div>' +
            '<nav class="bar-center" aria-label="Inspector sections">' +
                '<div class="segmented-control" role="tablist" aria-label="Execution Inspector views">' +
                    tabDef.map(t =>
                        '<button class="seg-btn" role="tab" type="button" id="tab-' + t.id + '" tabindex="' + (activeTab === t.id ? '0' : '-1') + '" aria-controls="ei-main-content" aria-selected="' + (activeTab === t.id ? 'true' : 'false') + '" data-action="select-tab" data-tab="' + t.id + '"' + (t.title ? ' title="' + esc(t.title) + '"' : '') + '>' +
                            '<span>' + esc(t.label) + '</span>' +
                            (t.badge ? '<span class="seg-badge' + (t.isFail ? ' has-failures' : '') + '">' + esc(t.badge) + '</span>' : '') +
                        '</button>'
                    ).join('') +
                '</div>' +
            '</nav>' +
            '<div class="bar-right">' +
                (run ? '<button class="btn icon-pill" type="button" data-action="export-markdown" data-run-id="' + esc(run.id) + '" title="Copy Markdown summary for PRs or chat" aria-label="Copy Markdown summary">' + svgIcon('copy', 13) + '<span class="btn-label">Summary</span></button>' : '') +
                '<button class="btn icon-pill" type="button" data-action="toggle-output" aria-pressed="' + outPressed + '" title="' + esc(run && run.availability && run.availability.executionLogs === 'unsupported' && !(run.lateDiagnostics && run.lateDiagnostics.length > 0) ? 'Execution logs are not supported by this framework' : 'Toggle execution output drawer') + '" aria-label="Toggle execution output">' + svgIcon('terminal', 13) + '<span class="btn-label">Output</span></button>' +
                (snapshot.isExecutionSidebarVisible === false
                    ? '<button class="btn icon-pill" type="button" data-action="open-execution-sidebar" title="Return to Gherkin Execution analysis sidebar" aria-label="Return to Gherkin Execution sidebar">' + svgIcon('pulse', 13) + '<span class="btn-label">Execution</span></button>'
                    : '<button class="btn icon-pill" type="button" data-action="open-testing-view" title="Switch sidebar to native VS Code Testing view" aria-label="Open Testing view">' + svgIcon('beaker', 13) + '<span class="btn-label">Testing</span></button>') +
            '</div>' +
        '</header>';
    }

    function renderEmptyState() {
        const runs = Array.isArray(snapshot && snapshot.runs) ? snapshot.runs : [];
        let stateKind = 'no-run';
        let heading = 'No Executions Recorded Yet';
        let body = 'Launch any feature, scenario, or Scenario Outline example from the native VS Code Testing view to explore live pass rates, execution maps, step waterfalls, and clustered failures here.';
        let actionsHtml =
            '<button class="btn primary" type="button" data-action="open-testing-view">Open Native Testing View</button>' +
            '<button class="btn" type="button" data-action="open-diagnostics">Diagnose Workspace</button>';

        if (snapshot && snapshot.isWorkspaceTrusted === false && runs.length === 0) {
            stateKind = 'unsupported';
            heading = 'Test Execution Disabled in Restricted Mode';
            body = 'This workspace is currently untrusted. Trust the workspace to run or debug Gherkin tests and inspect live execution results.';
            actionsHtml =
                '<button class="btn primary" type="button" data-action="open-manage-trust">Manage Workspace Trust</button>' +
                '<button class="btn" type="button" data-action="open-testing-view">Open Native Testing View</button>';
        } else if (snapshot && snapshot.hasWorkspaceFolders === false && runs.length === 0) {
            stateKind = 'unsupported';
            heading = 'No Workspace Folder Open';
            body = 'Open a folder containing Gherkin .feature files to discover and run tests in the Execution Inspector.';
            actionsHtml =
                '<button class="btn primary" type="button" data-action="open-testing-view">Open Native Testing View</button>' +
                '<button class="btn" type="button" data-action="open-diagnostics">Diagnose Workspace</button>';
        } else if (runs.length > 0) {
            stateKind = 'no-selection';
            const latest = runs[0];
            heading = 'No Execution Selected';
            body = runs.length + ' recent execution' + (runs.length === 1 ? ' is' : 's are') + ' available in this session. Select a run to inspect its summary, timeline, and failures.';
            actionsHtml =
                '<button class="btn primary" type="button" data-action="select-run-button" data-run-id="' + esc(latest.id) + '">Inspect Run #' + safeNum(latest.sequenceNumber, 1) + '</button>' +
                '<button class="btn" type="button" data-action="open-testing-view">Open Native Testing View</button>';
        }

        return '<div class="empty-state" data-state-kind="' + stateKind + '">' +
            '<span class="brand-mark" style="width:42px;height:42px;border-radius:12px;margin:0 auto;" aria-hidden="true">' +
                '<svg width="22" height="22" viewBox="0 0 24 24" fill="none">' +
                    '<path d="M3 13H7.5L10 6.5L13.5 17.5L16 11L18 13H21" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
                '</svg>' +
            '</span>' +
            '<h2>' + esc(heading) + '</h2>' +
            '<p>' + esc(body) + '</p>' +
            '<div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">' + actionsHtml + '</div>' +
        '</div>';
    }`;
}
