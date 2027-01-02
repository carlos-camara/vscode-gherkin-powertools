/**
 * Client-side Overview tab renderer (hero pass-rate ring, live strip, comparison
 * deltas, insight tiles, Execution Map, Feature Breakdown, Failed Scenarios, and
 * Performance & Bottlenecks).
 */
export function getOverviewViewScript(): string {
    return `    function renderOverview(run) {
        const c = run.counts;
        const perf = run.performance;
        const delta = run.comparisonDelta;
        const failedTotal = c.failedTotal;
        const passRateNum = typeof c.passRatePercent === 'number' ? c.passRatePercent : null;
        const totalForRing = Math.max(1, c.total);

        // Multi-segment donut ring reconciled with progress bar & canonical status taxonomy
        const radius = 39;
        const circ = 2 * Math.PI * radius;
        const passArc = (c.passed / totalForRing) * circ;
        const failArc = (failedTotal / totalForRing) * circ;
        const skipArc = ((c.skipped + c.notExecuted + c.unknown + c.cancelled) / totalForRing) * circ;
        const runArc = (c.running / totalForRing) * circ;

        const totalForBar = Math.max(1, c.total);
        const pct = (n) => safePct((safeNum(n, 0) / totalForBar) * 100, 0, 100).toFixed(2) + '%';

        let bannerHtml = '';
        if (!snapshot.isWorkspaceTrusted) {
            bannerHtml = '<div class="banner warning" role="status" data-state-kind="unsupported"><div><strong>Restricted Mode:</strong> Test rerun and debug actions are disabled until this workspace is trusted.</div>' +
                '<button class="btn compact" type="button" data-action="open-manage-trust">Manage Workspace Trust</button></div>';
        }
        const rawProcMsg = formatProcessErrorHeadline(run.processError && run.processError.message);
        const isGenericProcMsg = !rawProcMsg || /^Execution process failed without diagnostic output\.?$/i.test(rawProcMsg);
        const isPartialRunError = c.executed > 0 && failedTotal > 0;
        if (run.processError && (!isGenericProcMsg || !(run.counts && run.counts.errored > 0))) {
            const displayProcMsg = rawProcMsg || 'Execution process failed without diagnostic output.';
            const inspectErrAction = (run.counts && run.counts.errored > 0) ? ' data-action="open-process-errors"' : ' data-action="select-tab" data-tab="failures"';
            const procBannerActions = isPartialRunError
                ? '<button class="btn compact" type="button"' + inspectErrAction + '>' + svgIcon('alert', 12) + '<span>Inspect Errors</span></button>'
                : '<button class="btn compact" type="button" data-action="toggle-output">' + svgIcon('terminal', 12) + '<span>View Output</span></button>' +
                  '<button class="btn compact" type="button" data-action="open-diagnostics">Diagnose Workspace</button>' +
                  '<button class="btn compact" type="button" data-action="open-execution-settings">Execution Settings</button>';
            bannerHtml += '<div class="banner error" role="alert" data-state-kind="process-error"><div><strong>Execution process error:</strong> ' + esc(displayProcMsg) + '</div>' +
                '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' + procBannerActions + '</div></div>';
        } else if (run.status === 'errored' && run.counts && run.counts.errored > 0) {
            const erroredN = run.counts.errored;
            bannerHtml += '<div class="banner error" role="alert" data-state-kind="process-error"><div><strong>Process / parser error in ' + erroredN + ' scenario' + (erroredN === 1 ? '' : 's') + ':</strong> The runner hit a syntax, hook, or process error outside normal step assertions.</div>' +
                '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                    '<button class="btn compact" type="button" data-action="open-process-errors">' + svgIcon('alert', 12) + '<span>Inspect Errors</span></button>' +
                '</div></div>';
        } else if (run.status === 'cancelled') {
            const cancelSummary = c.totalSelected > 0
                ? ('completed ' + c.completed + ' of ' + c.totalSelected + ' selected test cases.')
                : 'cancelled before any scenarios were reported.';
            bannerHtml += '<div class="banner warning" role="status" data-state-kind="cancelled"><div><strong>Execution cancelled:</strong> ' + esc(cancelSummary) + '</div>' +
                '<button class="btn compact" type="button" data-action="toggle-output">' + svgIcon('terminal', 12) + '<span>View Output</span></button></div>';
        } else if (!run.isActive && run.scenarios.length === 0) {
            bannerHtml += '<div class="banner warning" role="status" data-state-kind="no-results"><div><strong>No scenarios reported:</strong> The run completed without emitting any scenario or Scenario Outline results.</div>' +
                '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                    '<button class="btn compact" type="button" data-action="toggle-output">' + svgIcon('terminal', 12) + '<span>View Output</span></button>' +
                    '<button class="btn compact" type="button" data-action="open-diagnostics">Diagnose Workspace</button>' +
                    '<button class="btn compact" type="button" data-action="open-testing-view">Open Testing View</button>' +
                '</div></div>';
        } else if (!run.isActive && c.unreportedSelected > 0) {
            bannerHtml += '<div class="banner warning" role="status"><div><strong>Incomplete execution:</strong> ' + c.unreportedSelected + ' of ' + c.selected + ' selected test case' + (c.unreportedSelected === 1 ? ' was' : 's were') + ' never reported by the runner.</div></div>';
        } else if (run.availability && run.availability.allSourcesMissing && run.scenarios.length > 0) {
            bannerHtml += '<div class="banner warning" role="status"><div><strong>Source locations unavailable:</strong> this run did not report source file URIs; source navigation and rerun actions are disabled.</div></div>';
        }
        if (run.hasDeletedSources) {
            bannerHtml += '<div class="banner warning" role="status"><div><strong>Source file deleted after run:</strong> historical results and row values are preserved unchanged; navigation is disabled for missing files.</div></div>';
        } else if (run.hasStaleSources) {
            bannerHtml += '<div class="banner warning" role="status"><div><strong>Source file edited after run:</strong> historical results and row values are preserved unchanged; source line navigation may be stale.</div></div>';
        }

        // In-session comparison pills + baseline picker
        const comparableRuns = run.comparableRuns || [];
        let deltaHtml = '';
        if (delta || comparableRuns.length > 0) {
            const pills = [];
            if (comparableRuns.length > 0) {
                pills.push(
                    '<select class="compare-select" data-action="select-compare-run" aria-label="Compare against previous run">' +
                        comparableRuns.map(cr =>
                            '<option value="' + esc(cr.id) + '"' + (delta && delta.previousRunId === cr.id ? ' selected' : '') + '>vs Run #' + cr.sequenceNumber + '</option>'
                        ).join('') +
                    '</select>'
                );
            }
            if (delta && delta.comparability === 'non_comparable') {
                const reasonText = (delta.comparabilityReasons || []).join(', ').replace(/_/g, ' ') || 'incompatible runs';
                pills.push('<span class="meta-pill delta-warn" title="Run #' + delta.previousSequenceNumber + ' is not comparable (' + esc(reasonText) + '); percentage and timing deltas are suppressed">Not comparable</span>');
            } else if (delta && delta.comparability === 'partial') {
                pills.push('<span class="meta-pill delta-warn" title="Partial comparison over ' + delta.matchedCount + ' common case(s); wall-clock delta omitted because selection scopes differ">Partial · ' + delta.matchedCount + ' common</span>');
            }
            if (delta && delta.regressionScenarioIds.length > 0) {
                pills.push('<button type="button" class="meta-pill delta-bad clickable" data-action="open-regressions" title="Passed in Run #' + delta.previousSequenceNumber + ' and failed here (among ' + delta.passRateDenominator + ' common evaluated)">▲ ' + delta.regressionScenarioIds.length + ' Regression' + (delta.regressionScenarioIds.length === 1 ? '' : 's') + '</button>');
            }
            if (delta && delta.fixedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill delta-good" title="Failed in Run #' + delta.previousSequenceNumber + ' and passed here (among ' + delta.passRateDenominator + ' common evaluated)">' + svgIcon('check', 11) + ' ' + delta.fixedScenarioIds.length + ' Fixed</span>');
            }
            if (delta && delta.xfailScenarioIds && delta.xfailScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Expected failures (xfail) unchanged from Run #' + delta.previousSequenceNumber + '">' + delta.xfailScenarioIds.length + ' xfail</span>');
            }
            if (delta && delta.outcomeTransitions && delta.outcomeTransitions.length > 0) {
                const label = delta.isCrossFramework ? 'Parity diff' : 'Outcome change';
                pills.push('<span class="meta-pill delta-warn" title="Explicit outcome or annotation changes vs Run #' + delta.previousSequenceNumber + '">' + delta.outcomeTransitions.length + ' ' + label + (delta.outcomeTransitions.length === 1 ? '' : 's') + '</span>');
            }
            if (delta && delta.addedScenarioIds && delta.addedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Present in this run but not in Run #' + delta.previousSequenceNumber + '">+' + delta.addedScenarioIds.length + ' Added</span>');
            }
            if (delta && delta.removedScenarioIds && delta.removedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Present in Run #' + delta.previousSequenceNumber + ' but removed or renamed here">-' + delta.removedScenarioIds.length + ' Removed</span>');
            }
            if (delta && delta.notSelectedScenarioIds && delta.notSelectedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Present in Run #' + delta.previousSequenceNumber + ' but not selected or not executed in this run">' + delta.notSelectedScenarioIds.length + ' Not selected</span>');
            }
            if (delta && delta.unknownScenarioIds && delta.unknownScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Common case(s) with skipped, cancelled, or unknown status in either run">' + delta.unknownScenarioIds.length + ' Unknown</span>');
            }
            if (delta && delta.ambiguousScenarioIds && delta.ambiguousScenarioIds.length > 0) {
                pills.push('<span class="meta-pill delta-warn" title="' + delta.ambiguousScenarioIds.length + ' test case(s) had duplicate identities against Run #' + delta.previousSequenceNumber + ' and were not guessed">⚠ ' + delta.ambiguousScenarioIds.length + ' Ambiguous</span>');
            }
            if (delta && delta.comparability !== 'non_comparable' && typeof delta.passRateDelta === 'number' && delta.passRateDelta !== 0 && delta.passRateDenominator > 0) {
                const up = delta.passRateDelta > 0;
                pills.push('<span class="meta-pill ' + (up ? 'delta-good' : 'delta-bad') + '" title="Common pass rate: ' + delta.commonCurrentPassed + '/' + delta.passRateDenominator + ' vs ' + delta.commonPreviousPassed + '/' + delta.passRateDenominator + ' in Run #' + delta.previousSequenceNumber + '">' + (up ? '+' : '') + delta.passRateDelta + '% (' + delta.passRateDenominator + ' common)</span>');
            }
            if (delta && delta.comparability === 'full' && typeof delta.wallClockDeltaMs === 'number' && Math.abs(delta.wallClockDeltaMs) >= 10) {
                const faster = delta.wallClockDeltaMs < 0;
                pills.push('<span class="meta-pill ' + (faster ? 'delta-good' : '') + '" title="Full-run wall-clock delta vs Run #' + delta.previousSequenceNumber + '">' + (faster ? '-' + fmtMs(Math.abs(delta.wallClockDeltaMs)) + ' wall-clock' : '+' + fmtMs(delta.wallClockDeltaMs) + ' wall-clock') + '</span>');
            } else if (delta && delta.comparability === 'partial' && typeof delta.commonAccumulatedDurationDeltaMs === 'number' && Math.abs(delta.commonAccumulatedDurationDeltaMs) >= 10 && delta.commonMeasuredDurationCount > 0) {
                const faster = delta.commonAccumulatedDurationDeltaMs < 0;
                const partialTimingTitle = 'Accumulated scenario time across ' + delta.commonMeasuredDurationCount + '/' + delta.matchedCount + ' common measured cases (wall-clock omitted due to partial selection)';
                pills.push('<span class="meta-pill ' + (faster ? 'delta-good' : '') + '" title="' + esc(partialTimingTitle) + '">' + (faster ? '-' + fmtMs(Math.abs(delta.commonAccumulatedDurationDeltaMs)) : '+' + fmtMs(delta.commonAccumulatedDurationDeltaMs)) + ' acc. (' + delta.commonMeasuredDurationCount + '/' + delta.matchedCount + ' common)</span>');
            }
            if (pills.length > 0) {
                deltaHtml = '<div class="hero-deltas" role="group" aria-label="Comparison with previous run">' + pills.join('') + '</div>';
            }
        }

        const avail = run.availability || null;
        const canBatchRerun = Boolean(snapshot.isWorkspaceTrusted && failedTotal > 0 && !run.isActive && (!avail || avail.hasRerunnableFailures));
        const canRerunWholeRun = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && run.scenarios.length > 0 && (!avail || avail.hasRerunnableScenarios));
        const batchRerunDisabledReason = !snapshot.isWorkspaceTrusted
            ? 'Disabled in untrusted workspace'
            : (run.isActive
                ? 'Unavailable while execution is running'
                : (avail && !avail.hasRerunnableFailures
                    ? (avail.allSourcesMissing ? 'Source locations unavailable for failed scenarios' : (!run.capabilities.outlineExampleGranularity ? 'Precise outline example rerun is not supported by this framework' : 'No rerunnable failed scenarios available'))
                    : 'Unavailable'));
        const topCum = (run.cumulativeStepCosts || []).find(s => s.measuredCount > 0) || null;

        // Live "Now Running" strip during active runs
        let liveRunningStripHtml = '';
        if (run.isActive) {
            const runningSc = run.scenarios.find(s => s.status === 'running' || s.status === 'starting');
            if (runningSc) {
                const runningStep = (runningSc.steps || []).find(st => st.status === 'running');
                const liveStartTs = (runningStep && typeof runningStep.startTime === 'number')
                    ? runningStep.startTime
                    : (typeof runningSc.startTime === 'number' ? runningSc.startTime : null);
                const liveStepLabel = runningStep
                    ? ' › ' + (runningStep.keyword ? runningStep.keyword + ' ' : '') + runningStep.text
                    : '';
                liveRunningStripHtml = '<button type="button" class="hero-live-strip" data-action="open-timeline-scenario" data-scenario-id="' + esc(runningSc.id) + '" title="Inspect live scenario in Timeline">' +
                    '<span class="live-dot" aria-hidden="true"></span>' +
                    '<span class="hero-live-text"><strong>' + esc(formatScenarioTitle(runningSc)) + '</strong>' +
                        (liveStepLabel ? '<span class="hero-live-step">' + esc(liveStepLabel) + '</span>' : '') +
                    '</span>' +
                    (liveStartTs !== null && Number.isFinite(liveStartTs)
                        ? '<span class="hero-live-timer" data-live-step-start="' + Math.floor(liveStartTs) + '">' + esc(fmtMs(Math.max(0, Date.now() - liveStartTs))) + '</span>'
                        : '') +
                    '<span style="color:var(--ei-muted);display:inline-flex;">' + svgIcon('chevronRight', 12) + '</span>' +
                '</button>';
            }
        }

        const secondaryResultFilterHtml = c.skipped > 0
            ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'skipped' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'skipped' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="skipped" title="Filter Execution Map by skipped scenarios">' + c.skipped + ' skipped</button>'
            : (c.unknown > 0
                ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'unknown' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'unknown' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="unknown" title="Filter Execution Map by unknown outcome scenarios">' + c.unknown + ' unknown</button>'
                : (c.notExecuted > 0
                    ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'not_executed' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'not_executed' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="not_executed" title="Filter Execution Map by not executed scenarios">' + c.notExecuted + ' not executed</button>'
                    : (c.cancelled > 0
                        ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'cancelled' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'cancelled' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="cancelled" title="Filter Execution Map by cancelled scenarios">' + c.cancelled + ' cancelled</button>'
                        : (c.pending > 0
                            ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'pending' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'pending' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="pending" title="Filter Execution Map by pending scenarios">' + c.pending + ' pending</button>'
                            : ''))));

        const heroBentoHtml = '<section class="hero-bento" aria-label="Run overview">' +
            '<div class="hero-card tone-' + safeCssToken(run.status) + '">' +
                '<div class="ring-box" role="group" aria-label="Pass rate ' + (passRateNum !== null ? passRateNum + '%' : 'unavailable') + '">' +
                    '<svg class="ring-svg" width="96" height="96" viewBox="0 0 96 96" role="img" aria-label="' + escAttr('Execution breakdown: ' + (passRateNum !== null ? passRateNum + '% pass rate, ' : 'pass rate unavailable, ') + c.passed + ' passed, ' + failedTotal + ' failed, ' + c.running + ' running, ' + c.skipped + ' skipped') + '">' +
                        '<circle class="ring-track" cx="48" cy="48" r="' + radius + '"/>' +
                        (passArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-passed)" stroke-dasharray="' + passArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="0"/>' : '') +
                        (failArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-failed)" stroke-dasharray="' + failArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="' + (-passArc).toFixed(1) + '"/>' : '') +
                        (runArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-running)" stroke-dasharray="' + runArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="' + (-(passArc + failArc)).toFixed(1) + '"/>' : '') +
                        (skipArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-skipped)" stroke-dasharray="' + skipArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="' + (-(passArc + failArc + runArc)).toFixed(1) + '"/>' : '') +
                    '</svg>' +
                    '<div class="ring-center">' +
                        '<div class="ring-pct">' + (passRateNum !== null ? passRateNum + '%' : '—') + '</div>' +
                        '<div class="ring-sub">' + (passRateNum !== null ? 'Pass Rate' : (c.total === 0 ? 'No Tests' : '0 Executed')) + '</div>' +
                    '</div>' +
                '</div>' +
                '<div style="min-width:0;">' +
                    '<div class="hero-title-row">' +
                        '<h2 class="hero-title" id="ei-hero-run-title" title="' + escAttr(formatBoundedTooltip((run.name && run.name.trim()) ? run.name.trim() : ('Run #' + run.sequenceNumber))) + '">' + esc(formatBoundedCellText((run.name && run.name.trim()) ? run.name.trim() : ('Run #' + run.sequenceNumber), 140)) + '</h2>' +
                        '<span style="font-size:11.5px;color:var(--ei-muted);">' + esc(new Date(run.startTime).toLocaleTimeString()) + '</span>' +
                    '</div>' +
                    '<div class="hero-meta">' +
                        '<span>' + esc(run.framework + (run.fingerprint && run.fingerprint.frameworkVersion ? ' ' + run.fingerprint.frameworkVersion : '')) + (run.mode === 'debug' ? ' · Debug' : '') + '</span>' +
                        (run.workspaceName ? '<span>· ' + esc(run.workspaceName) + '</span>' : '') +
                        '<span title="Completed ' + c.completed + ' of ' + c.total + ' · Executed ' + c.executed + ' · Discovered ' + c.discovered + ' · Selected ' + c.selected + '">· <strong>' + c.completed + '/' + c.total + '</strong> (' + c.progressPercent + '%) · ' + c.executed + ' executed' + (c.discovered !== c.selected ? ' · ' + c.discovered + ' discovered / ' + c.selected + ' selected' : '') + '</span>' +
                        (run.selection && run.selection.filterSummary
                            ? '<span title="' + escAttr('Active selection filter: ' + formatBoundedTooltip(run.selection.filterSummary)) + '">· Filter: ' + esc(formatBoundedCellText(run.selection.filterSummary, 80)) + '</span>'
                            : '') +
                        (run.fingerprint
                            ? (function () {
                                const fp = run.fingerprint;
                                const fpCopy = fp.id + ' · ' + fp.framework + ' ' + (fp.frameworkVersion || '(version unknown)') + ' · project ' + (fp.project || 'Unknown') + ' · profile ' + fp.profile + ' · ' + fp.selection.kind + ' (' + fp.selection.selectedCount + ' selected)' + (fp.selection.safeFilters.length > 0 ? (' · filters: ' + fp.selection.safeFilters.join(' ')) : '') + (fp.selection.omittedUnsafeArgs ? ' · unsafe/arbitrary args omitted' : '');
                                return '<button type="button" class="meta-pill clickable" style="padding:0 6px;font-size:10.5px;font-family:var(--ei-mono);" data-action="copy-text" data-label="Execution fingerprint" data-text="' + esc(fpCopy) + '" title="' + esc('Click to copy execution fingerprint — ' + fpCopy) + '">' + esc(fp.id) + '</button>';
                            })()
                            : '') +
                    '</div>' +
                    '<div class="progress-track" role="progressbar" aria-labelledby="ei-hero-run-title" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + Math.round(c.progressPercent) + '" aria-valuetext="' + escAttr(c.completed + ' of ' + c.total + ' scenarios completed (' + Math.round(c.progressPercent) + '%)') + '">' +
                        '<div class="progress-seg-passed" style="width:' + pct(c.passed) + '"></div>' +
                        '<div class="progress-seg-failed" style="width:' + pct(c.failed) + '"></div>' +
                        '<div class="progress-seg-errored" style="width:' + pct(c.errored) + '"></div>' +
                        '<div class="progress-seg-running" style="width:' + pct(c.running) + '"></div>' +
                        '<div class="progress-seg-skipped" style="width:' + pct(c.skipped + (c.notExecuted || 0) + (c.unknown || 0)) + '"></div>' +
                        '<div class="progress-seg-cancelled" style="width:' + pct(c.cancelled) + '"></div>' +
                    '</div>' +
                    liveRunningStripHtml +
                    '<div class="hero-footer">' +
                        (deltaHtml || '<span></span>') +
                        '<div class="hero-cta-row">' +
                            (failedTotal > 0
                                ? '<button class="btn compact primary" type="button" data-action="rerun-failed" data-run-id="' + esc(run.id) + '"' + (canBatchRerun ? '' : ' disabled title="' + esc(batchRerunDisabledReason) + '"') + '>' + svgIcon('refresh', 12) + '<span>Rerun Failed (' + failedTotal + ')</span></button>' +
                                  (canRerunWholeRun ? '<button class="btn compact" type="button" data-action="rerun-run" data-run-id="' + esc(run.id) + '" title="Re-run all targets in this execution">' + svgIcon('play', 11) + '<span>Rerun All</span></button>' : '') +
                                  '<button class="btn compact danger" type="button" data-action="select-tab" data-tab="failures">' + svgIcon('alert', 12) + '<span>Failures</span></button>'
                                : (canRerunWholeRun ? '<button class="btn compact primary" type="button" data-action="rerun-run" data-run-id="' + esc(run.id) + '" title="Re-run this execution">' + svgIcon('refresh', 12) + '<span>Rerun</span></button>' : '') +
                                  '<button class="btn compact" type="button" data-action="select-tab" data-tab="timeline">Explore Timeline</button>') +
                        '</div>' +
                    '</div>' +
                '</div>' +
            '</div>' +
            '<div class="insights-bento" role="region" aria-label="Key execution insights">' +
                '<div class="insight-tile" tabindex="0" data-hover-insight="results">' +
                    '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-passed);">' + svgIcon('check', 12) + '</span><span>Results</span></span><span style="display:inline-flex;align-items:center;gap:4px;">' + secondaryResultFilterHtml + '<span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></span></div>' +
                    '<div class="results-split">' +
                        '<button type="button" class="result-stat-btn' + (ui.mapFilter === 'passed' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'passed' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="passed">' +
                            '<span class="result-stat-num" style="color:var(--ei-passed);">' + c.passed + '</span>' +
                            '<span class="result-stat-cap">passed</span>' +
                        '</button>' +
                        '<span class="results-divider" aria-hidden="true"></span>' +
                        '<button type="button" class="result-stat-btn' + (ui.mapFilter === 'failed' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'failed' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="failed">' +
                            '<span class="result-stat-num" style="color:' + (failedTotal > 0 ? 'var(--ei-failed)' : 'var(--ei-muted)') + ';">' + failedTotal + '</span>' +
                            '<span class="result-stat-cap">failed</span>' +
                        '</button>' +
                    '</div>' +
                '</div>' +
                (function () {
                    const overheadMs = (
                        !perf.hasParallelOverlap &&
                        !perf.timingIncomplete &&
                        run.capabilities.stepDurations &&
                        perf.totalSteps > 0 &&
                        perf.measuredSteps === perf.totalSteps &&
                        typeof run.durationMs === 'number' &&
                        typeof perf.totalMeasuredStepDurationMs === 'number' &&
                        run.durationMs > perf.totalMeasuredStepDurationMs + 20
                    )
                        ? (run.durationMs - perf.totalMeasuredStepDurationMs)
                        : null;
                    const subParts = [
                        perf.wallClockDurationMs === undefined && !run.capabilities.stepDurations && !run.capabilities.stepTimestamps
                            ? 'Timing unsupported'
                            : timingProvenanceLabel(perf.wallClockTimingSource)
                    ];
                    if (perf.hasParallelOverlap && typeof perf.accumulatedScenarioDurationMs === 'number') {
                        subParts.push('Parallel · ' + fmtMs(perf.accumulatedScenarioDurationMs) + ' acc.');
                    } else if (typeof perf.totalMeasuredStepDurationMs === 'number') {
                        subParts.push(fmtMs(perf.totalMeasuredStepDurationMs) + ' acc. steps');
                    }
                    if (perf.throughputScenariosPerSec) { subParts.push(perf.throughputScenariosPerSec + ' sc/s'); }
                    if (overheadMs !== null && !run.isActive) { subParts.push(fmtMs(overheadMs) + ' overhead'); }
                    else if (!perf.throughputScenariosPerSec && !perf.hasParallelOverlap && perf.totalScenarios > 0) { subParts.push(perf.measuredScenarios + '/' + perf.totalScenarios + ' measured'); }
                    return '<div class="insight-tile" tabindex="0" data-hover-insight="wallclock">' +
                        '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-running);">' + svgIcon('clock', 12) + '</span><span>Wall-Clock</span></span><span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></div>' +
                        '<div class="kpi-value" data-live-wall-clock="1">' + esc(fmtMs(perf.wallClockDurationMs)) + '</div>' +
                        '<div class="kpi-sub">' + esc(subParts.join(' · ')) + '</div>' +
                    '</div>';
                })() +
                (function () {
                    const p50 = perf.medianScenarioDurationMs;
                    const p95 = perf.p95ScenarioDurationMs;
                    const p50Share = (typeof p50 === 'number' && typeof p95 === 'number' && p95 > 0)
                        ? Math.max(4, Math.min(100, Math.round((p50 / p95) * 100)))
                        : 0;
                    const latencySub = perf.measuredScenarios > 0
                        ? (timingProvenanceLabel(perf.scenarioTimingSource) + ' · avg ' + fmtMs(perf.averageScenarioDurationMs) + ' · max ' + fmtMs(perf.maxScenarioDurationMs))
                        : (c.total === 0
                            ? 'No test cases selected'
                            : (!run.capabilities.stepDurations && !run.capabilities.stepTimestamps ? 'Timing unsupported' : 'Timing unavailable'));
                    return '<div class="insight-tile" tabindex="0" data-hover-insight="latency">' +
                        '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-purple);">' + svgIcon('activity', 12) + '</span><span>Latency</span></span><span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></div>' +
                        '<div class="latency-pair">' +
                            '<span class="latency-item"><span class="latency-num">' + esc(fmtMs(p50)) + '</span><span class="latency-tag">P50</span></span>' +
                            '<span style="color:var(--ei-muted);opacity:0.4;">·</span>' +
                            '<span class="latency-item"><span class="latency-num">' + esc(fmtMs(p95)) + '</span><span class="latency-tag">P95</span></span>' +
                        '</div>' +
                        (p50Share > 0
                            ? '<div class="micro-bar-track"><div class="micro-bar-fill" style="width:' + p50Share + '%;background:var(--ei-purple);"></div></div>'
                            : '') +
                        '<div class="kpi-sub">' + esc(latencySub) + '</div>' +
                    '</div>';
                })() +
                (topCum
                    ? '<button type="button" class="insight-tile" data-hover-insight="bottleneck" data-action="open-timeline-scenario" data-scenario-id="' + esc(topCum.sampleScenarioId) + '" data-step-id="' + esc(topCum.sampleStepId) + '">' +
                        '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-amber);">' + svgIcon('zap', 12) + '</span><span>Top Bottleneck</span></span><span class="bottleneck-pill">' + topCum.sharePercent + '%' + svgIcon('chevronRight', 11) + '</span></div>' +
                        '<div class="kpi-value">' + esc(fmtMs(topCum.totalDurationMs)) + '</div>' +
                        '<div class="micro-bar-track"><div class="micro-bar-fill" style="width:' + safePct(Math.round(safeNum(topCum.sharePercent, 0)), 5, 100) + '%;background:var(--ei-amber);"></div></div>' +
                        '<div class="kpi-sub">' + topCum.measuredCount + '/' + topCum.callCount + ' measured · ' + esc(topCum.displayLabel || topCum.stepText) + '</div>' +
                      '</button>'
                    : (function () {
                        const failTileSub = failedTotal > 0
                            ? 'similar failure groups'
                            : (c.total === 0
                                ? 'no tests selected'
                                : (c.executed === 0 && run.status === 'errored'
                                    ? 'process error before tests'
                                    : (c.executed === 0 && run.status === 'cancelled'
                                        ? 'cancelled before tests'
                                        : (c.executed === 0
                                            ? '0 executed'
                                            : (avail && avail.isIncompleteRun ? 'incomplete run' : 'clean execution')))));
                        const failTileInner =
                            '<div class="kpi-label"><span class="kpi-label-left"><span style="color:' + (failedTotal > 0 ? 'var(--ei-failed)' : (failTileSub === 'clean execution' ? 'var(--ei-passed)' : 'var(--ei-muted)')) + ';">' + svgIcon('alert', 12) + '</span><span>Similar Failures</span></span><span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></div>' +
                            '<div class="kpi-value">' + (run.failureClusters ? run.failureClusters.length : 0) + '</div>' +
                            '<div class="kpi-sub">' + esc(failTileSub) + '</div>';
                        return failedTotal > 0
                            ? '<button type="button" class="insight-tile" data-hover-insight="errors" data-action="select-tab" data-tab="failures" aria-label="Open similar failures tab">' + failTileInner + '</button>'
                            : '<div class="insight-tile" tabindex="0" data-hover-insight="errors">' + failTileInner + '</div>';
                    })()) +
            '</div>' +
        '</section>';

        // Execution Map
        const q = ui.mapSearch.trim().toLowerCase();
        const activeTag = ui.mapTagFilter;
        const searchAndTagFiltered = run.scenarios.filter(sc => {
            if (activeTag) {
                const scTags = sc.tags || [];
                if (!scTags.includes(activeTag)) { return false; }
            }
            if (q) {
                const tagsStr = (sc.tags && sc.tags.length) ? (' ' + sc.tags.join(' ')) : '';
                const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + tagsStr).toLowerCase();
                if (!hay.includes(q)) { return false; }
            }
            return true;
        });
        const filtered = searchAndTagFiltered.filter(sc => {
            if (ui.mapFilter !== 'all') {
                if (ui.mapFilter === 'failed') {
                    if (!isFail(sc.status)) { return false; }
                } else if (sc.status !== ui.mapFilter) {
                    return false;
                }
            }
            return true;
        });

        const mapFailedInFiltered = filtered.filter(sc => isFail(sc.status)).length;
        const mapCanSortByFailures = mapFailedInFiltered > 0 && mapFailedInFiltered < filtered.length;
        if (!mapCanSortByFailures && ui.mapSort === 'failures') {
            ui.mapSort = 'default';
        }
        const hasActiveFilter = Boolean(ui.mapFilter !== 'all' || q || activeTag || ui.mapSort !== 'default');
        const statusRank = (st) => {
            if (isFail(st)) { return 0; }
            if (st === 'running' || st === 'starting') { return 1; }
            if (st === 'skipped' || st === 'cancelled') { return 2; }
            if (st === 'pending') { return 3; }
            return 4;
        };
        const sortedFiltered = ui.mapSort === 'default'
            ? filtered
            : filtered.slice().sort((a, b) => {
                if (ui.mapSort === 'slowest') {
                    return (b.durationMs || -1) - (a.durationMs || -1);
                }
                if (ui.mapSort === 'failures') {
                    const rDiff = statusRank(a.status) - statusRank(b.status);
                    return rDiff !== 0 ? rDiff : ((b.durationMs || -1) - (a.durationMs || -1));
                }
                if (ui.mapSort === 'name') {
                    return formatScenarioTitle(a).localeCompare(formatScenarioTitle(b));
                }
                return 0;
            });

        const resolvedMapView = ui.mapViewMode === 'auto'
            ? (sortedFiltered.length > 0 && sortedFiltered.length <= 18 ? 'list' : 'grid')
            : ui.mapViewMode;

        const distinctFeatures = new Set(run.scenarios.map(s => s.featureName || 'Feature')).size;
        let slowestScId = null;
        let slowestScDur = 0;
        for (const sc of run.scenarios) {
            if (typeof sc.durationMs === 'number' && sc.durationMs > slowestScDur) {
                slowestScDur = sc.durationMs;
                slowestScId = sc.id;
            }
        }
        const markSlowest = run.scenarios.length > 1 && slowestScDur > 0;

        const renderCell = (sc) => {
            const isSlowest = markSlowest && sc.id === slowestScId;
            const title = formatBoundedTooltip(sc.featureName + ' › ' + formatScenarioTitle(sc) + ' · ' + statusLabel(sc.status) + (sc.durationMs !== undefined ? ' · ' + fmtMs(sc.durationMs) : '') + (isSlowest ? ' · Slowest' : ''));
            const isSel = snapshot.selection.scenarioId === sc.id;
            return '<button type="button" class="map-cell ' + safeCssToken(sc.status) + (isSel ? ' selected' : '') + (isSlowest ? ' slowest' : '') + '" ' +
                'role="option" data-map-nav-item="1" data-row-key="' + escAttr(sc.id) + '" aria-selected="' + (isSel ? 'true' : 'false') + '" ' +
                'data-action="inspect-scenario" data-hover-scenario="' + escAttr(sc.id) + '" data-scenario-id="' + escAttr(sc.id) + '" data-failed="' + (isFail(sc.status) ? '1' : '0') + '"' + (isSlowest ? ' data-slowest="1"' : '') + ' ' +
                'aria-label="' + escAttr(title) + '">' + statusSymbol(sc.status) + '</button>';
        };

        const renderListCard = (sc, hideFeatureSub) => {
            const isSlowest = markSlowest && sc.id === slowestScId;
            const isSel = snapshot.selection.scenarioId === sc.id;
            const hasExampleLabel = Boolean(sc.isOutlineExample && sc.exampleLabel);
            const cardPrimaryTitle = hasExampleLabel ? sc.scenarioName : formatScenarioTitle(sc);
            const showSub = hasExampleLabel || (!hideFeatureSub && distinctFeatures > 1);
            const cardSubText = hasExampleLabel
                ? (hideFeatureSub || distinctFeatures <= 1
                    ? sc.exampleLabel
                    : (sc.exampleLabel + ' · ' + sc.featureName))
                : sc.featureName;
            const maxTitleChars = getOutlineCellMaxChars();
            const annLabel = outcomeAnnotationLabel(sc.outcomeAnnotation);
            const nonStepOriginLabel = (sc.failureOrigin && sc.failureOrigin !== 'step')
                ? failureOriginLabel(sc.failureOrigin, sc.failurePhase)
                : '';
            const cardBadgeHtml = annLabel
                ? '<span class="meta-pill" style="padding:0 5px;font-size:9.5px;">' + esc(annLabel) + '</span>'
                : (nonStepOriginLabel
                    ? '<span class="meta-pill status-errored" style="padding:0 5px;font-size:9.5px;">' + esc(nonStepOriginLabel) + '</span>'
                    : '');
            return '<button type="button" class="map-list-card ' + safeCssToken(sc.status) + (isSel ? ' selected' : '') + '" ' +
                'role="option" data-map-nav-item="1" data-row-key="' + escAttr(sc.id) + '" aria-selected="' + (isSel ? 'true' : 'false') + '" ' +
                'data-action="inspect-scenario" data-hover-scenario="' + escAttr(sc.id) + '" data-scenario-id="' + escAttr(sc.id) + '" data-failed="' + (isFail(sc.status) ? '1' : '0') + '"' + (isSlowest ? ' data-slowest="1"' : '') + '>' +
                '<span class="map-card-badge ' + safeCssToken(sc.status) + '" aria-hidden="true">' + statusSymbol(sc.status) + '</span>' +
                '<span class="map-card-body">' +
                    '<div class="map-card-name" title="' + esc(formatBoundedTooltip(formatScenarioTitle(sc))) + '">' + esc(formatBoundedCellText(cardPrimaryTitle, maxTitleChars)) + (cardBadgeHtml ? ' ' + cardBadgeHtml : '') + '</div>' +
                    (showSub ? '<div class="map-card-sub" title="' + esc(formatBoundedTooltip(cardSubText)) + '">' + esc(formatBoundedCellText(cardSubText, 88)) + '</div>' : '') +
                '</span>' +
                (sc.durationMs !== undefined
                    ? '<span class="map-card-dur' + (isSlowest ? ' slowest' : '') + '" title="' + (isSlowest ? 'Slowest scenario in this run' : 'Scenario duration') + '">' + esc(fmtMs(sc.durationMs)) + '</span>'
                    : '') +
            '</button>';
        };

        let mapBodyHtml = '';
        let mapPaginationHtml = '';
        if (sortedFiltered.length === 0) {
            const emptyMapMsg = run.scenarios.length === 0
                ? (c.selected > 0
                    ? ('No scenario events were reported by the runner (' + c.selected + ' test case' + (c.selected === 1 ? '' : 's') + ' selected).')
                    : 'No test cases were selected or discovered in this run.')
                : 'No test cases match the current filter.';
            mapBodyHtml = '<div style="color:var(--ei-muted);font-size:12px;padding:10px 0;">' + esc(emptyMapMsg) + '</div>';
        } else if (resolvedMapView === 'features') {
            const groups = new Map();
            for (const sc of sortedFiltered) {
                const key = sc.featureName || 'Feature';
                if (!groups.has(key)) { groups.set(key, []); }
                groups.get(key).push(sc);
            }
            const groupEntries = Array.from(groups.entries());
            if (ui.mapSort === 'slowest') {
                groupEntries.sort((a, b) => {
                    const durA = a[1].reduce((acc, s) => acc + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0);
                    const durB = b[1].reduce((acc, s) => acc + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0);
                    return durB - durA;
                });
            } else if (ui.mapSort === 'failures') {
                groupEntries.sort((a, b) => {
                    const failA = a[1].filter(s => isFail(s.status)).length;
                    const failB = b[1].filter(s => isFail(s.status)).length;
                    return failB - failA;
                });
            } else if (ui.mapSort === 'name') {
                groupEntries.sort((a, b) => a[0].localeCompare(b[0]));
            }
            const pageSize = ui.mapPageSize.features || 5;
            const totalPages = Math.max(1, Math.ceil(groupEntries.length / pageSize));
            const curPage = Math.max(1, Math.min(totalPages, ui.mapPage));
            ui.mapPage = curPage;
            const startIdx = (curPage - 1) * pageSize;
            const pageGroups = groupEntries.slice(startIdx, startIdx + pageSize);
            const totalInPage = pageGroups.reduce((acc, g) => acc + g[1].length, 0);
            const useCardsInGroups = totalInPage <= 40;

            const MAX_FEATURE_GROUP_CELLS = 200;
            for (const [featureName, list] of pageGroups) {
                const gPassed = list.filter(s => s.status === 'passed').length;
                const gFailed = list.filter(s => isFail(s.status)).length;
                const gDur = list.reduce((acc, s) => acc + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0);
                const gMeta = gPassed + ' passed' + (gFailed > 0 ? ' · <span style="color:var(--ei-failed);font-weight:600;">' + gFailed + ' failed</span>' : '') + (gDur > 0 ? ' · ' + esc(fmtMs(gDur)) : '');
                let visibleList = list.slice(0, MAX_FEATURE_GROUP_CELLS);
                if (list.length > MAX_FEATURE_GROUP_CELLS && snapshot.selection.scenarioId && !visibleList.some(s => s.id === snapshot.selection.scenarioId)) {
                    const selInGroup = list.find(s => s.id === snapshot.selection.scenarioId);
                    if (selInGroup) {
                        visibleList = visibleList.slice(0, MAX_FEATURE_GROUP_CELLS - 1).concat([selInGroup]);
                    }
                }
                const remainingInGroup = Math.max(0, list.length - visibleList.length);
                mapBodyHtml += '<div class="map-group">' +
                    '<div class="map-group-title"><span>' + esc(featureName) + '</span><span style="color:var(--ei-muted);font-weight:400;font-size:11px;font-variant-numeric:tabular-nums;">' + gMeta + '</span></div>' +
                    (useCardsInGroups && list.length <= 20
                        ? '<div class="map-list-grid" role="listbox" aria-label="' + escAttr(featureName + ' scenarios') + '">' + visibleList.map(sc => renderListCard(sc, true)).join('') + '</div>'
                        : '<div class="exec-map-grid" role="listbox" aria-label="' + escAttr(featureName + ' execution map') + '">' + visibleList.map(renderCell).join('') + '</div>') +
                    (remainingInGroup > 0
                        ? '<div style="margin-top:6px;display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--ei-muted);"><span>Showing first ' + visibleList.length + ' of ' + list.length + ' cases in this feature.</span><button type="button" class="btn compact" data-action="filter-feature-paginated" data-feature="' + esc(featureName) + '">Browse All ' + list.length + ' (Paginated)</button></div>'
                        : '') +
                '</div>';
            }
            mapPaginationHtml = renderPaginationBar({
                page: curPage,
                totalPages,
                startIdx,
                endIdx: startIdx + pageGroups.length,
                totalItems: groupEntries.length,
                unitLabel: 'features',
                pageAction: 'map-page',
                sizeAction: 'map-page-size',
                viewKey: 'features',
                pageSize,
                sizeOptions: [5, 10, 20]
            });
        } else {
            const isList = resolvedMapView === 'list';
            const pageSize = isList ? (ui.mapPageSize.list || 20) : (ui.mapPageSize.grid || 200);
            const totalPages = Math.max(1, Math.ceil(sortedFiltered.length / pageSize));
            const curPage = Math.max(1, Math.min(totalPages, ui.mapPage));
            ui.mapPage = curPage;
            const startIdx = (curPage - 1) * pageSize;
            const pageScenarios = sortedFiltered.slice(startIdx, startIdx + pageSize);

            mapBodyHtml = isList
                ? '<div class="map-list-grid" role="listbox" aria-label="Execution scenario list">' + pageScenarios.map(sc => renderListCard(sc, false)).join('') + '</div>'
                : '<div class="exec-map-grid" role="listbox" aria-label="Execution map">' + pageScenarios.map(renderCell).join('') + '</div>' +
                  (markSlowest && pageScenarios.some(s => s.id === slowestScId)
                      ? '<div class="map-grid-legend"><span class="map-legend-dot" aria-hidden="true"></span><span>Slowest scenario in run</span></div>'
                      : '');

            mapPaginationHtml = renderPaginationBar({
                page: curPage,
                totalPages,
                startIdx,
                endIdx: startIdx + pageScenarios.length,
                totalItems: sortedFiltered.length,
                unitLabel: 'cases',
                pageAction: 'map-page',
                sizeAction: 'map-page-size',
                viewKey: isList ? 'list' : 'grid',
                pageSize,
                sizeOptions: isList ? [20, 40, 80, 160] : [100, 200, 500]
            });
        }

        // Execution Map chip counts strictly reflect the active search/tag subset so All
        // always equals the exact sum of every status chip in the current view; unreported
        // selected cases are surfaced explicitly in the header badge when c.unreportedSelected > 0.
        const mapCounts = {
            passed: 0,
            failed: 0,
            running: 0,
            pending: 0,
            skipped: 0,
            not_executed: 0,
            unknown: 0,
            cancelled: 0
        };
        for (const sc of searchAndTagFiltered) {
            if (sc.status === 'passed') { mapCounts.passed++; }
            else if (isFail(sc.status)) { mapCounts.failed++; }
            else if (sc.status === 'running') { mapCounts.running++; }
            else if (sc.status === 'pending') { mapCounts.pending++; }
            else if (sc.status === 'skipped') { mapCounts.skipped++; }
            else if (sc.status === 'not_executed') { mapCounts.not_executed++; }
            else if (sc.status === 'cancelled') { mapCounts.cancelled++; }
            else { mapCounts.unknown++; }
        }
        const rawFilterDefs = [
            { id: 'all', label: 'All', count: searchAndTagFiltered.length, dot: '' },
            { id: 'passed', label: 'Passed', count: mapCounts.passed, dot: 'passed' },
            { id: 'failed', label: 'Failed', count: mapCounts.failed, dot: 'failed' },
            { id: 'running', label: 'Running', count: mapCounts.running, dot: 'running' },
            { id: 'pending', label: 'Pending', count: mapCounts.pending, dot: 'pending' },
            { id: 'skipped', label: 'Skipped', count: mapCounts.skipped, dot: 'skipped' },
            { id: 'not_executed', label: 'Not Executed', count: mapCounts.not_executed, dot: 'skipped' },
            { id: 'unknown', label: 'Unknown', count: mapCounts.unknown, dot: 'cancelled' },
            { id: 'cancelled', label: 'Cancelled', count: mapCounts.cancelled, dot: 'cancelled' }
        ];
        const filterChips = rawFilterDefs.filter(ch =>
            ch.id === 'all' ||
            ch.count > 0 ||
            ui.mapFilter === ch.id ||
            (run.isActive && ch.id === 'running')
        );

        const hasTagScopeFilter = Boolean(q || ui.mapFilter !== 'all');
        let tags;
        if (hasTagScopeFilter) {
            const tagMap = new Map();
            for (const sc of run.scenarios) {
                if (q) {
                    const tagsStr = (sc.tags && sc.tags.length) ? (' ' + sc.tags.join(' ')) : '';
                    const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + tagsStr).toLowerCase();
                    if (!hay.includes(q)) { continue; }
                }
                if (ui.mapFilter !== 'all') {
                    if (ui.mapFilter === 'failed') {
                        if (!isFail(sc.status)) { continue; }
                    } else if (sc.status !== ui.mapFilter) {
                        continue;
                    }
                }
                if (!Array.isArray(sc.tags) || sc.tags.length === 0) { continue; }
                const seenTags = new Set();
                for (const rawTag of sc.tags) {
                    if (typeof rawTag !== 'string') { continue; }
                    const tag = rawTag.trim();
                    if (!tag || seenTags.has(tag)) { continue; }
                    seenTags.add(tag);
                    let entry = tagMap.get(tag);
                    if (!entry) {
                        entry = {
                            tag,
                            total: 0,
                            passed: 0,
                            failed: 0,
                            errored: 0,
                            failedTotal: 0,
                            skipped: 0,
                            notExecuted: 0,
                            unknown: 0,
                            running: 0,
                            pending: 0,
                            cancelled: 0
                        };
                        tagMap.set(tag, entry);
                    }
                    entry.total++;
                    if (sc.status === 'passed') { entry.passed++; }
                    else if (sc.status === 'failed' || sc.status === 'undefined' || sc.status === 'ambiguous') { entry.failed++; entry.failedTotal++; }
                    else if (sc.status === 'errored') { entry.errored++; entry.failedTotal++; }
                    else if (sc.status === 'skipped') { entry.skipped++; }
                    else if (sc.status === 'not_executed') { entry.notExecuted++; }
                    else if (sc.status === 'running' || sc.status === 'starting') { entry.running++; }
                    else if (sc.status === 'pending') { entry.pending++; }
                    else if (sc.status === 'cancelled') { entry.cancelled++; }
                    else { entry.unknown++; }
                }
            }
            if (activeTag && !tagMap.has(activeTag)) {
                tagMap.set(activeTag, {
                    tag: activeTag,
                    total: 0,
                    passed: 0,
                    failed: 0,
                    errored: 0,
                    failedTotal: 0,
                    skipped: 0,
                    notExecuted: 0,
                    unknown: 0,
                    running: 0,
                    pending: 0,
                    cancelled: 0
                });
            }
            tags = Array.from(tagMap.values()).sort((a, b) => {
                const aActive = (activeTag === a.tag || (!activeTag && q === a.tag.toLowerCase())) ? 1 : 0;
                const bActive = (activeTag === b.tag || (!activeTag && q === b.tag.toLowerCase())) ? 1 : 0;
                if (bActive !== aActive) { return bActive - aActive; }
                return (b.failedTotal - a.failedTotal) || (b.total - a.total) || a.tag.localeCompare(b.tag);
            });
        } else {
            const baseTags = run.tagBreakdown || [];
            if (activeTag) {
                const activeIdx = baseTags.findIndex(t => t.tag === activeTag);
                if (activeIdx > 0) {
                    tags = [baseTags[activeIdx]].concat(baseTags.slice(0, activeIdx), baseTags.slice(activeIdx + 1));
                } else {
                    tags = baseTags;
                }
            } else {
                tags = baseTags;
            }
        }
        const maxInlineTags = (ui.tagsExpanded || tags.length <= 11) ? tags.length : 10;
        const hiddenTagCount = Math.max(0, tags.length - maxInlineTags);
        const inlineTagsHtml = tags.length > 0
            ? '<div class="map-tags-row" role="group" aria-label="Filter by tag">' +
                '<span style="font-size:11px;color:var(--ei-muted);margin-right:3px;">Tags</span>' +
                tags.slice(0, maxInlineTags).map(t => {
                    const isTagActive = activeTag === t.tag || (!activeTag && q === t.tag.toLowerCase());
                    const tFailed = typeof t.failedTotal === 'number' ? t.failedTotal : (t.failed + (t.errored || 0));
                    const dotCls = tFailed > 0 ? 'has-fail' : (t.passed > 0 ? '' : 'neutral');
                    const metric = (ui.mapFilter === 'all' && tFailed > 0) ? (t.passed + '/' + t.total) : String(t.total);
                    const tagTitleBits = [t.passed + ' passed', tFailed + ' failed', t.skipped + ' skipped'];
                    if (t.notExecuted > 0) { tagTitleBits.push(t.notExecuted + ' not executed'); }
                    if (t.unknown > 0) { tagTitleBits.push(t.unknown + ' unknown'); }
                    if (t.cancelled > 0) { tagTitleBits.push(t.cancelled + ' cancelled'); }
                    return '<button type="button" class="tag-pill tag-chip-btn' + (tFailed > 0 ? ' has-fail' : '') + (isTagActive ? ' active' : '') + '" aria-pressed="' + (isTagActive ? 'true' : 'false') + '" data-action="toggle-map-tag" data-tag="' + esc(t.tag) + '" title="' + esc(t.tag + ': ' + tagTitleBits.join(', ') + (hasTagScopeFilter ? ' in current filter' : '') + (isTagActive ? ' (click to clear)' : ' (click to filter)')) + '">' +
                        '<span class="tag-dot ' + dotCls + '" aria-hidden="true"></span>' +
                        '<span>' + esc(t.tag) + '</span>' +
                        '<span class="tag-metric">' + esc(metric) + '</span>' +
                    '</button>';
                }).join('') +
                (hiddenTagCount > 0
                    ? '<button type="button" class="tag-pill tag-chip-btn" data-action="toggle-tags-expand">+' + hiddenTagCount + ' more</button>'
                    : (tags.length > 11 ? '<button type="button" class="tag-pill tag-chip-btn" data-action="toggle-tags-expand">Show less</button>' : '')) +
              '</div>'
            : '';

        const mapCountBadge = (ui.mapFilter !== 'all' || q || activeTag)
            ? sortedFiltered.length + ' of ' + run.scenarios.length + ' shown'
            : (c.unreportedSelected > 0
                ? (run.scenarios.length + ' discovered · ' + c.unreportedSelected + ' unreported of ' + c.selected + ' selected')
                : (c.total + ' case' + (c.total === 1 ? '' : 's')));
        const mapCollapsed = Boolean(ui.collapsedSections.map);

        const mapSection = '<section class="section-card' + (mapCollapsed ? ' collapsed' : '') + '" aria-label="Execution map">' +
            '<div class="section-header">' +
                '<div class="map-header-left">' +
                    '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="map" aria-expanded="' + (!mapCollapsed ? 'true' : 'false') + '">' +
                        '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                        '<h3 class="section-title">Execution Map</h3>' +
                    '</button>' +
                    '<span class="map-count-pill">' + esc(mapCountBadge) + '</span>' +
                    (hasActiveFilter ? '<button class="map-reset-btn" type="button" data-action="reset-map-filters">Reset</button>' : '') +
                '</div>' +
                (!mapCollapsed
                    ? '<div class="section-header-right">' +
                        '<select class="page-size-select" data-action="map-sort" aria-label="Sort execution map">' +
                            '<option value="default"' + (ui.mapSort === 'default' ? ' selected' : '') + '>Sort: Order</option>' +
                            '<option value="slowest"' + (ui.mapSort === 'slowest' ? ' selected' : '') + '>Sort: Slowest</option>' +
                            (mapCanSortByFailures ? '<option value="failures"' + (ui.mapSort === 'failures' ? ' selected' : '') + '>Sort: Failures first</option>' : '') +
                            '<option value="name"' + (ui.mapSort === 'name' ? ' selected' : '') + '>Sort: Name</option>' +
                        '</select>' +
                        '<div class="mini-seg" role="group" aria-label="Execution map view">' +
                            '<button type="button" class="mini-seg-btn' + (resolvedMapView === 'list' ? ' active' : '') + '" aria-pressed="' + (resolvedMapView === 'list' ? 'true' : 'false') + '" data-action="set-map-view" data-view="list">List</button>' +
                            '<button type="button" class="mini-seg-btn' + (resolvedMapView === 'grid' ? ' active' : '') + '" aria-pressed="' + (resolvedMapView === 'grid' ? 'true' : 'false') + '" data-action="set-map-view" data-view="grid">Grid</button>' +
                            '<button type="button" class="mini-seg-btn' + (resolvedMapView === 'features' ? ' active' : '') + '" aria-pressed="' + (resolvedMapView === 'features' ? 'true' : 'false') + '" data-action="set-map-view" data-view="features">Features</button>' +
                        '</div>' +
                      '</div>'
                    : '') +
            '</div>' +
            (!mapCollapsed
                ? '<div class="toolbar-row">' +
                    '<span class="search-wrap">' +
                        '<span class="search-ico">' + svgIcon('search', 12) + '</span>' +
                        '<input class="search-input" type="search" placeholder="Filter feature, scenario, example, or @tag..." value="' + esc(ui.mapSearch) + '" data-action="map-search" aria-label="Search execution map"/>' +
                        (ui.mapSearch
                            ? '<button type="button" class="search-clear-btn" data-action="clear-map-search" aria-label="Clear search" title="Clear search">×</button>'
                            : '<span class="search-kbd">/</span>') +
                    '</span>' +
                    '<div class="chip-group" role="group" aria-label="Filter by status">' +
                        filterChips.map(ch =>
                            '<button type="button" class="chip' + (ui.mapFilter === ch.id ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === ch.id ? 'true' : 'false') + '" data-action="map-filter" data-filter="' + ch.id + '"' + (ch.id !== 'all' ? (' title="' + escAttr(statusLabel(ch.id) + ': ' + statusDescription(ch.id)) + '"') : '') + '>' +
                                (ch.dot ? '<span class="chip-dot ' + ch.dot + '" aria-hidden="true"></span>' : '') +
                                '<span>' + esc(ch.label) + '</span>' +
                                '<span style="opacity:0.75;">' + ch.count + '</span>' +
                            '</button>'
                        ).join('') +
                    '</div>' +
                  '</div>' +
                  mapBodyHtml +
                  mapPaginationHtml +
                  inlineTagsHtml
                : '') +
        '</section>';

        // Feature Breakdown List (real per-feature aggregation)
        const rawFeatures = run.featureBreakdown || [];
        const features = ui.featureSort === 'default'
            ? rawFeatures
            : rawFeatures.slice().sort((a, b) => {
                if (ui.featureSort === 'failures') {
                    const diff = (b.failed + b.errored) - (a.failed + a.errored);
                    return diff !== 0 ? diff : ((b.totalDurationMs || 0) - (a.totalDurationMs || 0));
                }
                if (ui.featureSort === 'slowest') {
                    return (b.totalDurationMs || 0) - (a.totalDurationMs || 0);
                }
                if (ui.featureSort === 'passRate') {
                    const rA = typeof a.passRatePercent === 'number' ? a.passRatePercent : 101;
                    const rB = typeof b.passRatePercent === 'number' ? b.passRatePercent : 101;
                    return rA - rB;
                }
                if (ui.featureSort === 'name') {
                    return (a.featureName || '').localeCompare(b.featureName || '');
                }
                return 0;
            });
        let featureSection = '';
        if (features.length > 0) {
            const canFilterFeatures = features.length > 1;
            const activeFeatureFilter = features.some(f => ui.mapSearch === f.featureName);
            const featCollapsed = Boolean(ui.collapsedSections.features);
            const featPageSize = 8;
            const featTotalPages = Math.max(1, Math.ceil(features.length / featPageSize));
            const featPage = Math.max(1, Math.min(featTotalPages, ui.featurePage));
            ui.featurePage = featPage;
            const featStart = (featPage - 1) * featPageSize;
            const visibleFeatures = features.slice(featStart, featStart + featPageSize);

            featureSection = '<section class="section-card' + (featCollapsed ? ' collapsed' : '') + '" aria-label="Feature health breakdown">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="features" aria-expanded="' + (!featCollapsed ? 'true' : 'false') + '">' +
                            '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                            '<h3 class="section-title">Feature Breakdown</h3>' +
                        '</button>' +
                        '<span class="map-count-pill">' + features.length + '</span>' +
                        (perf.measuredScenarios > 0 ? '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;" title="Feature durations are accumulated scenario times (' + esc(timingProvenanceLabel(perf.scenarioTimingSource)) + ')">Acc. · ' + esc(timingProvenanceLabel(perf.scenarioTimingSource)) + '</span>' : '') +
                        '<button type="button" class="section-info-btn" data-action="toggle-insight" data-hover-insight="features" aria-label="About Feature Breakdown" aria-expanded="false">' + svgIcon('info', 12) + '</button>' +
                        (activeFeatureFilter ? '<button type="button" class="map-reset-btn" data-action="clear-map-search">Reset</button>' : '') +
                    '</div>' +
                    (!featCollapsed && features.length > 1
                        ? '<div class="section-header-right">' +
                            '<select class="page-size-select" data-action="feature-sort" aria-label="Sort features">' +
                                '<option value="default"' + (ui.featureSort === 'default' ? ' selected' : '') + '>Sort: Default</option>' +
                                '<option value="failures"' + (ui.featureSort === 'failures' ? ' selected' : '') + '>Sort: Failures first</option>' +
                                '<option value="slowest"' + (ui.featureSort === 'slowest' ? ' selected' : '') + '>Sort: Slowest</option>' +
                                '<option value="passRate"' + (ui.featureSort === 'passRate' ? ' selected' : '') + '>Sort: Pass rate</option>' +
                                '<option value="name"' + (ui.featureSort === 'name' ? ' selected' : '') + '>Sort: Name</option>' +
                            '</select>' +
                          '</div>'
                        : '') +
                '</div>' +
                (!featCollapsed
                    ? '<div class="feature-list">' +
                        visibleFeatures.map(f => {
                            const fFail = typeof f.failedTotal === 'number' ? f.failedTotal : (f.failed + f.errored);
                            const fNonExec = f.skipped + (f.notExecuted || 0) + (f.unknown || 0) + (f.cancelled || 0);
                            const fTot = Math.max(1, f.total);
                            const isActiveFeat = canFilterFeatures && ui.mapSearch === f.featureName;
                            const dotCls = fFail > 0 ? 'has-fail' : (f.passed > 0 ? '' : 'neutral');
                            let shortFile = '';
                            if (f.featureUri) {
                                try {
                                    const seg = f.featureUri.split('/').pop() || '';
                                    shortFile = decodeURIComponent(seg);
                                } catch {
                                    shortFile = '';
                                }
                            }
                            const subText = f.total + ' scenario' + (f.total === 1 ? '' : 's') + (shortFile ? ' · ' + shortFile : '');
                            const mainAction = canFilterFeatures
                                ? 'data-action="filter-by-feature" data-feature-name="' + esc(f.featureName) + '"'
                                : (f.firstFailedScenarioId
                                    ? 'data-action="open-failure-scenario" data-scenario-id="' + esc(f.firstFailedScenarioId) + '"'
                                    : 'data-action="open-timeline-scenario" data-scenario-id="' + esc(f.firstScenarioId) + '"');
                            const mainTitle = canFilterFeatures
                                ? (isActiveFeat ? 'Clear feature filter' : 'Filter Execution Map by this feature')
                                : (f.firstFailedScenarioId ? 'Inspect failing scenario' : 'Inspect feature timeline');
                            return '<div class="feature-item' + (isActiveFeat ? ' active' : '') + '">' +
                                '<button type="button" class="feature-item-main" ' + mainAction + ' title="' + esc(mainTitle) + '">' +
                                    '<span class="feature-dot ' + dotCls + '" aria-hidden="true"></span>' +
                                    '<span class="feature-name-wrap">' +
                                        '<div class="feature-name">' + esc(f.featureName) + '</div>' +
                                        '<div class="feature-sub">' + esc(subText) + '</div>' +
                                    '</span>' +
                                '</button>' +
                                '<div class="feature-metrics">' +
                                    '<span class="feature-counts">' +
                                        (f.passed > 0 ? '<span class="feature-stat-pill passed" title="' + escAttr(statusLabel('passed') + ': ' + statusDescription('passed')) + '">' + f.passed + ' ' + statusSymbol('passed') + '</span>' : '') +
                                        (fFail > 0 ? '<span class="feature-stat-pill failed" title="' + escAttr(statusLabel('failed') + ': ' + statusDescription('failed')) + '">' + fFail + ' ' + statusSymbol('failed') + '</span>' : '') +
                                        (f.skipped > 0 ? '<span class="feature-stat-pill skipped" title="' + escAttr(statusLabel('skipped') + ': ' + statusDescription('skipped')) + '">' + f.skipped + ' ' + statusSymbol('skipped') + '</span>' : '') +
                                        (f.notExecuted > 0 ? '<span class="feature-stat-pill skipped" title="' + escAttr(statusLabel('not_executed') + ': ' + statusDescription('not_executed')) + '">' + f.notExecuted + ' ' + statusSymbol('not_executed') + '</span>' : '') +
                                        (f.unknown > 0 ? '<span class="feature-stat-pill skipped" title="' + escAttr(statusLabel('unknown') + ': ' + statusDescription('unknown')) + '">' + f.unknown + ' ' + statusSymbol('unknown') + '</span>' : '') +
                                        (f.cancelled > 0 ? '<span class="feature-stat-pill skipped" title="' + escAttr(statusLabel('cancelled') + ': ' + statusDescription('cancelled')) + '">' + f.cancelled + ' ' + statusSymbol('cancelled') + '</span>' : '') +
                                    '</span>' +
                                    '<span class="feature-rate-wrap">' +
                                        '<span class="feature-bar">' +
                                            '<span class="progress-seg-passed" style="width:' + safePct((safeNum(f.passed, 0) / fTot) * 100, 0, 100).toFixed(1) + '%"></span>' +
                                            '<span class="progress-seg-failed" style="width:' + safePct((safeNum(fFail, 0) / fTot) * 100, 0, 100).toFixed(1) + '%"></span>' +
                                            '<span class="progress-seg-skipped" style="width:' + safePct((safeNum(fNonExec, 0) / fTot) * 100, 0, 100).toFixed(1) + '%"></span>' +
                                        '</span>' +
                                        '<span style="font-variant-numeric:tabular-nums;color:var(--ei-muted);font-size:11.5px;min-width:36px;text-align:right;">' + (typeof f.passRatePercent === 'number' && Number.isFinite(f.passRatePercent) ? f.passRatePercent + '%' : '—') + '</span>' +
                                    '</span>' +
                                    '<span class="bar-val" style="min-width:44px;">' + esc(fmtMs(f.totalDurationMs)) + '</span>' +
                                    (isSafeSourceUri(f.featureUri) && run.capabilities.sourceNavigation
                                        ? '<button type="button" class="btn compact feature-open-btn" data-action="open-source" data-uri="' + escAttr(f.featureUri) + '" data-line="1" title="Open ' + escAttr(shortFile || f.featureName) + '" aria-label="Open feature file">' + svgIcon('file', 12) + '</button>'
                                        : '') +
                                '</div>' +
                            '</div>';
                        }).join('') +
                    '</div>' +
                    renderPaginationBar({
                        page: featPage,
                        totalPages: featTotalPages,
                        startIdx: featStart,
                        endIdx: featStart + visibleFeatures.length,
                        totalItems: features.length,
                        unitLabel: 'features',
                        pageAction: 'feature-page',
                        pageSize: featPageSize
                    })
                    : '') +
            '</section>';
        }

        // Failed scenarios summary
        const regressionSet = new Set((delta && delta.regressionScenarioIds) || []);
        const failedScenarios = run.scenarios.filter(s => isFail(s.status));
        let failSummarySection = '';
        if (failedScenarios.length > 0) {
            const clusters = run.failureClusters || [];
            const clusterCount = clusters.length;
            const failedCollapsed = Boolean(ui.collapsedSections.failed);
            const canGroupByCause = clusterCount > 0 && failedScenarios.length > clusterCount;
            const activeFailView = ui.failedSummaryView === 'auto'
                ? (canGroupByCause ? 'grouped' : 'scenarios')
                : (ui.failedSummaryView === 'grouped' && clusterCount === 0 ? 'scenarios' : ui.failedSummaryView);

            const isClusterInfra = (cl, scList) => {
                if (cl.exceptionType && /ParserError|SyntaxError|ImportError/i.test(cl.exceptionType)) { return true; }
                return scList.length > 0 && scList.every(s => s.status === 'errored');
            };

            let failBodyHtml = '';
            if (!failedCollapsed) {
                if (activeFailView === 'grouped') {
                    const scById = new Map(failedScenarios.map(s => [s.id, s]));
                    const grpPageSize = 6;
                    const grpTotalPages = Math.max(1, Math.ceil(clusters.length / grpPageSize));
                    const grpPage = Math.max(1, Math.min(grpTotalPages, ui.failedSummaryPage));
                    ui.failedSummaryPage = grpPage;
                    const grpStart = (grpPage - 1) * grpPageSize;
                    const visibleClusters = clusters.slice(grpStart, grpStart + grpPageSize);

                    failBodyHtml = visibleClusters.map(cl => {
                        const memberScenarios = (cl.scenarioIds || []).map(id => scById.get(id)).filter(Boolean);
                        const firstSc = memberScenarios[0];
                        const isInfra = isClusterInfra(cl, memberScenarios);
                        const distinctFeats = Array.from(new Set(memberScenarios.map(s => s.featureName).filter(Boolean)));
                        const allSameOutline = memberScenarios.length > 1 && firstSc && firstSc.isOutlineExample &&
                            memberScenarios.every(s => s.isOutlineExample && s.scenarioName === firstSc.scenarioName && s.exampleLabel);
                        const previewNames = allSameOutline
                            ? [firstSc.scenarioName + ' (' + memberScenarios.slice(0, 2).map(s => s.exampleLabel).join(', ') + ')']
                            : memberScenarios.slice(0, 2).map(s => formatScenarioTitle(s));
                        const moreCount = Math.max(0, memberScenarios.length - Math.min(2, memberScenarios.length));
                        const affectedCore = previewNames.join(' · ');
                        const affectedTooltip = memberScenarios.map(s => formatScenarioTitle(s)).join(' · ');
                        const firstFailedStep = firstSc && firstSc.steps ? firstSc.steps.find(st => isFail(st.status)) : null;
                        const firstErr = (firstFailedStep && firstFailedStep.error) || (firstSc && firstSc.error);
                        const errLoc = firstErr && firstErr.location ? firstErr.location : null;
                        const srcUri = (errLoc && errLoc.uri) || (firstSc && firstSc.featureUri) || (firstFailedStep && firstFailedStep.location && firstFailedStep.location.uri);
                        const srcLine = (errLoc && errLoc.line) || (firstFailedStep && firstFailedStep.location && firstFailedStep.location.line) || (firstSc && firstSc.line) || 1;
                        const srcLabel = errLoc && errLoc.displayPath ? (errLoc.displayPath + ':' + srcLine) : 'Source';
                        const firstScId = firstSc ? firstSc.id : '';

                        return '<div class="failure-summary-card" role="group" aria-label="Similar failure group: ' + esc(cl.signature) + '">' +
                            '<button type="button" class="failure-card-main" data-action="open-failure-cluster" data-cluster-id="' + esc(cl.id) + '" data-scenario-id="' + esc(firstScId) + '" title="' + esc('Similar failures (' + (cl.fingerprint || cl.id) + ') — heuristic grouping, not a proven root cause') + '">' +
                                '<span class="cause-count-badge' + (isInfra ? ' is-error' : '') + '" aria-hidden="true">' + cl.count + '×</span>' +
                                '<span class="failure-card-body">' +
                                    '<div class="failure-err-snippet' + (isInfra ? ' is-error' : '') + '" style="margin-top:0;" title="' + esc(cl.sampleMessage || cl.signature) + '">' + formatErrorSnippetHtml(cl.sampleMessage || cl.signature, isInfra) + '</div>' +
                                    '<div class="failure-card-meta" style="margin-top:5px;">' +
                                        (cl.sourceFrame ? '<span>' + esc(cl.sourceFrame) + '</span>' : '') +
                                        (distinctFeats.length > 0 ? '<span>' + (cl.sourceFrame ? '· ' : '') + esc(distinctFeats.slice(0, 2).join(', ') + (distinctFeats.length > 2 ? ' +' + (distinctFeats.length - 2) : '')) + '</span>' : '') +
                                    '</div>' +
                                    (affectedCore
                                        ? '<div class="failure-card-affected" title="' + escAttr(formatBoundedTooltip(affectedTooltip)) + '">' +
                                            '<span class="failure-card-affected-text">' + esc(affectedCore) + '</span>' +
                                            (moreCount > 0 ? '<span class="failure-card-more">+' + moreCount + '&nbsp;more</span>' : '') +
                                          '</div>'
                                        : '') +
                                '</span>' +
                            '</button>' +
                            '<div class="failure-card-actions">' +
                                (isSafeSourceUri(srcUri) && run.capabilities.sourceNavigation
                                    ? '<button type="button" class="btn compact" data-action="open-source" data-uri="' + escAttr(srcUri) + '" data-line="' + safeLine(srcLine, 1) + '" title="Open source at ' + escAttr(srcLabel) + '">' + svgIcon('file', 12) + '<span>' + esc(srcLabel) + '</span></button>'
                                    : '') +
                                '<button type="button" class="btn compact" data-action="open-failure-cluster" data-cluster-id="' + esc(cl.id) + '" data-scenario-id="' + esc(firstScId) + '" title="Inspect all ' + cl.count + ' similar failures in Failures"><span>Inspect</span>' + svgIcon('chevronRight', 12) + '</button>' +
                            '</div>' +
                        '</div>';
                    }).join('') +
                    renderPaginationBar({
                        page: grpPage,
                        totalPages: grpTotalPages,
                        startIdx: grpStart,
                        endIdx: grpStart + visibleClusters.length,
                        totalItems: clusters.length,
                        unitLabel: 'similar failure groups',
                        pageAction: 'failed-summary-page',
                        pageSize: grpPageSize
                    });
                } else {
                    const scById = new Map(failedScenarios.map(s => [s.id, s]));
                    const rootCauseRowHtml = (clusterCount > 0 && (clusterCount > 1 || failedScenarios.length > 1))
                        ? '<div class="root-cause-row" role="group" aria-label="Filter by similar failure group">' +
                            clusters.slice(0, 5).map(cl => {
                                const firstScId = (cl.scenarioIds && cl.scenarioIds[0]) || '';
                                const members = (cl.scenarioIds || []).map(id => scById.get(id)).filter(Boolean);
                                const isInfra = isClusterInfra(cl, members);
                                return '<button type="button" class="root-cause-chip" data-action="open-failure-cluster" data-cluster-id="' + esc(cl.id) + '" data-scenario-id="' + esc(firstScId) + '" title="' + esc('Open Failures filtered by similar failure group (' + (cl.fingerprint || cl.id) + '): ' + cl.signature) + '">' +
                                    '<span class="root-cause-count' + (isInfra ? ' is-error' : '') + '">' + cl.count + '×</span>' +
                                    '<span class="root-cause-sig">' + esc(cl.signature) + '</span>' +
                                '</button>';
                            }).join('') +
                          '</div>'
                        : '';
                    const failPageSize = 5;
                    const failTotalPages = Math.max(1, Math.ceil(failedScenarios.length / failPageSize));
                    const failPage = Math.max(1, Math.min(failTotalPages, ui.failedSummaryPage));
                    ui.failedSummaryPage = failPage;
                    const failStart = (failPage - 1) * failPageSize;
                    const visibleFailures = failedScenarios.slice(failStart, failStart + failPageSize);

                    failBodyHtml = rootCauseRowHtml +
                        visibleFailures.map(sc => {
                            const failedStep = sc.steps.find(st => isFail(st.status)) || sc.failedStepSummary || null;
                            const errLine = extractErrorHeadline(sc);
                            const isInfra = sc.status === 'errored';
                            const isReg = regressionSet.has(sc.id);
                            const hasStepsMeta = sc.steps.length > 0 || Boolean(sc.stepCounts);
                            const passedCount = sc.steps.length > 0
                                ? sc.steps.filter(st => st.status === 'passed').length
                                : (sc.stepCounts ? sc.stepCounts.passed : 0);
                            const failedCount = sc.steps.length > 0
                                ? sc.steps.filter(st => isFail(st.status)).length
                                : (sc.stepCounts ? sc.stepCounts.failed : 0);
                            const skippedCount = sc.steps.length > 0
                                ? sc.steps.filter(st => st.status === 'skipped').length
                                : (sc.stepCounts ? sc.stepCounts.skipped : 0);
                            const stepPillsHtml = hasStepsMeta
                                ? '<span class="feature-counts">' +
                                    (passedCount > 0 ? '<span class="feature-stat-pill passed">' + passedCount + ' ✓</span>' : '') +
                                    (failedCount > 0 ? '<span class="feature-stat-pill failed">' + failedCount + ' ✗</span>' : '') +
                                    (skippedCount > 0 ? '<span class="feature-stat-pill skipped">' + skippedCount + ' skipped</span>' : '') +
                                  '</span>'
                                : '';

                            const scFreshness = getScenarioFreshness(run, sc);
                            const isDeletedSc = Boolean(scFreshness && scFreshness.state === 'deleted');
                            const canRerunSc = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && !isDeletedSc && sc.featureUri && (!sc.isOutlineExample || run.capabilities.outlineExampleGranularity));
                            const canDebugSc = Boolean(canRerunSc && run.capabilities.debugging);
                            const errLoc = (failedStep && failedStep.error && failedStep.error.location) || (sc.error && sc.error.location);
                            const srcUri = (errLoc && errLoc.uri) || sc.featureUri || (failedStep && failedStep.location && failedStep.location.uri);
                            const srcLine = (errLoc && errLoc.line) || (failedStep && failedStep.location && failedStep.location.line) || (failedStep && failedStep.line) || sc.line || 1;

                            return '<div class="failure-summary-card" role="group" aria-label="Failed scenario: ' + esc(formatScenarioTitle(sc)) + '">' +
                                '<button type="button" class="failure-card-main" data-action="open-failure-scenario" data-scenario-id="' + esc(sc.id) + '">' +
                                    '<span class="failure-card-badge' + (isInfra ? ' is-error' : '') + '" aria-hidden="true">' + statusSymbol(sc.status) + '</span>' +
                                    '<span class="failure-card-body">' +
                                        '<div class="failure-card-title-row">' +
                                            '<span>' + esc(formatScenarioTitle(sc)) + '</span>' +
                                            (isReg ? '<span class="meta-pill delta-bad" style="padding:0 6px;font-size:10px;">Regression</span>' : '') +
                                            stepPillsHtml +
                                        '</div>' +
                                        '<div class="failure-card-meta">' +
                                            '<span>' + esc(sc.featureName) + '</span>' +
                                            (failedStep
                                                ? '<span class="failure-card-step">' + (failedStep.keyword ? '<span class="kw">' + esc(failedStep.keyword) + '</span>' : '') + esc(failedStep.text) + '</span>'
                                                : '') +
                                        '</div>' +
                                        '<div class="failure-err-snippet' + (isInfra ? ' is-error' : '') + '" title="' + esc(errLine) + '">' + formatErrorSnippetHtml(errLine, isInfra) + '</div>' +
                                    '</span>' +
                                '</button>' +
                                '<div class="failure-card-actions">' +
                                    (sc.durationMs !== undefined ? '<span class="bar-val" style="margin-right:4px;">' + esc(fmtMs(sc.durationMs)) + '</span>' : '') +
                                    (isSafeSourceUri(srcUri) && run.capabilities.sourceNavigation
                                        ? '<button type="button" class="btn compact" data-action="open-source" data-uri="' + escAttr(srcUri) + '" data-line="' + safeLine(srcLine, 1) + '" title="Open failing line in source">' + svgIcon('file', 12) + '<span>Source</span></button>'
                                        : '') +
                                    (canRerunSc
                                        ? '<button type="button" class="btn compact" data-action="rerun-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(sc.id) + '" title="Rerun this scenario">' + svgIcon('play', 11) + '<span>Rerun</span></button>'
                                        : '') +
                                    (canDebugSc
                                        ? '<button type="button" class="btn compact" data-action="debug-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(sc.id) + '" title="Debug this scenario">' + svgIcon('bug', 12) + '<span>Debug</span></button>'
                                        : '') +
                                    '<button type="button" class="btn compact" data-action="open-failure-scenario" data-scenario-id="' + esc(sc.id) + '" title="Inspect failure details" aria-label="Inspect failure details">' + svgIcon('chevronRight', 13) + '</button>' +
                                '</div>' +
                            '</div>';
                        }).join('') +
                        renderPaginationBar({
                            page: failPage,
                            totalPages: failTotalPages,
                            startIdx: failStart,
                            endIdx: failStart + visibleFailures.length,
                            totalItems: failedScenarios.length,
                            unitLabel: 'failures',
                            pageAction: 'failed-summary-page',
                            pageSize: failPageSize
                        });
                }
            }

            const failViewSwitchHtml = (!failedCollapsed && clusterCount > 0 && failedScenarios.length > 1)
                ? '<div class="mini-seg" role="group" aria-label="Failed scenarios view">' +
                    '<button type="button" class="mini-seg-btn' + (activeFailView === 'grouped' ? ' active' : '') + '" aria-pressed="' + (activeFailView === 'grouped' ? 'true' : 'false') + '" data-action="set-failed-summary-view" data-view="grouped" title="Group similar failures by deterministic fingerprint">Similar (' + clusterCount + ')</button>' +
                    '<button type="button" class="mini-seg-btn' + (activeFailView === 'scenarios' ? ' active' : '') + '" aria-pressed="' + (activeFailView === 'scenarios' ? 'true' : 'false') + '" data-action="set-failed-summary-view" data-view="scenarios">Scenarios (' + failedScenarios.length + ')</button>' +
                  '</div>'
                : '';

            failSummarySection = '<section class="section-card' + (failedCollapsed ? ' collapsed' : '') + '" aria-label="Failed scenarios summary">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="failed" aria-expanded="' + (!failedCollapsed ? 'true' : 'false') + '">' +
                            '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                            '<h3 class="section-title">Failed Scenarios</h3>' +
                        '</button>' +
                        '<span class="map-count-pill">' + failedScenarios.length + '</span>' +
                        (clusterCount > 0 && failedScenarios.length > 1
                            ? '<span class="map-count-pill" title="Heuristic grouping of similar failures by fingerprint (not proven root causes)">' + (clusterCount === 1 ? '1 similar group' : clusterCount + ' similar groups') + '</span>'
                            : '') +
                    '</div>' +
                    '<div class="section-header-right">' +
                        failViewSwitchHtml +
                        '<button type="button" class="map-reset-btn" data-action="select-tab" data-tab="failures" style="display:inline-flex;align-items:center;gap:2px;"><span>Open Failures</span>' + svgIcon('chevronRight', 12) + '</button>' +
                    '</div>' +
                '</div>' +
                failBodyHtml +
            '</section>';
        }

        // Performance summary with 3-way segmented switcher
        const cumSteps = run.cumulativeStepCosts || [];
        const canShowStepsPerf = Boolean(run.capabilities.stepDurations || perf.slowestSteps.length > 0);
        let perfSection = '';
        if (!perf.hasTimingData) {
            const noTimingMsg = c.total === 0
                ? 'No test cases were selected in this execution.'
                : (!run.capabilities.stepDurations && !run.capabilities.stepTimestamps
                    ? 'Timing metrics are not provided by this framework.'
                    : 'Timing information is unavailable for this execution.');
            perfSection = '<section class="section-card"><h3 class="section-title">Performance Summary</h3><p style="color:var(--ei-muted);font-size:12px;margin:8px 0 0;">' + esc(noTimingMsg) + '</p></section>';
        } else {
            let activePerf = (ui.perfView === 'cumulative' && cumSteps.length === 0) ? 'scenarios' : ui.perfView;
            if (activePerf === 'steps' && !canShowStepsPerf) {
                activePerf = 'scenarios';
            }
            let perfBodyHtml = '';
            if (activePerf === 'cumulative') {
                const maxCum = Math.max(1, ...cumSteps.map(s => (s.measuredCount > 0 ? s.totalDurationMs : 0)));
                perfBodyHtml = '<div class="bar-list">' + cumSteps.map((st, idx) => {
                    const hasMeasured = st.measuredCount > 0;
                    const isSubMs = hasMeasured && st.totalDurationMs === 0;
                    const widthPct = (!hasMeasured || isSubMs) ? 0 : Math.max(5, Math.round((st.totalDurationMs / maxCum) * 100));
                    const isHot = hasMeasured && !isSubMs && st.sharePercent >= 25;
                    const isTopHot = idx === 0 && isHot;
                    const fillCls = st.failedCount > 0 ? ' failed' : (isHot ? ' slow' : '');
                    const countText = st.measuredCount < st.callCount
                        ? (st.callCount + '× (' + st.measuredCount + ' measured' + (st.missingDurationCount > 0 ? ', ' + st.missingDurationCount + ' missing' : '') + ')')
                        : (st.callCount + '×');
                    const subParts = [countText];
                    const fullStatsBits = [st.callCount + '× (' + st.measuredCount + ' measured)'];
                    if (hasMeasured) {
                        const medStr = typeof st.medianDurationMs === 'number' ? fmtPerfMs(st.medianDurationMs) : '';
                        const p95Str = typeof st.p95DurationMs === 'number' ? fmtPerfMs(st.p95DurationMs) : '';
                        const maxStr = typeof st.maxDurationMs === 'number' ? fmtPerfMs(st.maxDurationMs) : '';
                        if (medStr) { fullStatsBits.push('med ' + medStr); }
                        if (p95Str) { fullStatsBits.push('p95 ' + p95Str); }
                        if (maxStr) { fullStatsBits.push('max ' + maxStr); }
                        if (st.measuredCount > 1) {
                            if (medStr) { subParts.push('med ' + medStr); }
                            if (p95Str && p95Str !== maxStr && p95Str !== medStr) { subParts.push('p95 ' + p95Str); }
                            if (maxStr && maxStr !== medStr) { subParts.push('max ' + maxStr); }
                        }
                    } else {
                        subParts.push('duration missing');
                    }
                    if (st.distinctVariantCount > 1) { subParts.push(st.distinctVariantCount + ' variants'); }
                    if (st.hasParallelOverlap) { subParts.push('parallel acc.'); }
                    if (st.failedCount > 0) { subParts.push(st.failedCount + ' failed'); }
                    const implLoc = st.implementationLocation;
                    const implLabel = implLoc ? ((implLoc.displayPath || '') + (implLoc.line ? ':' + implLoc.line : '')) : '';
                    const resBadge = st.resolutionState === 'ambiguous'
                        ? ' <span class="meta-pill delta-warn" style="padding:0 5px;font-size:9.5px;margin-left:4px;" title="Ambiguous step definition — kept separate from resolved implementations">Ambiguous</span>'
                        : (st.resolutionState === 'unresolved'
                            ? ' <span class="meta-pill" style="padding:0 5px;font-size:9.5px;margin-left:4px;" title="Step implementation unresolved — grouped separately by rendered step text">Unresolved</span>'
                            : '');
                    const labelText = st.displayLabel || st.stepText;
                    const shareHtml = isHot
                        ? '<span class="bar-share-pill">' + st.sharePercent + '%</span>'
                        : (hasMeasured && !isSubMs && st.sharePercent >= 1 ? '<span class="bar-share-muted">' + st.sharePercent + '%</span>' : '');
                    const srcBtnHtml = run.capabilities.sourceNavigation
                        ? (implLoc
                            ? (isSafeSourceUri(implLoc.uri)
                                ? '<button type="button" class="btn compact bar-src-btn" data-action="open-source" data-uri="' + escAttr(implLoc.uri) + '" data-line="' + safeLine(implLoc.line, 1) + '" title="Open step implementation: ' + escAttr(implLabel) + '" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>'
                                : '')
                            : '<button type="button" class="btn compact bar-src-btn" data-action="open-step-impl" data-run-id="' + escAttr(run.id) + '" data-scenario-id="' + escAttr(st.sampleScenarioId) + '" data-step-id="' + escAttr(st.sampleStepId) + '" title="Open step implementation code" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>')
                        : '';
                    const rowTitle = labelText + ' · ' + fullStatsBits.join(' · ') + (implLabel ? ' · ' + implLabel : '');
                    return '<div class="bar-item' + (isTopHot ? ' is-top-hot' : '') + '">' +
                        '<button type="button" class="bar-row" data-action="open-timeline-scenario" data-scenario-id="' + esc(st.sampleScenarioId) + '" data-step-id="' + esc(st.sampleStepId) + '" title="' + esc(rowTitle) + '">' +
                            '<span class="bar-rank">' + (idx + 1) + '</span>' +
                            '<div class="bar-label">' + renderStepTextWithKw(labelText) + resBadge + '<span class="bar-sub">' + esc(subParts.join(' · ')) + (implLabel ? ' · <span class="bar-sub-src">' + esc(implLabel) + '</span>' : '') + '</span></div>' +
                            '<div class="bar-track">' + (widthPct > 0 ? '<div class="bar-fill' + fillCls + '" style="width:' + widthPct + '%"></div>' : '') + '</div>' +
                            '<span class="bar-share-col">' + shareHtml + '</span>' +
                            '<span class="bar-val-main' + (isSubMs || !hasMeasured ? ' subms' : '') + '">' + esc(hasMeasured ? fmtPerfMs(st.totalDurationMs) : '—') + '</span>' +
                            '<span class="bar-chevron">' + svgIcon('chevronRight', 12) + '</span>' +
                        '</button>' +
                        srcBtnHtml +
                    '</div>';
                }).join('') + '</div>';
            } else if (activePerf === 'steps') {
                const maxStDur = Math.max(1, ...(perf.slowestSteps.map(s => s.durationMs)));
                const totalStSum = Math.max(1, perf.totalMeasuredStepDurationMs || maxStDur);
                perfBodyHtml = perf.slowestSteps.length === 0
                    ? '<div style="font-size:12px;color:var(--ei-muted);">No step timings recorded yet.</div>'
                    : '<div class="bar-list">' + perf.slowestSteps.map((st, idx) => {
                        const isSubMs = st.durationMs === 0;
                        const widthPct = isSubMs ? 0 : Math.max(5, Math.round((st.durationMs / maxStDur) * 100));
                        const pctShare = Math.round((st.durationMs / totalStSum) * 1000) / 10;
                        const isHot = !isSubMs && (idx === 0 || pctShare >= 25);
                        const isTopHot = idx === 0 && isHot;
                        const fillCls = isFail(st.status) ? ' failed' : (isHot ? ' slow' : '');
                        const implLoc = st.implementationLocation;
                        const implLabel = implLoc ? ((implLoc.displayPath || '') + (implLoc.line ? ':' + implLoc.line : '')) : '';
                        const shareHtml = isHot
                            ? '<span class="bar-share-pill">' + pctShare + '%</span>'
                            : (!isSubMs && pctShare >= 1 ? '<span class="bar-share-muted">' + pctShare + '%</span>' : '');
                        const srcBtnHtml = run.capabilities.sourceNavigation
                            ? (implLoc
                                ? (isSafeSourceUri(implLoc.uri)
                                    ? '<button type="button" class="btn compact bar-src-btn" data-action="open-source" data-uri="' + escAttr(implLoc.uri) + '" data-line="' + safeLine(implLoc.line, 1) + '" title="Open step implementation: ' + escAttr(implLabel) + '" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>'
                                    : '')
                                : '<button type="button" class="btn compact bar-src-btn" data-action="open-step-impl" data-run-id="' + escAttr(run.id) + '" data-scenario-id="' + escAttr(st.scenarioId) + '" data-step-id="' + escAttr(st.stepId) + '" title="Open step implementation code" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>')
                            : '';
                        return '<div class="bar-item' + (isTopHot ? ' is-top-hot' : '') + '">' +
                            '<button type="button" class="bar-row" data-action="open-timeline-scenario" data-scenario-id="' + esc(st.scenarioId) + '" data-step-id="' + esc(st.stepId) + '" title="' + esc(st.stepText) + '">' +
                                '<span class="bar-rank">' + (idx + 1) + '</span>' +
                                '<div class="bar-label">' + renderStepTextWithKw(st.stepText) + '<span class="bar-sub">' + esc(st.scenarioName) + (implLabel ? ' · <span class="bar-sub-src">' + esc(implLabel) + '</span>' : (' · ' + esc(st.featureName))) + '</span></div>' +
                                '<div class="bar-track">' + (widthPct > 0 ? '<div class="bar-fill' + fillCls + '" style="width:' + widthPct + '%"></div>' : '') + '</div>' +
                                '<span class="bar-share-col">' + shareHtml + '</span>' +
                                '<span class="bar-val-main' + (isSubMs ? ' subms' : '') + '">' + esc(fmtPerfMs(st.durationMs)) + '</span>' +
                                '<span class="bar-chevron">' + svgIcon('chevronRight', 12) + '</span>' +
                            '</button>' +
                            srcBtnHtml +
                        '</div>';
                    }).join('') + '</div>';
            } else {
                const maxScDur = Math.max(1, ...(perf.slowestScenarios.map(s => s.durationMs)));
                const totalScSum = Math.max(1, perf.slowestScenarios.reduce((a, b) => a + b.durationMs, 0));
                perfBodyHtml = perf.slowestScenarios.length === 0
                    ? '<div style="font-size:12px;color:var(--ei-muted);">No scenario timings recorded yet.</div>'
                    : '<div class="bar-list">' + perf.slowestScenarios.map((s, idx) => {
                        const isSubMs = s.durationMs === 0;
                        const widthPct = isSubMs ? 0 : Math.max(5, Math.round((s.durationMs / maxScDur) * 100));
                        const pctShare = Math.round((s.durationMs / totalScSum) * 1000) / 10;
                        const isHot = !isSubMs && (idx === 0 && s.durationMs >= 250);
                        const isTopHot = idx === 0 && isHot;
                        const fillCls = isFail(s.status) ? ' failed' : (isHot ? ' slow' : '');
                        const shareHtml = isHot
                            ? '<span class="bar-share-pill">' + pctShare + '%</span>'
                            : (!isSubMs && pctShare >= 1 ? '<span class="bar-share-muted">' + pctShare + '%</span>' : '');
                        let scFileLabel = '';
                        if (s.featureUri) {
                            try {
                                const seg = decodeURIComponent(s.featureUri.split('/').pop() || '');
                                scFileLabel = seg + (s.line ? ':' + s.line : '');
                            } catch {
                                scFileLabel = '';
                            }
                        }
                        const srcBtnHtml = (isSafeSourceUri(s.featureUri) && run.capabilities.sourceNavigation)
                            ? '<button type="button" class="btn compact bar-src-btn" data-action="open-source" data-uri="' + escAttr(s.featureUri) + '" data-line="' + safeLine(s.line, 1) + '" title="Open scenario source: ' + escAttr(scFileLabel || s.featureName) + '" aria-label="Open scenario source">' + svgIcon('file', 12) + '</button>'
                            : '';
                        return '<div class="bar-item' + (isTopHot ? ' is-top-hot' : '') + '">' +
                            '<button type="button" class="bar-row" data-action="open-timeline-scenario" data-scenario-id="' + esc(s.scenarioId) + '">' +
                                '<span class="bar-rank">' + (idx + 1) + '</span>' +
                                '<div class="bar-label">' + esc(s.exampleLabel ? s.scenarioName + ' [' + s.exampleLabel + ']' : s.scenarioName) + '<span class="bar-sub">' + esc(s.featureName) + (scFileLabel ? ' · <span class="bar-sub-src">' + esc(scFileLabel) + '</span>' : '') + '</span></div>' +
                                '<div class="bar-track">' + (widthPct > 0 ? '<div class="bar-fill' + fillCls + '" style="width:' + widthPct + '%"></div>' : '') + '</div>' +
                                '<span class="bar-share-col">' + shareHtml + '</span>' +
                                '<span class="bar-val-main' + (isSubMs ? ' subms' : '') + '">' + esc(fmtPerfMs(s.durationMs)) + '</span>' +
                                '<span class="bar-chevron">' + svgIcon('chevronRight', 12) + '</span>' +
                            '</button>' +
                            srcBtnHtml +
                        '</div>';
                    }).join('') + '</div>';
            }

            const perfCollapsed = Boolean(ui.collapsedSections.perf);
            const activePerfSource = activePerf === 'scenarios' ? perf.scenarioTimingSource : perf.stepTimingSource;
            const perfProvenanceText = timingProvenanceLabel(activePerfSource) + (activePerf === 'cumulative' || (activePerf === 'scenarios' && perf.hasParallelOverlap) ? ' · Accumulated' : '');
            perfSection = '<section class="section-card' + (perfCollapsed ? ' collapsed' : '') + '" aria-label="Performance summary">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="perf" aria-expanded="' + (!perfCollapsed ? 'true' : 'false') + '">' +
                            '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                            '<h3 class="section-title">Performance & Bottlenecks</h3>' +
                        '</button>' +
                        '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;" title="Timing provenance for this chart">' + esc(perfProvenanceText) + '</span>' +
                        '<button type="button" class="section-info-btn" data-action="toggle-insight" data-hover-insight="perf" aria-label="About Performance & Bottlenecks" aria-expanded="false">' + svgIcon('info', 12) + '</button>' +
                    '</div>' +
                    (!perfCollapsed
                        ? '<div class="mini-seg" role="group" aria-label="Performance view">' +
                            (cumSteps.length > 0 ? '<button type="button" class="mini-seg-btn' + (activePerf === 'cumulative' ? ' active' : '') + '" aria-pressed="' + (activePerf === 'cumulative' ? 'true' : 'false') + '" data-action="perf-view" data-view="cumulative">Total Cost</button>' : '') +
                            '<button type="button" class="mini-seg-btn' + (activePerf === 'scenarios' ? ' active' : '') + '" aria-pressed="' + (activePerf === 'scenarios' ? 'true' : 'false') + '" data-action="perf-view" data-view="scenarios">Scenarios</button>' +
                            (canShowStepsPerf ? '<button type="button" class="mini-seg-btn' + (activePerf === 'steps' ? ' active' : '') + '" aria-pressed="' + (activePerf === 'steps' ? 'true' : 'false') + '" data-action="perf-view" data-view="steps">Steps</button>' : '') +
                          '</div>'
                        : '') +
                '</div>' +
                (!perfCollapsed
                    ? perfBodyHtml +
                      '<div class="perf-footer">' +
                          '<span>Measured ' + perf.measuredScenarios + '/' + perf.totalScenarios + ' scenarios' + (canShowStepsPerf ? (' · ' + perf.measuredSteps + '/' + perf.totalSteps + ' steps') : ' · step durations unsupported') + (perf.timingIncomplete ? ' · incomplete' : '') + '</span>' +
                          '<span>Click a row to inspect in Timeline</span>' +
                      '</div>'
                    : '') +
            '</section>';
        }

        const bottomGrid = (featureSection && perfSection)
            ? '<div class="overview-bento-row">' + featureSection + perfSection + '</div>'
            : (featureSection + perfSection);

        return bannerHtml + heroBentoHtml + mapSection + failSummarySection + bottomGrid;
    }`;
}
