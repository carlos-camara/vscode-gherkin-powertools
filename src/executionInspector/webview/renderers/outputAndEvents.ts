/**
 * Client-side Output Drawer renderer, render orchestrator, live clock sync,
 * hover/focus insight popovers, delegated data-action event handling, and
 * extension-host message listener.
 */
export function getOutputAndEventsScript(): string {
    return `    function renderOutputDrawer(run) {
        if (!snapshot.selection.showOutput) { return ''; }
        const selectedScenario = run ? getSelectedScenario(run, snapshot.selection.tab === 'failures') : null;
        const hasScenarioOutput = Boolean(selectedScenario && selectedScenario.output && selectedScenario.output.trim().length > 0);
        if (ui.outputScope === 'scenario' && !selectedScenario) {
            ui.outputScope = 'run';
        }
        const logsUnsupported = Boolean(run && !run.capabilities.executionLogs);
        const scenarioScopeEmptyMsg = selectedScenario
            ? (logsUnsupported
                ? 'Scenario-scoped execution logs are not supported by this framework.'
                : (selectedScenario.steps.length === 0 && selectedScenario.status === 'errored'
                    ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because the error occurred before its steps executed. Switch to "Complete Run" to inspect the full runner log.'
                    : (selectedScenario.status === 'skipped'
                        ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because it was skipped.'
                        : (selectedScenario.status === 'not_executed'
                            ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because it was never executed before the run ended.'
                            : (selectedScenario.status === 'unknown'
                                ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" and its terminal outcome could not be confirmed.'
                                : (selectedScenario.status === 'pending'
                                    ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because it has not executed.'
                                    : 'No stdout/stderr output was emitted while running "' + formatScenarioTitle(selectedScenario) + '". Switch to "Complete Run" to view the full runner output.'))))))
            : 'Select a scenario to inspect its captured output.';

        const runOutputEmptyMsg = logsUnsupported
            ? 'Execution logs are not supported by this framework.'
            : 'Execution output is empty (0 lines captured).';
        const rawText = !run
            ? 'No execution output available yet.'
            : (ui.outputScope === 'scenario'
                ? (hasScenarioOutput ? selectedScenario.output : scenarioScopeEmptyMsg)
                : (run.output && run.output.trim().length > 0 ? run.output : runOutputEmptyMsg));
        const rawLines = rawText.split('\\n');
        const q = ui.outputSearch.trim().toLowerCase();
        const matchedLines = q ? rawLines.filter(l => l.toLowerCase().includes(q)) : rawLines;
        const displayText = matchedLines.length > 0 ? matchedLines.join('\\n') : '(No matching lines)';
        const matchInfo = q ? '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;">' + matchedLines.length + ' / ' + rawLines.length + ' lines</span>' : '';
        const scenarioTitleHint = selectedScenario
            ? ('View output captured during "' + formatScenarioTitle(selectedScenario) + '"')
            : 'No scenario selected in this run';

        const lateDiags = (run && Array.isArray(run.lateDiagnostics)) ? run.lateDiagnostics : [];
        const lateDiagsHtml = lateDiags.length > 0
            ? '<details style="border-top:1px solid var(--ei-hairline);padding:6px 12px;background:var(--ei-surface-2);font-size:11.5px;">' +
                '<summary style="cursor:pointer;color:var(--ei-warning);font-weight:600;">Late Diagnostics (' + lateDiags.length + ') — recorded after terminal state without overriding outcome</summary>' +
                '<ul style="margin:6px 0 2px;padding-left:18px;color:var(--ei-muted);font-family:var(--ei-mono);font-size:11px;">' +
                    lateDiags.map(d => '<li>' + esc('[' + d.eventType + '] ' + d.reason + (d.error && d.error.message ? ' — ' + d.error.message : '')) + '</li>').join('') +
                '</ul>' +
              '</details>'
            : '';

        const activeScopeTruncated = ui.outputScope === 'scenario'
            ? Boolean(selectedScenario && selectedScenario.outputTruncated)
            : Boolean(run && run.outputTruncated);
        const activeOmittedChars = ui.outputScope === 'scenario'
            ? (selectedScenario && typeof selectedScenario.outputOmittedChars === 'number' ? selectedScenario.outputOmittedChars : 0)
            : (run && typeof run.outputOmittedChars === 'number' ? run.outputOmittedChars : 0);
        const omittedSuffix = activeOmittedChars > 0
            ? (activeOmittedChars >= 1024 ? ' (' + (activeOmittedChars / 1024).toFixed(1) + 'K chars omitted)' : ' (' + activeOmittedChars + ' chars omitted)')
            : '';
        const truncationNotice = activeScopeTruncated
            ? '<span style="font-size:11px;color:var(--ei-warning);">Output truncated to preserve memory' + esc(omittedSuffix) + '</span>'
            : (run && run.memoryTrimmed
                ? '<span style="font-size:11px;color:var(--ei-warning);">Verbose logs trimmed under global memory budget</span>'
                : '');
        const budgetEvictionNotice = (snapshot.memoryBudget && snapshot.memoryBudget.evictedCompletedRuns > 0 && snapshot.memoryBudget.memoryPressureActive)
            ? '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;" title="Older completed runs were evicted to stay within the global execution memory budget">' + snapshot.memoryBudget.evictedCompletedRuns + ' older run(s) evicted</span>'
            : '';

        return '<section class="output-drawer" aria-label="Execution output">' +
            '<div class="output-drawer-header">' +
                '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                    '<strong style="font-size:12px;">Execution Output</strong>' +
                    '<button class="chip' + (ui.outputScope === 'run' ? ' active' : '') + '" type="button" data-action="output-scope" data-scope="run">Complete Run</button>' +
                    '<button class="chip' + (ui.outputScope === 'scenario' ? ' active' : '') + '" type="button" data-action="output-scope" data-scope="scenario"' + (selectedScenario ? '' : ' disabled') + ' title="' + esc(scenarioTitleHint) + '">Selected Scenario</button>' +
                    truncationNotice +
                    budgetEvictionNotice +
                '</div>' +
                '<div style="display:flex;align-items:center;gap:6px;">' +
                    matchInfo +
                    '<input class="search-input" style="min-width:140px;max-width:210px;padding:3px 8px;" type="search" placeholder="Filter output..." value="' + esc(ui.outputSearch) + '" data-action="output-search" aria-label="Filter execution output"/>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Execution output" data-text="' + esc(rawText) + '">Copy</button>' +
                    '<button class="btn compact" type="button" data-action="open-native-output" title="Open native VS Code Test Results output panel">VS Code Output</button>' +
                    '<button class="btn compact" type="button" data-action="toggle-output">Close</button>' +
                '</div>' +
            '</div>' +
            '<pre class="output-pre">' + esc(displayText) + '</pre>' +
            lateDiagsHtml +
        '</section>';
    }

    function requestLazyStepResolution(run) {
        if (!run || !run.capabilities || !run.capabilities.sourceNavigation) { return; }
        let sc = null;
        let step = null;
        if (snapshot.selection.tab === 'timeline') {
            sc = getSelectedScenario(run, false);
            if (sc) {
                step = sc.steps.find(s => s.id === ui.selectedStepId) || sc.steps[0];
            }
        } else if (snapshot.selection.tab === 'failures') {
            sc = getSelectedScenario(run, true);
            if (sc) {
                step = sc.steps.find(s => isFail(s.status)) || null;
            }
        }
        if (sc && step && !step.implementationLocation && step.text && !step.isHook) {
            const key = run.id + '::' + sc.id + '::' + step.id;
            if (requestedStepImpls.has(key)) { return; }
            requestedStepImpls.add(key);
            postToHost({
                type: 'resolveStepImpl',
                runId: run.id,
                scenarioId: sc.id,
                stepId: step.id
            });
        }
    }

    function render() {
        const app = document.getElementById('app');
        if (!app) { return; }

        const prevMain = app.querySelector('.main-content');
        const prevMainScroll = prevMain ? prevMain.scrollTop : 0;
        const prevFailList = app.querySelector('.failure-list');
        const prevFailScroll = prevFailList ? prevFailList.scrollTop : 0;
        const prevOutput = app.querySelector('.output-pre');
        const prevOutputScroll = prevOutput ? prevOutput.scrollTop : 0;

        const activeEl = document.activeElement;
        const activeAction = activeEl && activeEl.getAttribute ? activeEl.getAttribute('data-action') : null;
        const activeSelStart = activeEl && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;

        const run = snapshot.selectedRun || null;
        const curTab = snapshot.selection.tab || 'overview';
        const curRunId = run ? run.id : null;
        const sameContext = lastRenderedTab === curTab && lastRenderedRunId === curRunId;
        if (!sameContext) {
            hideMapPopover();
        }
        lastRenderedTab = curTab;
        lastRenderedRunId = curRunId;

        let bodyHtml = '';
        if (!run) {
            bodyHtml = renderEmptyState();
        } else {
            if (curTab === 'timeline') {
                bodyHtml = renderTimeline(run);
            } else if (curTab === 'failures') {
                bodyHtml = renderFailures(run);
            } else {
                bodyHtml = renderOverview(run);
            }
        }

        app.innerHTML =
            renderUnifiedToolbar(run) +
            '<main class="main-content" role="tabpanel"><div class="content-wrap">' + bodyHtml + '</div></main>' +
            renderOutputDrawer(run);

        if (sameContext) {
            const nextMain = app.querySelector('.main-content');
            if (nextMain && prevMainScroll > 0) {
                nextMain.scrollTop = prevMainScroll;
            }
            const nextFailList = app.querySelector('.failure-list');
            if (nextFailList && prevFailScroll > 0) {
                nextFailList.scrollTop = prevFailScroll;
            }
            const nextOutput = app.querySelector('.output-pre');
            if (nextOutput && prevOutputScroll > 0) {
                nextOutput.scrollTop = prevOutputScroll;
            }
        }

        if (activeAction && (activeAction === 'map-search' || activeAction === 'timeline-search' || activeAction === 'failure-search' || activeAction === 'output-search')) {
            const restored = app.querySelector('[data-action="' + activeAction + '"]');
            if (restored) {
                restored.focus({ preventScroll: true });
                if (activeSelStart !== null && typeof restored.setSelectionRange === 'function') {
                    restored.setSelectionRange(activeSelStart, activeSelStart);
                }
            }
        }

        syncLiveClock(run);
        requestLazyStepResolution(run);
        persistUiState();
    }

    function syncLiveClock(run) {
        if (liveClockInterval) {
            clearInterval(liveClockInterval);
            liveClockInterval = null;
        }
        if (!run || !run.isActive) { return; }
        liveClockInterval = setInterval(() => {
            const cur = snapshot.selectedRun;
            if (!cur || !cur.isActive) {
                clearInterval(liveClockInterval);
                liveClockInterval = null;
                return;
            }
            const wallEl = document.querySelector('[data-live-wall-clock]');
            if (wallEl) {
                wallEl.textContent = fmtMs(Math.max(0, Date.now() - cur.startTime));
            }
            const runningSteps = document.querySelectorAll('[data-live-step-start]');
            runningSteps.forEach((el) => {
                const startTs = parseInt(el.getAttribute('data-live-step-start') || '', 10);
                if (Number.isFinite(startTs)) {
                    el.textContent = fmtMs(Math.max(0, Date.now() - startTs));
                }
            });
        }, 1000);
    }

    function showMapPopover(cell) {
        const pop = document.getElementById('map-popover');
        const run = snapshot.selectedRun;
        if (!pop || !run) { return; }
        const scId = cell.getAttribute('data-hover-scenario');
        const sc = run.scenarios.find(s => s.id === scId);
        if (!sc) { return; }
        const isSlowest = cell.getAttribute('data-slowest') === '1';
        const tagsHtml = sc.tags && sc.tags.length > 0
            ? '<div style="display:flex;flex-wrap:wrap;gap:3px;margin-top:5px;">' + sc.tags.slice(0, 5).map(t => '<span class="tag-pill" style="font-size:10px;padding:0 5px;">' + esc(t) + '</span>').join('') + '</div>'
            : '';
        pop.innerHTML =
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">' +
                '<span style="display:inline-flex;align-items:center;gap:5px;">' +
                    '<span class="meta-pill status-' + esc(sc.status) + '" style="padding:1px 7px;font-size:10.5px;">' + statusSymbol(sc.status) + ' ' + esc(statusLabel(sc.status)) + '</span>' +
                    (isSlowest ? '<span class="slow-tag" style="margin-left:0;">Slowest</span>' : '') +
                '</span>' +
                '<span style="font-family:var(--ei-mono);font-size:11px;color:var(--ei-muted);">' + esc(fmtMs(sc.durationMs)) + '</span>' +
            '</div>' +
            '<div style="font-weight:600;line-height:1.3;">' + esc(formatScenarioTitle(sc)) + '</div>' +
            '<div style="font-size:11px;color:var(--ei-muted);margin-top:2px;">' + esc(sc.featureName) + '</div>' +
            tagsHtml;
        const rect = cell.getBoundingClientRect();
        const top = Math.max(8, rect.top > 120 ? rect.top - pop.offsetHeight - 8 : rect.bottom + 8);
        const left = Math.max(8, Math.min(window.innerWidth - 320, rect.left - 20));
        pop.style.top = top + 'px';
        pop.style.left = left + 'px';
        pop.setAttribute('aria-hidden', 'false');
        pop.classList.add('visible');
    }

    function positionPopover(pop, anchorEl) {
        const rect = anchorEl.getBoundingClientRect();
        const popHeight = pop.offsetHeight || 110;
        const spaceBelow = window.innerHeight - rect.bottom;
        const top = spaceBelow >= popHeight + 16
            ? rect.bottom + 8
            : Math.max(8, rect.top - popHeight - 8);
        const popWidth = Math.min(315, pop.offsetWidth || 315);
        const left = Math.max(8, Math.min(window.innerWidth - popWidth - 10, rect.left));
        pop.style.top = top + 'px';
        pop.style.left = left + 'px';
        pop.setAttribute('aria-hidden', 'false');
        pop.classList.add('visible');
    }

    function showInsightPopover(tile) {
        const pop = document.getElementById('map-popover');
        const run = snapshot.selectedRun;
        if (!pop || !run) { return; }
        const kind = tile.getAttribute('data-hover-insight');
        const c = run.counts;
        const perf = run.performance;
        const failedTotal = c.failed + c.errored;
        let html = '';

        if (kind === 'results') {
            const breakdownBits = [
                '<strong>' + c.passed + ' passed</strong>',
                '<strong>' + c.failedTotal + ' failed</strong>'
            ];
            if (c.skipped > 0) { breakdownBits.push('<strong>' + c.skipped + ' skipped</strong>'); }
            if (c.notExecuted > 0) { breakdownBits.push('<strong>' + c.notExecuted + ' not executed</strong>'); }
            if (c.unknown > 0) { breakdownBits.push('<strong>' + c.unknown + ' unknown</strong>'); }
            if (c.cancelled > 0) { breakdownBits.push('<strong>' + c.cancelled + ' cancelled</strong>'); }
            if (c.pending > 0) { breakdownBits.push('<strong>' + c.pending + ' pending</strong>'); }
            html = '<div class="popover-title"><span style="color:var(--ei-passed);">' + svgIcon('check', 12) + '</span><span>Execution Results</span></div>' +
                '<div class="popover-body">Executable leaf summary: <strong>' + c.executed + ' executed</strong> · <strong>' + c.discovered + ' discovered</strong> · <strong>' + c.selected + ' selected</strong> (<strong>' + c.completed + '/' + c.total + '</strong> completed).</div>' +
                '<ul class="popover-list">' +
                    '<li>' + breakdownBits.join(' · ') + '</li>' +
                    '<li>Click <strong>passed</strong>, <strong>failed</strong>' + (c.skipped > 0 ? ', or <strong>skipped</strong>' : '') + ' inside this card to filter the Execution Map below.</li>' +
                '</ul>';
        } else if (kind === 'wallclock') {
            const stepMs = typeof perf.totalMeasuredStepDurationMs === 'number' ? perf.totalMeasuredStepDurationMs : null;
            const overheadMs = (typeof run.durationMs === 'number' && stepMs !== null && run.durationMs > stepMs + 20)
                ? (run.durationMs - stepMs)
                : null;
            html = '<div class="popover-title"><span style="color:var(--ei-running);">' + svgIcon('clock', 12) + '</span><span>Wall-Clock Time & Overhead</span></div>' +
                '<div class="popover-body">Total real elapsed time from run start to finish (<strong>' + esc(fmtMs(run.durationMs)) + '</strong>).</div>' +
                '<ul class="popover-list">' +
                    (perf.throughputScenariosPerSec ? '<li><strong>' + perf.throughputScenariosPerSec + ' sc/s:</strong> average throughput in scenarios completed per second.</li>' : '') +
                    (overheadMs !== null ? '<li><strong>' + esc(fmtMs(overheadMs)) + ' overhead:</strong> time spent outside measured steps (runner startup, feature parsing, hooks, and teardown) vs <strong>' + esc(fmtMs(stepMs)) + '</strong> in steps.</li>' : '') +
                '</ul>';
        } else if (kind === 'latency') {
            html = '<div class="popover-title"><span style="color:var(--ei-purple);">' + svgIcon('activity', 12) + '</span><span>Scenario Latency Percentiles</span></div>' +
                '<div class="popover-body">Distribution of individual scenario durations across <strong>' + perf.measuredScenarios + '</strong> measured scenarios.</div>' +
                '<ul class="popover-list">' +
                    '<li><strong>P50 (' + esc(fmtMs(perf.medianScenarioDurationMs)) + '):</strong> median — half of scenarios finished at or under this time.</li>' +
                    '<li><strong>P95 (' + esc(fmtMs(perf.p95ScenarioDurationMs)) + '):</strong> 95% finished at or under this time (highlights slow tail outliers).</li>' +
                    '<li>The bar shows the P50-to-P95 ratio; average <strong>' + esc(fmtMs(perf.averageScenarioDurationMs)) + '</strong>, slowest <strong>' + esc(fmtMs(perf.maxScenarioDurationMs)) + '</strong>.</li>' +
                '</ul>';
        } else if (kind === 'bottleneck') {
            const topCum = (run.cumulativeStepCosts || []).find(s => s.measuredCount > 0) || null;
            if (!topCum) { return; }
            html = '<div class="popover-title"><span style="color:var(--ei-amber);">' + svgIcon('zap', 12) + '</span><span>Top Step Implementation Bottleneck</span></div>' +
                '<div class="popover-body">Step implementation consuming the largest share of measured step time (<strong>' + esc(fmtMs(topCum.totalDurationMs)) + '</strong> · <strong>' + topCum.sharePercent + '%</strong> · <strong>' + topCum.measuredCount + '/' + topCum.callCount + '</strong> measured' + (topCum.missingDurationCount > 0 ? ', ' + topCum.missingDurationCount + ' missing' : '') + ').</div>' +
                '<ul class="popover-list">' +
                    '<li><strong>Median (P50):</strong> ' + esc(fmtPerfMs(topCum.medianDurationMs)) + ' · <strong>P95:</strong> ' + esc(fmtPerfMs(topCum.p95DurationMs)) + ' · <strong>Max:</strong> ' + esc(fmtPerfMs(topCum.maxDurationMs)) + '</li>' +
                    (topCum.distinctVariantCount > 1 ? '<li>Aggregated across <strong>' + topCum.distinctVariantCount + '</strong> parameterized step variants sharing the same implementation.</li>' : '') +
                    (topCum.hasParallelOverlap ? '<li>Total is accumulated across parallel scenarios (not wall-clock time).</li>' : '') +
                '</ul>' +
                '<div class="skip-reason-box" style="margin-top:6px;font-size:11px;">' + esc(topCum.displayLabel || topCum.stepText) + '</div>' +
                '<div style="font-size:10.5px;color:var(--ei-muted);margin-top:5px;">Click this card to inspect the slowest invocation in Timeline.</div>';
        } else if (kind === 'errors') {
            const count = run.failureClusters ? run.failureClusters.length : 0;
            const iconColor = count > 0 ? 'var(--ei-failed)' : 'var(--ei-passed)';
            html = '<div class="popover-title"><span style="color:' + iconColor + ';">' + svgIcon('alert', 12) + '</span><span>Similar Failures</span></div>' +
                '<div class="popover-body">Heuristically groups failed scenarios with similar exception, message, and source fingerprints (<strong>' + count + '</strong> similar failure group' + (count === 1 ? '' : 's') + '; not proven root causes).</div>' +
                (count > 0 ? '<div style="font-size:10.5px;color:var(--ei-muted);margin-top:5px;">Click this card to inspect similar failure groups in the Failures tab.</div>' : '');
        } else if (kind === 'perf') {
            html = '<div class="popover-title"><span style="color:var(--ei-amber);">' + svgIcon('zap', 12) + '</span><span>Performance & Bottlenecks</span></div>' +
                '<ul class="popover-list" style="margin-top:2px;">' +
                    '<li><strong>Total Cost:</strong> aggregates calls by stable step implementation (not rendered text), showing count, measured sample size, missing durations, median, P95, and max. Unresolved and ambiguous steps are kept separate.</li>' +
                    '<li><strong>Scenarios / Steps:</strong> slowest single scenario or step executions.</li>' +
                    '<li><span class="popover-swatch" style="background:var(--ei-amber);"></span><strong>Amber:</strong> bottleneck (≥25% of step time) · <span class="popover-swatch" style="background:var(--ei-failed);"></span><strong>Red:</strong> failed · <span class="popover-swatch" style="background:var(--ei-running);"></span><strong>Blue:</strong> normal · <strong>Empty:</strong> &lt;1ms or missing duration.</li>' +
                '</ul>';
        } else if (kind === 'features') {
            html = '<div class="popover-title"><span style="color:var(--ei-running);">' + svgIcon('file', 12) + '</span><span>Feature Breakdown</span></div>' +
                '<div class="popover-body">Per-feature pass rate, status counts, and cumulative measured duration across <strong>' + (run.featureBreakdown ? run.featureBreakdown.length : 0) + '</strong> feature file' + (run.featureBreakdown && run.featureBreakdown.length === 1 ? '' : 's') + '.</div>' +
                '<ul class="popover-list">' +
                    '<li>Click a feature row to filter the Execution Map above.</li>' +
                    '<li>Use the file button on the right to jump directly to the <code>.feature</code> file.</li>' +
                '</ul>';
        } else if (kind === 'timeline') {
            html = '<div class="popover-title"><span style="color:var(--ei-running);">' + svgIcon('clock', 12) + '</span><span>How to Read Step Timeline</span></div>' +
                '<div class="popover-body">Step-by-step execution view of a single scenario from start (<strong>0ms</strong>) to finish.</div>' +
                '<ul class="popover-list">' +
                    '<li>Bars cascade left to right showing when each step ran and its proportional duration (<strong>&lt;1ms</strong> steps show a subtle dot).</li>' +
                    '<li>The <strong>Slowest</strong> badge marks the step taking the largest share of scenario time.</li>' +
                    '<li>Click any step (or use <strong>↑ / ↓</strong>) to open its <strong>Gherkin</strong> line and <strong>Step Code</strong> on the right.</li>' +
                '</ul>';
        } else {
            return;
        }

        pop.innerHTML = html;
        positionPopover(pop, tile);
    }

    function hideMapPopover() {
        const pop = document.getElementById('map-popover');
        if (!pop) { return; }
        pop.classList.remove('visible');
        pop.setAttribute('aria-hidden', 'true');
    }

    document.addEventListener('mouseover', (e) => {
        const cell = e.target && e.target.closest ? e.target.closest('[data-hover-scenario]') : null;
        if (cell) { showMapPopover(cell); return; }
        const tile = e.target && e.target.closest ? e.target.closest('[data-hover-insight]') : null;
        if (tile) { showInsightPopover(tile); return; }
        hideMapPopover();
    });
    document.addEventListener('focusin', (e) => {
        const cell = e.target && e.target.closest ? e.target.closest('[data-hover-scenario]') : null;
        if (cell) { showMapPopover(cell); return; }
        const tile = e.target && e.target.closest ? e.target.closest('[data-hover-insight]') : null;
        if (tile) { showInsightPopover(tile); }
    });
    document.addEventListener('focusout', (e) => {
        const trigger = e.target && e.target.closest ? e.target.closest('[data-hover-scenario], [data-hover-insight]') : null;
        if (trigger) { hideMapPopover(); }
    });

    // Delegated click handler (zero inline handlers — strict nonce CSP compliant)
    document.addEventListener('click', (e) => {
        const insidePicker = e.target && e.target.closest ? e.target.closest('.run-picker-wrap') : null;
        if (ui.runPickerOpen && !insidePicker) {
            ui.runPickerOpen = false;
            render();
        }
        const target = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
        if (!target || target.disabled) { return; }
        const action = target.getAttribute('data-action');
        const run = snapshot.selectedRun;

        switch (action) {
            case 'toggle-run-picker': {
                ui.runPickerOpen = !ui.runPickerOpen;
                render();
                break;
            }
            case 'choose-run': {
                const runId = target.getAttribute('data-run-id');
                ui.runPickerOpen = false;
                if (runId) {
                    ui.tagsExpanded = false;
                    ui.siblingsExpanded = false;
                    ui.mapPage = 1;
                    ui.featurePage = 1;
                    ui.failedSummaryPage = 1;
                    postToHost({ type: 'selectRun', runId });
                }
                render();
                break;
            }
            case 'reset-timeline-filters': {
                ui.timelineSearch = '';
                ui.timelineStatusFilter = 'all';
                ui.timelineSort = 'order';
                render();
                break;
            }
            case 'select-tab': {
                const tab = target.getAttribute('data-tab');
                if (tab) {
                    snapshot.selection.tab = tab;
                    postToHost({ type: 'selectTab', tab });
                    render();
                }
                break;
            }
            case 'open-regressions': {
                ui.regressionsOnly = true;
                ui.failureClusterId = 'all';
                snapshot.selection.tab = 'failures';
                postToHost({ type: 'selectTab', tab: 'failures' });
                render();
                break;
            }
            case 'toggle-regressions-only': {
                ui.regressionsOnly = !ui.regressionsOnly;
                ui.failureClusterId = 'all';
                render();
                break;
            }
            case 'failure-cluster': {
                ui.failureClusterId = target.getAttribute('data-cluster-id') || 'all';
                ui.regressionsOnly = false;
                render();
                break;
            }
            case 'open-failure-cluster': {
                const cid = target.getAttribute('data-cluster-id') || 'all';
                const scId = target.getAttribute('data-scenario-id') || undefined;
                ui.failureClusterId = cid;
                ui.regressionsOnly = false;
                snapshot.selection.tab = 'failures';
                if (scId) {
                    snapshot.selection.scenarioId = scId;
                }
                postToHost({ type: 'selectTab', tab: 'failures', scenarioId: scId });
                render();
                break;
            }
            case 'toggle-section': {
                const sec = target.getAttribute('data-section');
                if (sec && Object.prototype.hasOwnProperty.call(ui.collapsedSections, sec)) {
                    ui.collapsedSections[sec] = !ui.collapsedSections[sec];
                    hideMapPopover();
                    render();
                }
                break;
            }
            case 'filter-by-feature': {
                const fname = target.getAttribute('data-feature-name') || '';
                ui.mapSearch = (ui.mapSearch === fname) ? '' : fname;
                ui.mapTagFilter = '';
                ui.mapFilter = 'all';
                ui.mapPage = 1;
                render();
                break;
            }
            case 'toggle-map-tag': {
                const tag = target.getAttribute('data-tag') || '';
                ui.mapTagFilter = (ui.mapTagFilter === tag) ? '' : tag;
                ui.mapPage = 1;
                render();
                break;
            }
            case 'toggle-tags-expand': {
                ui.tagsExpanded = !ui.tagsExpanded;
                render();
                break;
            }
            case 'toggle-siblings-expand': {
                ui.siblingsExpanded = !ui.siblingsExpanded;
                render();
                break;
            }
            case 'reset-map-filters': {
                ui.mapFilter = 'all';
                ui.mapSearch = '';
                ui.mapTagFilter = '';
                ui.mapSort = 'default';
                ui.mapPage = 1;
                render();
                break;
            }
            case 'perf-view': {
                const v = target.getAttribute('data-view');
                if (v === 'cumulative' || v === 'scenarios' || v === 'steps') {
                    ui.perfView = v;
                    render();
                }
                break;
            }
            case 'clear-map-search': {
                ui.mapSearch = '';
                ui.mapPage = 1;
                render();
                break;
            }
            case 'clear-failure-search': {
                ui.failureSearch = '';
                render();
                break;
            }
            case 'clear-timeline-search': {
                ui.timelineSearch = '';
                render();
                break;
            }
            case 'timeline-jump-slowest': {
                const scId = target.getAttribute('data-scenario-id');
                if (scId) {
                    ui.timelineSearch = '';
                    ui.timelineStatusFilter = 'all';
                    snapshot.selection.scenarioId = scId;
                    ui.selectedStepId = null;
                    postToHost({ type: 'selectScenario', scenarioId: scId, tab: 'timeline' });
                    render();
                }
                break;
            }
            case 'toggle-clusters-expand': {
                ui.clustersExpanded = !ui.clustersExpanded;
                render();
                break;
            }
            case 'toggle-output': {
                const next = !snapshot.selection.showOutput;
                snapshot.selection.showOutput = next;
                postToHost({ type: 'toggleOutput', showOutput: next });
                render();
                break;
            }
            case 'open-testing-view':
                postToHost({ type: 'openTestingView' });
                break;
            case 'open-execution-sidebar':
                postToHost({ type: 'openExecutionSidebar' });
                break;
            case 'open-native-output':
                postToHost({ type: 'openNativeOutput' });
                break;
            case 'export-markdown': {
                const runId = target.getAttribute('data-run-id');
                if (runId) {
                    flashCopiedButton(target);
                    postToHost({ type: 'exportMarkdown', runId });
                }
                break;
            }
            case 'rerun-failed': {
                const runId = target.getAttribute('data-run-id');
                if (runId) {
                    postToHost({ type: 'rerunFailed', runId });
                }
                break;
            }
            case 'rerun-run': {
                const runId = target.getAttribute('data-run-id');
                if (runId) {
                    postToHost({ type: 'rerunRun', runId });
                }
                break;
            }
            case 'map-filter':
                ui.mapFilter = target.getAttribute('data-filter') || 'all';
                ui.mapPage = 1;
                render();
                break;
            case 'toggle-map-filter': {
                const nextFilter = target.getAttribute('data-filter') || 'all';
                ui.mapFilter = (ui.mapFilter === nextFilter) ? 'all' : nextFilter;
                ui.mapPage = 1;
                render();
                break;
            }
            case 'set-map-view': {
                const mode = target.getAttribute('data-view');
                if (mode === 'list' || mode === 'grid' || mode === 'features') {
                    ui.mapViewMode = mode;
                    ui.mapPage = 1;
                    render();
                }
                break;
            }
            case 'set-failed-summary-view': {
                const mode = target.getAttribute('data-view');
                if (mode === 'grouped' || mode === 'scenarios') {
                    ui.failedSummaryView = mode;
                    ui.failedSummaryPage = 1;
                    render();
                }
                break;
            }
            case 'map-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.mapPage = p;
                    render();
                }
                break;
            }
            case 'feature-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.featurePage = p;
                    render();
                }
                break;
            }
            case 'failed-summary-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.failedSummaryPage = p;
                    render();
                }
                break;
            }
            case 'inspect-scenario': {
                const scId = target.getAttribute('data-scenario-id');
                const failed = target.getAttribute('data-failed') === '1';
                if (scId) {
                    const nextTab = failed ? 'failures' : 'timeline';
                    snapshot.selection.scenarioId = scId;
                    snapshot.selection.tab = nextTab;
                    ui.selectedStepId = null;
                    postToHost({ type: 'selectScenario', scenarioId: scId, tab: nextTab });
                    render();
                }
                break;
            }
            case 'open-timeline-scenario': {
                const scId = target.getAttribute('data-scenario-id');
                const stepId = target.getAttribute('data-step-id');
                if (scId) {
                    snapshot.selection.scenarioId = scId;
                    snapshot.selection.tab = 'timeline';
                    ui.selectedStepId = stepId || null;
                    postToHost({ type: 'selectScenario', scenarioId: scId, tab: 'timeline', stepId: stepId || undefined });
                    render();
                }
                break;
            }
            case 'open-failure-scenario': {
                const scId = target.getAttribute('data-scenario-id');
                if (scId) {
                    snapshot.selection.scenarioId = scId;
                    snapshot.selection.tab = 'failures';
                    postToHost({ type: 'selectScenario', scenarioId: scId, tab: 'failures' });
                    render();
                }
                break;
            }
            case 'select-step': {
                const stepId = target.getAttribute('data-step-id');
                if (stepId) {
                    ui.selectedStepId = stepId;
                    if (snapshot.selection.scenarioId) {
                        postToHost({ type: 'selectScenario', scenarioId: snapshot.selection.scenarioId, tab: 'timeline', stepId });
                    }
                    render();
                }
                break;
            }
            case 'timeline-prev':
            case 'timeline-next': {
                if (!run) { break; }
                const list = getFilteredTimelineScenarios(run);
                if (!list.length) { break; }
                const explicitIdx = list.findIndex(s => s.id === snapshot.selection.scenarioId);
                const fallbackSc = explicitIdx >= 0 ? list[explicitIdx] : pickBestDefaultTimelineScenario(list);
                const curIdx = fallbackSc ? list.findIndex(s => s.id === fallbackSc.id) : 0;
                const nextIdx = action === 'timeline-prev' ? curIdx - 1 : curIdx + 1;
                if (nextIdx >= 0 && nextIdx < list.length) {
                    snapshot.selection.scenarioId = list[nextIdx].id;
                    ui.selectedStepId = null;
                    postToHost({ type: 'selectScenario', scenarioId: list[nextIdx].id, tab: 'timeline' });
                    render();
                }
                break;
            }
            case 'failure-prev':
            case 'failure-next': {
                if (!run) { break; }
                const failedList = getFilteredFailures(run);
                if (!failedList.length) { break; }
                const explicitIdx = failedList.findIndex(s => s.id === snapshot.selection.scenarioId);
                const curIdx = explicitIdx >= 0 ? explicitIdx : 0;
                const nextIdx = action === 'failure-prev' ? curIdx - 1 : curIdx + 1;
                if (nextIdx >= 0 && nextIdx < failedList.length) {
                    snapshot.selection.scenarioId = failedList[nextIdx].id;
                    postToHost({ type: 'selectScenario', scenarioId: failedList[nextIdx].id, tab: 'failures' });
                    render();
                }
                break;
            }
            case 'open-source': {
                const uri = target.getAttribute('data-uri');
                const lineAttr = target.getAttribute('data-line');
                const line = lineAttr ? parseInt(lineAttr, 10) : undefined;
                if (uri) {
                    postToHost({ type: 'openSource', uri, line: Number.isFinite(line) ? line : undefined });
                }
                break;
            }
            case 'open-step-impl': {
                const runId = target.getAttribute('data-run-id');
                const scenarioId = target.getAttribute('data-scenario-id');
                const stepId = target.getAttribute('data-step-id');
                if (runId && scenarioId && stepId) {
                    postToHost({ type: 'openStepImplementation', runId, scenarioId, stepId });
                }
                break;
            }
            case 'copy-text': {
                const text = target.getAttribute('data-text') || '';
                const label = target.getAttribute('data-label') || 'Text';
                flashCopiedButton(target);
                postToHost({ type: 'copyText', text, label });
                break;
            }
            case 'rerun-scenario': {
                const runId = target.getAttribute('data-run-id');
                const scenarioId = target.getAttribute('data-scenario-id');
                if (runId && scenarioId) {
                    postToHost({ type: 'rerunScenario', runId, scenarioId });
                }
                break;
            }
            case 'debug-scenario': {
                const runId = target.getAttribute('data-run-id');
                const scenarioId = target.getAttribute('data-scenario-id');
                if (runId && scenarioId) {
                    postToHost({ type: 'debugScenario', runId, scenarioId });
                }
                break;
            }
            case 'output-scope': {
                const scope = target.getAttribute('data-scope');
                if (scope === 'run' || scope === 'scenario') {
                    ui.outputScope = scope;
                    render();
                }
                break;
            }
        }
    });

    document.addEventListener('change', (e) => {
        const target = e.target;
        if (!target || !target.getAttribute) { return; }
        const action = target.getAttribute('data-action');
        if (action === 'select-run') {
            ui.selectedStepId = null;
            ui.failureClusterId = 'all';
            ui.regressionsOnly = false;
            postToHost({ type: 'selectRun', runId: target.value });
        } else if (action === 'select-compare-run') {
            postToHost({ type: 'selectCompareRun', compareRunId: target.value });
        } else if (action === 'select-timeline-scenario') {
            if (target.value) {
                snapshot.selection.scenarioId = target.value;
                ui.selectedStepId = null;
                postToHost({ type: 'selectScenario', scenarioId: target.value, tab: 'timeline' });
                render();
            }
        } else if (action === 'timeline-status-filter') {
            ui.timelineStatusFilter = target.value || 'all';
            render();
        } else if (action === 'timeline-sort') {
            const v = target.value || 'order';
            if (v === 'order' || v === 'slowest' || v === 'failures' || v === 'name') {
                ui.timelineSort = v;
                render();
            }
        } else if (action === 'map-page-size') {
            const sz = parseInt(target.value || '20', 10);
            const vKey = target.getAttribute('data-view') || 'list';
            if (Number.isFinite(sz) && sz > 0 && (vKey === 'list' || vKey === 'grid' || vKey === 'features')) {
                ui.mapPageSize[vKey] = sz;
                ui.mapPage = 1;
                render();
            }
        } else if (action === 'map-sort') {
            const v = target.value || 'default';
            if (v === 'default' || v === 'slowest' || v === 'failures' || v === 'name') {
                ui.mapSort = v;
                ui.mapPage = 1;
                render();
            }
        } else if (action === 'feature-sort') {
            const v = target.value || 'default';
            if (v === 'default' || v === 'failures' || v === 'slowest' || v === 'passRate' || v === 'name') {
                ui.featureSort = v;
                ui.featurePage = 1;
                render();
            }
        }
    });

    document.addEventListener('input', (e) => {
        const target = e.target;
        if (!target || !target.getAttribute) { return; }
        const action = target.getAttribute('data-action');
        if (action === 'map-search') {
            ui.mapSearch = target.value || '';
            ui.mapPage = 1;
            render();
        } else if (action === 'timeline-search') {
            ui.timelineSearch = target.value || '';
            render();
        } else if (action === 'failure-search') {
            ui.failureSearch = target.value || '';
            render();
        } else if (action === 'output-search') {
            ui.outputSearch = target.value || '';
            render();
        }
    });

    // Keyboard shortcuts (1/2/3 tabs, / focus search, ArrowLeft/ArrowRight on segmented control)
    document.addEventListener('keydown', (e) => {
        const target = e.target;
        const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
        const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';

        if (e.key === 'Escape' && ui.runPickerOpen) {
            ui.runPickerOpen = false;
            render();
            return;
        }
        if (!isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (e.key === '1' || e.key === '2' || e.key === '3') {
                const map = { '1': 'overview', '2': 'timeline', '3': 'failures' };
                const nextTab = map[e.key];
                snapshot.selection.tab = nextTab;
                postToHost({ type: 'selectTab', tab: nextTab });
                render();
                return;
            }
            if (e.key === '/') {
                const searchEl = document.querySelector('.main-content input[type="search"]');
                if (searchEl) {
                    e.preventDefault();
                    searchEl.focus();
                }
                return;
            }
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && snapshot.selection.tab === 'failures' && snapshot.selectedRun) {
                const failedList = getFilteredFailures(snapshot.selectedRun);
                if (failedList.length > 1) {
                    e.preventDefault();
                    const curIdx = Math.max(0, failedList.findIndex(s => s.id === snapshot.selection.scenarioId));
                    const nextIdx = e.key === 'ArrowDown'
                        ? Math.min(failedList.length - 1, curIdx + 1)
                        : Math.max(0, curIdx - 1);
                    if (nextIdx !== curIdx) {
                        snapshot.selection.scenarioId = failedList[nextIdx].id;
                        postToHost({ type: 'selectScenario', scenarioId: failedList[nextIdx].id, tab: 'failures' });
                        render();
                    }
                    return;
                }
            }
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && snapshot.selection.tab === 'timeline' && snapshot.selectedRun) {
                const sc = getSelectedScenario(snapshot.selectedRun, false);
                if (sc && sc.steps && sc.steps.length > 1) {
                    e.preventDefault();
                    const curIdx = Math.max(0, sc.steps.findIndex(s => s.id === ui.selectedStepId));
                    const nextIdx = e.key === 'ArrowDown'
                        ? Math.min(sc.steps.length - 1, curIdx + 1)
                        : Math.max(0, curIdx - 1);
                    if (nextIdx !== curIdx) {
                        ui.selectedStepId = sc.steps[nextIdx].id;
                        render();
                    }
                    return;
                }
            }
        }

        if (!target || target.getAttribute('role') !== 'tab') { return; }
        const order = ['overview', 'timeline', 'failures'];
        const current = target.getAttribute('data-tab');
        const idx = order.indexOf(current);
        if (idx === -1) { return; }
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const nextIdx = e.key === 'ArrowRight' ? (idx + 1) % order.length : (idx - 1 + order.length) % order.length;
            const nextTab = order[nextIdx];
            snapshot.selection.tab = nextTab;
            postToHost({ type: 'selectTab', tab: nextTab });
            render();
            const nextBtn = document.getElementById('tab-' + nextTab);
            if (nextBtn) { nextBtn.focus(); }
        }
    });

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || msg.protocolVersion !== PROTOCOL_VERSION) { return; }
        if (msg.type === 'snapshot' && msg.payload && typeof msg.payload === 'object') {
            const prevRunId = snapshot && snapshot.selectedRun ? snapshot.selectedRun.id : null;
            snapshot = msg.payload;
            const nextRunId = snapshot && snapshot.selectedRun ? snapshot.selectedRun.id : null;
            if (prevRunId !== nextRunId && snapshot.selection) {
                ui.selectedStepId = snapshot.selection.stepId || null;
            } else if (snapshot.selection && snapshot.selection.stepId && !ui.selectedStepId) {
                ui.selectedStepId = snapshot.selection.stepId;
            }
            render();
        }
    });

    window.addEventListener('unload', () => {
        if (liveClockInterval) {
            clearInterval(liveClockInterval);
            liveClockInterval = null;
        }
    });

    render();
    postToHost({ type: 'ready' });
})();`;
}
