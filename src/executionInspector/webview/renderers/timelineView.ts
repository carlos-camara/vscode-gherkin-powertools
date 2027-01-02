/**
 * Client-side Timeline tab renderer (scenario picker/filter/sort, hidden-selection
 * notice, Scenario Outline results card, step execution waterfall, and Step Inspector).
 */
export function getTimelineViewScript(): string {
    return `    function renderTimeline(run) {
        if (!run.scenarios.length) {
            if (run.processError) {
                const errLine = (run.processError && typeof run.processError.message === 'string' && run.processError.message.trim())
                    ? run.processError.message.trim().split('\\n')[0]
                    : 'The test runner exited with an error before recording any scenarios.';
                return '<div class="empty-state" data-state-kind="process-error">' +
                    '<div style="font-size:26px;color:var(--ei-failed);" aria-hidden="true">✗</div>' +
                    '<h2>Timeline Unavailable Due to Process Error</h2>' +
                    '<p>' + esc(errLine) + '</p>' +
                    '<div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">' +
                        '<button class="btn primary compact" type="button" data-action="toggle-output">View Execution Output</button>' +
                        '<button class="btn compact" type="button" data-action="select-tab" data-tab="failures">Open Failures</button>' +
                        '<button class="btn compact" type="button" data-action="open-diagnostics">Diagnose Workspace</button>' +
                    '</div></div>';
            }
            if (run.status === 'cancelled') {
                return '<div class="empty-state" data-state-kind="cancelled">' +
                    '<div style="font-size:26px;color:var(--ei-warning);" aria-hidden="true">⊘</div>' +
                    '<h2>Execution Cancelled Before Scenarios Ran</h2>' +
                    '<p>No scenario timeline events were recorded before cancellation.</p>' +
                    '<div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">' +
                        '<button class="btn primary compact" type="button" data-action="toggle-output">View Execution Output</button>' +
                        '<button class="btn compact" type="button" data-action="open-testing-view">Open Testing View</button>' +
                    '</div></div>';
            }
            return '<div class="empty-state" data-state-kind="no-results">' +
                '<div style="font-size:26px;color:var(--ei-muted);" aria-hidden="true">○</div>' +
                '<h2>' + (run.isActive ? 'Waiting for Scenario Events...' : 'No Scenarios Recorded in This Run') + '</h2>' +
                '<p>' + (run.isActive ? 'The test runner is active and has not reported its first scenario yet.' : 'No scenarios or Scenario Outline rows were recorded in this execution.') + '</p>' +
                '<div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">' +
                    '<button class="btn primary compact" type="button" data-action="toggle-output">View Execution Output</button>' +
                    '<button class="btn compact" type="button" data-action="open-testing-view">Open Testing View</button>' +
                '</div></div>';
        }
        const unsupportedStepsBanner = (run.capabilities && run.capabilities.stepStatus === false)
            ? '<div class="banner warning" role="status" data-state-kind="unsupported" style="margin-bottom:10px;"><div><strong>Step-level timeline unsupported:</strong> ' + esc(run.framework || 'This framework') + ' reports scenario outcomes only.</div>' +
                '<button class="btn compact" type="button" data-action="select-tab" data-tab="overview">View Overview</button></div>'
            : '';
        let filtered = getFilteredTimelineScenarios(run);
        const tlFailedCount = filtered.filter(sc => isFail(sc.status)).length;
        const tlCanSortByFailures = tlFailedCount > 0 && tlFailedCount < filtered.length;
        if (!tlCanSortByFailures && ui.timelineSort === 'failures') {
            ui.timelineSort = 'order';
            filtered = getFilteredTimelineScenarios(run);
        }
        const hasTimelineFilter = Boolean(ui.timelineSearch.trim() || ui.timelineStatusFilter !== 'all');
        const explicitInFiltered = snapshot.selection.scenarioId
            ? filtered.find(s => s.id === snapshot.selection.scenarioId)
            : null;
        const explicitInRun = snapshot.selection.scenarioId
            ? run.scenarios.find(s => s.id === snapshot.selection.scenarioId)
            : null;
        // Preserve stable scenarioId when filters temporarily hide the selected scenario
        // instead of silently overwriting snapshot.selection.scenarioId with another row.
        const selectedHiddenByFilter = Boolean(explicitInRun && !explicitInFiltered && hasTimelineFilter);
        const selected = explicitInFiltered || (filtered.length > 0 ? pickBestDefaultTimelineScenario(filtered) : null);
        const selIdx = selected ? filtered.findIndex(s => s.id === selected.id) : -1;

        let slowestScenario = null;
        let slowestDur = 0;
        for (const sc of run.scenarios) {
            const scHasSteps = (sc.steps && sc.steps.length > 0) || (typeof sc.stepCount === 'number' && sc.stepCount > 0);
            if (scHasSteps && typeof sc.durationMs === 'number' && sc.durationMs > slowestDur) {
                slowestDur = sc.durationMs;
                slowestScenario = sc;
            }
        }
        const showSlowestJump = Boolean(slowestScenario && (!selected || selected.id !== slowestScenario.id));

        const MAX_TIMELINE_SELECT_OPTIONS = 200;
        let selectWindowStart = 0;
        let selectWindowEnd = filtered.length;
        if (filtered.length > MAX_TIMELINE_SELECT_OPTIONS) {
            const center = selIdx >= 0 ? selIdx : 0;
            const half = Math.floor(MAX_TIMELINE_SELECT_OPTIONS / 2);
            selectWindowStart = Math.max(0, Math.min(filtered.length - MAX_TIMELINE_SELECT_OPTIONS, center - half));
            selectWindowEnd = selectWindowStart + MAX_TIMELINE_SELECT_OPTIONS;
        }
        const selectWindow = filtered.slice(selectWindowStart, selectWindowEnd);

        const tlSearchQ = ui.timelineSearch.trim().toLowerCase();
        const tlStatusCounts = {
            all: 0,
            passed: 0,
            failed: 0,
            running: 0,
            skipped: 0,
            not_executed: 0,
            unknown: 0,
            cancelled: 0,
            pending: 0
        };
        for (const sc of run.scenarios) {
            if (tlSearchQ) {
                const tagsStr = (sc.tags && sc.tags.length) ? (' ' + sc.tags.join(' ')) : '';
                const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + tagsStr).toLowerCase();
                if (!hay.includes(tlSearchQ)) { continue; }
            }
            tlStatusCounts.all++;
            if (sc.status === 'passed') { tlStatusCounts.passed++; }
            else if (isFail(sc.status)) { tlStatusCounts.failed++; }
            else if (sc.status === 'running' || sc.status === 'starting') { tlStatusCounts.running++; }
            else if (sc.status === 'skipped') { tlStatusCounts.skipped++; }
            else if (sc.status === 'not_executed') { tlStatusCounts.not_executed++; }
            else if (sc.status === 'cancelled') { tlStatusCounts.cancelled++; }
            else if (sc.status === 'pending') { tlStatusCounts.pending++; }
            else { tlStatusCounts.unknown++; }
        }
        const visibleTlStatuses = ['all', 'passed', 'failed', 'running', 'skipped', 'not_executed', 'unknown', 'cancelled', 'pending'].filter(st =>
            st === 'all' || tlStatusCounts[st] > 0 || ui.timelineStatusFilter === st || (run.isActive && st === 'running')
        );

        const selectorBar = '<div class="timeline-controls">' +
            '<span class="search-wrap">' +
                '<span class="search-ico">' + svgIcon('search', 12) + '</span>' +
                '<input class="search-input" type="search" placeholder="Filter scenarios, features, or @tag..." value="' + esc(ui.timelineSearch) + '" data-action="timeline-search" aria-label="Search scenarios"/>' +
                (ui.timelineSearch
                    ? '<button type="button" class="search-clear-btn" data-action="clear-timeline-search" aria-label="Clear search" title="Clear search">×</button>'
                    : '<span class="search-kbd">/</span>') +
            '</span>' +
            '<select class="run-select" style="min-width:108px;max-width:156px;" data-action="timeline-status-filter" aria-label="Filter scenario status">' +
                visibleTlStatuses.map(st =>
                    '<option value="' + st + '"' + (ui.timelineStatusFilter === st ? ' selected' : '') + '>' + esc(statusLabel(st) + ' (' + tlStatusCounts[st] + ')') + '</option>'
                ).join('') +
            '</select>' +
            '<select class="page-size-select" data-action="timeline-sort" aria-label="Sort timeline scenarios">' +
                '<option value="order"' + (ui.timelineSort === 'order' ? ' selected' : '') + '>Sort: Order</option>' +
                '<option value="slowest"' + (ui.timelineSort === 'slowest' ? ' selected' : '') + '>Sort: Slowest</option>' +
                (tlCanSortByFailures ? '<option value="failures"' + (ui.timelineSort === 'failures' ? ' selected' : '') + '>Sort: Failures</option>' : '') +
                '<option value="name"' + (ui.timelineSort === 'name' ? ' selected' : '') + '>Sort: Name</option>' +
            '</select>' +
            '<select class="scenario-select" data-action="select-timeline-scenario" aria-label="Select scenario">' +
                (filtered.length === 0
                    ? '<option value="">No matching scenarios</option>'
                    : (selectWindowStart > 0 ? '<option value="" disabled>… ' + selectWindowStart + ' earlier scenarios (use search or Prev) …</option>' : '') +
                      selectWindow.map(sc =>
                        '<option value="' + esc(sc.id) + '"' + (selected && sc.id === selected.id ? ' selected' : '') + '>' +
                            statusSymbol(sc.status) + ' ' + esc(formatBoundedCellText(sc.featureName, 48)) + ' › ' + esc(formatBoundedCellText(formatScenarioTitle(sc), 96)) + ' (' + esc(fmtPerfMs(sc.durationMs)) + ')' +
                        '</option>'
                    ).join('') +
                      (selectWindowEnd < filtered.length ? '<option value="" disabled>… ' + (filtered.length - selectWindowEnd) + ' more scenarios (use search or Next) …</option>' : '')) +
            '</select>' +
            (showSlowestJump
                ? '<button class="btn compact" type="button" data-action="timeline-jump-slowest" data-scenario-id="' + esc(slowestScenario.id) + '" title="' + esc('Jump to slowest scenario: ' + formatScenarioTitle(slowestScenario) + ' (' + fmtMs(slowestDur) + ')') + '">' + svgIcon('zap', 12) + '<span>Slowest</span></button>'
                : '') +
            (filtered.length > 0 && selIdx >= 0 ? '<span class="timeline-pos-count">' + (selIdx + 1) + ' / ' + filtered.length + '</span>' : '') +
            '<button class="btn compact" type="button" data-action="timeline-prev"' + (selIdx <= 0 ? ' disabled' : '') + ' title="Previous scenario">' + svgIcon('chevronLeft', 12) + '<span>Prev</span></button>' +
            '<button class="btn compact" type="button" data-action="timeline-next"' + (selIdx < 0 || selIdx >= filtered.length - 1 ? ' disabled' : '') + ' title="Next scenario"><span>Next</span>' + svgIcon('chevronRight', 12) + '</button>' +
        '</div>';

        if (!selected) {
            return unsupportedStepsBanner + selectorBar + '<div class="section-card" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">' +
                '<p style="color:var(--ei-muted);margin:0;">' + (hasTimelineFilter ? 'No scenarios match the current Timeline filter.' : 'Select a scenario to inspect its step timeline.') + '</p>' +
                (hasTimelineFilter ? '<button class="btn compact" type="button" data-action="reset-timeline-filters">Clear Filter</button>' : '') +
            '</div>';
        }
        const hiddenSelectionBanner = selectedHiddenByFilter
            ? '<div class="banner warning" role="status" style="margin-bottom:10px;"><div>Selected scenario <strong>' + esc(formatScenarioTitle(explicitInRun)) + '</strong> is hidden by the current filter. Showing filtered match below without resetting your selection.</div><button class="btn compact" type="button" data-action="reset-timeline-filters">Clear Filter</button></div>'
            : '';

        const steps = selected.steps || [];
        const passedSteps = steps.filter(s => s.status === 'passed').length;
        const failedSteps = steps.filter(s => isFail(s.status)).length;
        const skippedSteps = steps.filter(s => s.status === 'skipped').length;
        const notExecutedSteps = steps.filter(s => s.status === 'not_executed').length;
        const unknownSteps = steps.filter(s => s.status === 'unknown').length;
        const cancelledSteps = steps.filter(s => s.status === 'cancelled').length;
        const selectedFreshness = getScenarioFreshness(run, selected);
        const isDeletedSelected = Boolean(selectedFreshness && selectedFreshness.state === 'deleted');
        const canRunSc = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && !isDeletedSelected && selected.featureUri && (!selected.isOutlineExample || run.capabilities.outlineExampleGranularity));
        const canDebugSc = Boolean(canRunSc && run.capabilities.debugging);

        let scFileShort = '';
        if (selected.featureUri) {
            try {
                scFileShort = decodeURIComponent(selected.featureUri.split('/').pop() || '');
            } catch {
                scFileShort = '';
            }
        }

        const stepSummaryParts = [];
        if (steps.length > 0) {
            if (passedSteps > 0) { stepSummaryParts.push(passedSteps + ' passed'); }
            if (failedSteps > 0) { stepSummaryParts.push(failedSteps + ' failed'); }
            if (skippedSteps > 0) { stepSummaryParts.push(skippedSteps + ' skipped'); }
            if (notExecutedSteps > 0) { stepSummaryParts.push(notExecutedSteps + ' not executed'); }
            if (unknownSteps > 0) { stepSummaryParts.push(unknownSteps + ' unknown'); }
            if (cancelledSteps > 0) { stepSummaryParts.push(cancelledSteps + ' cancelled'); }
            const inProgressSteps = steps.length - (passedSteps + failedSteps + skippedSteps + notExecutedSteps + unknownSteps + cancelledSteps);
            if (inProgressSteps > 0) { stepSummaryParts.push(inProgressSteps + ' in progress'); }
        }
        const stepCountSummary = selected.detailsDeferred
            ? (typeof selected.stepCount === 'number' && selected.stepCount > 0
                ? (selected.stepCount + ' step' + (selected.stepCount === 1 ? '' : 's') + ' (loading…)')
                : 'Loading step details…')
            : (steps.length > 0
            ? (stepSummaryParts.length === 1 && passedSteps === steps.length
                ? (passedSteps + ' step' + (passedSteps === 1 ? '' : 's') + ' passed')
                : (stepSummaryParts.length > 0 ? stepSummaryParts.join(', ') : (steps.length + ' step' + (steps.length === 1 ? '' : 's'))))
            : (selected.status === 'skipped'
                ? 'Skipped before running steps'
                : (selected.status === 'not_executed'
                    ? 'Not executed in this run'
                    : (selected.status === 'unknown'
                        ? 'Outcome unknown — run ended before reporting result'
                        : (selected.status === 'cancelled'
                            ? 'Cancelled before execution'
                            : (selected.status === 'pending' ? (run.isActive ? 'Queued in active execution' : 'Not executed in this run') : 'No steps recorded'))))));

        const summaryHtml = '<section class="section-card">' +
            '<div class="section-header" style="margin-bottom:6px;">' +
                '<div>' +
                    '<div style="font-size:15px;font-weight:600;letter-spacing:-0.015em;" title="' + escAttr(formatBoundedTooltip(formatScenarioTitle(selected))) + '">' + statusSymbol(selected.status) + ' ' + esc(formatBoundedCellText(formatScenarioTitle(selected), 160)) + '</div>' +
                    '<div style="font-size:12px;color:var(--ei-muted);margin-top:2px;">' + esc(selected.featureName) + (selected.ruleName ? ' · Rule: ' + esc(selected.ruleName) : '') + (selected.exampleLabel ? ' · Example: ' + esc(selected.exampleLabel) : '') + ' · ' + esc(stepCountSummary) + '</div>' +
                    (selected.tags && selected.tags.length > 0
                        ? '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;">' + selected.tags.map(t => {
                            const isActiveTag = ui.timelineSearch.trim().toLowerCase() === t.toLowerCase();
                            return '<button type="button" class="tag-pill tag-chip-btn' + (isActiveTag ? ' active' : '') + '" aria-pressed="' + (isActiveTag ? 'true' : 'false') + '" data-action="filter-timeline-tag" data-tag="' + escAttr(t) + '" title="' + escAttr(isActiveTag ? ('Clear ' + t + ' filter') : ('Filter Timeline by ' + t)) + '">' + esc(t) + '</button>';
                        }).join('') + '</div>'
                        : '') +
                '</div>' +
                '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
                    '<span class="meta-pill status-' + safeCssToken(selected.status) + '">' + esc(statusLabel(selected.status)) + '</span>' +
                    (outcomeAnnotationLabel(selected.outcomeAnnotation)
                        ? '<span class="meta-pill" title="Normalized framework outcome annotation">' + esc(outcomeAnnotationLabel(selected.outcomeAnnotation)) + '</span>'
                        : '') +
                    (selected.failureOrigin && selected.failureOrigin !== 'step' && failureOriginLabel(selected.failureOrigin, selected.failurePhase)
                        ? '<span class="meta-pill status-errored" title="Failure occurred outside Gherkin step execution">' + esc(failureOriginLabel(selected.failureOrigin, selected.failurePhase)) + '</span>'
                        : '') +
                    (typeof selected.durationMs === 'number'
                        ? '<span class="meta-pill" title="' + escAttr('Timing provenance: ' + timingProvenanceLabel(selected.timingSource || 'framework')) + '">' + esc(fmtMs(selected.durationMs) + (selected.timingSource ? ' · ' + timingProvenanceLabel(selected.timingSource) : '')) + '</span>'
                        : (selected.timingSource === 'unavailable'
                            ? '<span class="meta-pill" title="Framework did not report duration; no synthetic timing fabricated">Timing unavailable</span>'
                            : '')) +
                    (canRunSc
                        ? '<button class="btn compact primary" type="button" data-action="rerun-scenario" data-run-id="' + escAttr(run.id) + '" data-scenario-id="' + escAttr(selected.id) + '" title="Run this scenario via native TestController">' + svgIcon('play', 11) + '<span>Run</span></button>'
                        : '') +
                    (canDebugSc
                        ? '<button class="btn compact" type="button" data-action="debug-scenario" data-run-id="' + escAttr(run.id) + '" data-scenario-id="' + escAttr(selected.id) + '" title="Debug this scenario">' + svgIcon('bug', 12) + '<span>Debug</span></button>'
                        : '') +
                    (selectedFreshness && selectedFreshness.state === 'deleted'
                        ? '<span class="meta-pill delta-warn" title="' + escAttr(selectedFreshness.reason || 'Source file was deleted after this execution') + '">Deleted source</span>'
                        : (selectedFreshness && selectedFreshness.state === 'modified'
                            ? '<span class="meta-pill delta-warn" title="' + escAttr(selectedFreshness.reason || 'Source file was edited after this execution') + '">Stale source</span>'
                            : '')) +
                    (isSafeSourceUri(selected.featureUri) && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + escAttr(selected.featureUri) + '" data-line="' + safeLine(selected.line, 1) + '"' + (selectedFreshness && selectedFreshness.state === 'deleted' ? ' disabled title="Source feature file was deleted after this execution"' : (selectedFreshness && selectedFreshness.state === 'modified' ? ' title="Source file was edited after this run; recorded line may be stale"' : '')) + '>' + svgIcon('file', 12) + '<span>' + (selectedFreshness && selectedFreshness.state === 'modified' ? 'Open Feature (Stale)' : 'Open Feature') + '</span></button>'
                        : '') +
                    (isFail(selected.status)
                        ? '<button class="btn compact danger" type="button" data-action="open-failure-scenario" data-scenario-id="' + esc(selected.id) + '">Inspect Failure</button>'
                        : '') +
                '</div>' +
            '</div>' +
        '</section>' +
        renderOutlineResultsCard(run, selected);

        if (selected.detailsDeferred) {
            const loadingCard = '<section class="section-card timeline-empty-card" role="status" aria-busy="true" data-loading-scenario-detail="' + escAttr(selected.id) + '" aria-label="Loading step execution timeline">' +
                '<div class="timeline-empty-banner">' +
                    '<span class="timeline-empty-icon running" aria-hidden="true">●</span>' +
                    '<div style="flex:1;min-width:0;">' +
                        '<div style="font-weight:600;font-size:13.5px;">Loading step timeline...</div>' +
                        '<div style="font-size:12px;color:var(--ei-muted);margin-top:3px;line-height:1.5;">Fetching step timings, source links, and details for this scenario.</div>' +
                    '</div>' +
                '</div>' +
            '</section>';
            return unsupportedStepsBanner + selectorBar + hiddenSelectionBanner + summaryHtml + loadingCard;
        }

        if (steps.length === 0) {
            let emptyHeading = run.capabilities.stepStatus ? 'No Step Events Recorded' : 'Step Details Unsupported';
            let emptyDesc = run.capabilities.stepStatus
                ? 'This scenario completed without emitting individual step events.'
                : 'Step-level execution details are not provided by this framework.';

            if (selected.outcomeAnnotation === 'xfail') {
                emptyHeading = 'Expected Failure (XFAIL)';
                emptyDesc = selected.skipReason
                    ? 'Reported expected-failure reason from test runner:'
                    : 'This scenario failed as expected (marked xfail).';
            } else if (selected.status === 'skipped') {
                emptyHeading = 'Scenario Skipped';
                emptyDesc = selected.skipReason
                    ? 'Reported skip reason from test runner:'
                    : 'No steps were executed. Scenarios are typically skipped by a tag filter, a lifecycle hook calling skip, or an excluded feature.';
            } else if (selected.status === 'not_executed') {
                emptyHeading = 'Scenario Not Executed';
                emptyDesc = 'This scenario was selected for execution, but the run ended before reaching it (for example, filtered out or an earlier feature exited early).';
            } else if (selected.status === 'unknown') {
                emptyHeading = 'Outcome Unknown';
                emptyDesc = 'This scenario started executing, but the test runner terminated without reporting a final result.';
            } else if (selected.status === 'pending') {
                emptyHeading = run.isActive ? 'Waiting to Execute' : 'Scenario Not Executed';
                emptyDesc = run.isActive
                    ? 'This scenario is queued in the active run and has not started yet.'
                    : 'This scenario was queued for execution, but the run ended before reaching it (for example, an earlier feature failed to parse or exited early).';
            } else if (selected.status === 'cancelled') {
                emptyHeading = 'Scenario Cancelled';
                emptyDesc = 'The test run was cancelled before this scenario executed.';
            } else if (selected.failureOrigin === 'setup' && selected.error) {
                emptyHeading = 'Setup / Fixture Error (Before Steps Ran)';
                emptyDesc = 'A fixture or setup hook failed before scenario steps could execute:';
            } else if (selected.failureOrigin === 'teardown' && selected.error) {
                emptyHeading = 'Teardown Error';
                emptyDesc = 'A fixture or teardown hook failed while cleaning up after the scenario:';
            } else if (selected.failureOrigin === 'scenario_body' && selected.error) {
                emptyHeading = 'Scenario Body Failure';
                emptyDesc = 'The scenario test function failed outside a Gherkin step definition:';
            } else if (run.capabilities.stepStatus && selected.status === 'errored' && selected.error) {
                emptyHeading = 'Failed Before Running Steps';
                emptyDesc = 'The runner reported an error before any steps in this scenario executed:';
            }

            const srcDisplay = scFileShort ? (scFileShort + (selected.line ? ':' + selected.line : '')) : '';
            const emptySourceHtml = !run.capabilities.sourceNavigation
                ? '<span style="color:var(--ei-muted);">' + esc(srcDisplay ? (srcDisplay + ' (navigation unsupported by framework)') : 'Unsupported by framework') + '</span>'
                : (selected.featureUri
                    ? (isDeletedSelected
                        ? '<span style="color:var(--ei-muted);">' + esc((srcDisplay || selected.featureUri) + ' (deleted on disk)') + '</span>'
                        : (isSafeSourceUri(selected.featureUri)
                            ? '<button type="button" class="link-btn" data-action="open-source" data-uri="' + escAttr(selected.featureUri) + '" data-line="' + safeLine(selected.line, 1) + '">' + esc(srcDisplay || selected.featureUri) + '</button>'
                            : '<span style="color:var(--ei-muted);">' + esc(srcDisplay || selected.featureUri) + '</span>'))
                    : '<span style="color:var(--ei-muted);">Unavailable (not reported)</span>');
            const emptyCard = '<section class="section-card timeline-empty-card" aria-label="Scenario execution status">' +
                '<div class="timeline-empty-banner">' +
                    '<span class="timeline-empty-icon ' + safeCssToken(selected.status) + '" aria-hidden="true">' + statusSymbol(selected.status) + '</span>' +
                    '<div style="flex:1;min-width:0;">' +
                        '<div style="font-weight:600;font-size:13.5px;">' + esc(emptyHeading) + '</div>' +
                        '<div style="font-size:12px;color:var(--ei-muted);margin-top:3px;line-height:1.5;">' + esc(emptyDesc) + '</div>' +
                        (selected.skipReason ? '<div class="skip-reason-box">' + esc(selected.skipReason) + '</div>' : '') +
                        (selected.error && selected.error.message ? '<div class="skip-reason-box" style="color:var(--ei-failed);">' + esc(extractErrorHeadline(selected)) + '</div>' : '') +
                    '</div>' +
                '</div>' +
                '<div class="detail-kv" style="margin-bottom:0;">' +
                    '<div class="detail-k">Feature</div><div>' + esc(selected.featureName) + '</div>' +
                    '<div class="detail-k">Source</div><div>' + emptySourceHtml + '</div>' +
                    (selected.tags && selected.tags.length > 0
                        ? '<div class="detail-k">Tags</div><div style="display:flex;flex-wrap:wrap;gap:4px;">' + selected.tags.map(t => '<span class="tag-pill">' + esc(t) + '</span>').join('') + '</div>'
                        : '') +
                    '<div class="detail-k">Status</div><div><span class="meta-pill status-' + safeCssToken(selected.status) + '">' + statusSymbol(selected.status) + ' ' + esc(statusLabel(selected.status)) + '</span></div>' +
                '</div>' +
            '</section>';

            return unsupportedStepsBanner + selectorBar + hiddenSelectionBanner + summaryHtml + emptyCard;
        }

        const measuredSteps = steps.filter(s => typeof s.durationMs === 'number' && Number.isFinite(s.durationMs));
        const monotonicTimedSteps = steps.filter(s => typeof s.startTime === 'number' && typeof s.endTime === 'number' && s.endTime >= s.startTime);
        const hasClockSkewInSteps = steps.some(s => typeof s.startTime === 'number' && typeof s.endTime === 'number' && s.endTime < s.startTime);
        const hasTimestamps = Boolean(
            run.capabilities.stepTimestamps &&
            !hasClockSkewInSteps &&
            monotonicTimedSteps.length > 0
        );

        let timelineStart = 0;
        let totalSpanMs = 0;
        if (hasTimestamps) {
            const starts = monotonicTimedSteps.map(s => s.startTime);
            const ends = monotonicTimedSteps.map(s => (s.timingSource === 'framework' && typeof s.durationMs === 'number') ? (s.startTime + s.durationMs) : s.endTime);
            timelineStart = Math.min(...starts);
            totalSpanMs = Math.max(1, Math.max(...ends) - timelineStart);
        } else {
            totalSpanMs = Math.max(1, measuredSteps.reduce((acc, s) => acc + s.durationMs, 0));
        }

        let slowestStepId = null;
        let maxStepDur = -1;
        for (const s of measuredSteps) {
            if (s.durationMs > maxStepDur) {
                maxStepDur = s.durationMs;
                slowestStepId = s.id;
            }
        }

        const totalMeasuredMs = measuredSteps.reduce((acc, s) => acc + s.durationMs, 0);
        const firstFailedStep = steps.find(s => isFail(s.status)) || null;
        const dominantBottleneckStep = (
            slowestStepId &&
            measuredSteps.length > 1 &&
            maxStepDur >= 100 &&
            totalMeasuredMs > 0 &&
            (maxStepDur / totalMeasuredMs) >= 0.5
        )
            ? (steps.find(s => s.id === slowestStepId) || null)
            : null;
        let selectedStep = steps.find(s => s.id === ui.selectedStepId) || firstFailedStep || dominantBottleneckStep || steps[0] || null;
        if (selectedStep) {
            ui.selectedStepId = selectedStep.id;
        }
        const selectedStepIdx = selectedStep ? steps.findIndex(s => s.id === selectedStep.id) : -1;

        // Never fabricate a 0ms -> 1ms axis when no step has measured duration
        const axisHtml = measuredSteps.length === 0
            ? ''
            : (totalSpanMs < 4
                ? '<div class="timeline-axis"><div class="timeline-axis-ticks"><span>0ms</span><span>' + esc(fmtPerfMs(totalSpanMs)) + ' total</span></div></div>'
                : '<div class="timeline-axis"><div class="timeline-axis-ticks"><span>0ms</span><span>' + esc(fmtMs(totalSpanMs * 0.25)) + '</span><span>' + esc(fmtMs(totalSpanMs * 0.5)) + '</span><span>' + esc(fmtMs(totalSpanMs * 0.75)) + '</span><span>' + esc(fmtMs(totalSpanMs)) + '</span></div></div>');

        let runningOffset = 0;
        const rowsHtml = steps.length === 0
            ? '<div style="color:var(--ei-muted);font-size:12px;padding:8px 0;">' +
                (run.capabilities.stepStatus ? 'No step events recorded for this scenario.' : 'Step-level execution details are not provided by this framework.') +
              '</div>'
            : axisHtml +
              steps.map(st => {
                  const dur = typeof st.durationMs === 'number' ? st.durationMs : 0;
                  const isInstant = typeof st.durationMs === 'number' && st.durationMs === 0;
                  let leftPct = 0;
                  let widthPct = 0;
                  if (hasTimestamps && typeof st.startTime === 'number') {
                      leftPct = Math.max(0, Math.min(98, ((st.startTime - timelineStart) / totalSpanMs) * 100));
                      const spanDur = (st.timingSource === 'framework' && typeof st.durationMs === 'number')
                          ? st.durationMs
                          : (typeof st.endTime === 'number' && st.endTime >= st.startTime ? (st.endTime - st.startTime) : dur);
                      widthPct = isInstant ? 0 : Math.max(1.2, Math.min(100 - leftPct, (spanDur / totalSpanMs) * 100));
                  } else {
                      leftPct = Math.max(0, Math.min(98, (runningOffset / totalSpanMs) * 100));
                      widthPct = dur > 0 ? Math.max(1.2, Math.min(100 - leftPct, (dur / totalSpanMs) * 100)) : 0;
                      runningOffset += dur;
                  }
                  const fullPlain = (st.keyword ? st.keyword + ' ' : '') + st.text;
                  const shareStr = (typeof st.durationMs === 'number' && totalMeasuredMs > 0 && st.durationMs > 0) ? Math.round((st.durationMs / totalMeasuredMs) * 100) + '%' : '';
                  const isSlowest = st.id === slowestStepId && measuredSteps.length > 1 && maxStepDur > 0;
                  const isSel = selectedStep && selectedStep.id === st.id;
                  const safeLeft = safePct(leftPct, 0, 98);
                  const safeWidth = safePct(widthPct, 0, 100 - safeLeft);
                  const barStyle = isInstant
                      ? ('left:' + safeLeft.toFixed(2) + '%;')
                      : ('left:' + safeLeft.toFixed(2) + '%;width:' + safeWidth.toFixed(2) + '%;');
                  const durText = st.status === 'running' && typeof st.startTime === 'number' && Number.isFinite(st.startTime)
                      ? fmtMs(Math.max(0, Date.now() - st.startTime))
                      : ((st.status === 'skipped' || st.status === 'not_executed' || st.status === 'unknown' || st.status === 'cancelled') ? statusLabel(st.status) : fmtPerfMs(st.durationMs));
                  const showBgBadge = st.origin === 'feature_background' || st.origin === 'rule_background' || st.isBackground === true;
                  const bgTitle = st.origin === 'rule_background'
                      ? 'Inherited from Rule Background'
                      : (st.origin === 'feature_background' ? 'Inherited from Feature Background' : 'Inherited from Background');
                  const bgLabel = st.origin === 'rule_background'
                      ? 'Rule BG'
                      : (st.origin === 'feature_background' ? 'Feature BG' : 'BG');
                  const bgBadge = showBgBadge
                      ? '<span class="meta-pill" style="font-size:10px;padding:0 5px;flex-shrink:0;" title="' + bgTitle + '">' + bgLabel + '</span>'
                      : '';
                  return '<button type="button" class="waterfall-row' + (isSel ? ' selected' : '') + '" data-action="select-step" data-step-id="' + escAttr(st.id) + '" data-step-key="' + escAttr(st.id) + '" aria-current="' + (isSel ? 'step' : 'false') + '" tabindex="' + (isSel ? '0' : '-1') + '">' +
                      '<div class="waterfall-step-label" title="' + escAttr(fullPlain) + '"><span class="waterfall-step-text">' + statusSymbol(st.status) + ' ' + renderStepMarkup(st) + '</span>' + bgBadge + (isSlowest ? '<span class="slow-tag">Slowest</span>' : '') + '</div>' +
                      '<div class="waterfall-track">' +
                          (typeof st.durationMs === 'number' && Number.isFinite(st.durationMs)
                              ? '<div class="waterfall-bar ' + safeCssToken(st.status) + (isInstant ? ' is-instant' : '') + '" style="' + barStyle + '"></div>'
                              : '') +
                      '</div>' +
                      '<div class="bar-val"' + (st.status === 'running' && typeof st.startTime === 'number' && Number.isFinite(st.startTime) ? ' data-live-step-start="' + Math.floor(st.startTime) + '"' : '') + '>' + esc(durText) + (shareStr ? ' <span style="opacity:0.65;">(' + esc(shareStr) + ')</span>' : '') + '</div>' +
                  '</button>';
              }).join('');

        const stepSources = Array.from(new Set(measuredSteps.map(s => s.timingSource || 'framework').filter(s => s !== 'unavailable')));
        const scenarioStepProv = stepSources.length === 0 ? 'unavailable' : (stepSources.length === 1 ? stepSources[0] : 'mixed');
        const modeNote = measuredSteps.length === 0
            ? (!run.capabilities.stepDurations ? 'Step timing unsupported' : 'Timing unavailable')
            : (timingProvenanceLabel(scenarioStepProv) + (hasTimestamps ? ' · timestamps' : ' · sequential'));
        const timelineHint = measuredSteps.length === 0
            ? (!run.capabilities.stepDurations
                ? 'Step durations are not provided by this framework. Click a step or press ↑ / ↓ to inspect its details.'
                : 'Step timing data is unavailable for this scenario. Click a step or press ↑ / ↓ to inspect its details.')
            : 'Each bar shows when a step ran and how long it took. Click a step or press ↑ / ↓ to inspect its code.';

        const waterfallCard = '<section class="section-card" aria-label="Step execution timeline">' +
            '<div class="section-header">' +
                '<div class="map-header-left">' +
                    '<h3 class="section-title">Step Execution Timeline</h3>' +
                    '<span class="map-count-pill">' + steps.length + ' step' + (steps.length === 1 ? '' : 's') + '</span>' +
                    '<button type="button" class="section-info-btn" data-action="toggle-insight" data-hover-insight="timeline" aria-label="How to read Step Execution Timeline" aria-expanded="false">' + svgIcon('info', 12) + '</button>' +
                '</div>' +
                '<span class="meta-pill">' + esc(modeNote) + '</span>' +
            '</div>' +
            '<div class="timeline-hint">' + esc(timelineHint) + '</div>' +
            rowsHtml +
        '</section>';

        let stepDetailCard = '';
        if (selectedStep) {
            const fullText = (selectedStep.keyword ? selectedStep.keyword + ' ' : '') + selectedStep.text;
            const sharePct = (typeof selectedStep.durationMs === 'number' && totalMeasuredMs > 0)
                ? ((selectedStep.durationMs / totalMeasuredMs) * 100).toFixed(1) + '%'
                : '—';
            const gherkinLoc = selectedStep.location;
            const implLoc = selectedStep.implementationLocation;
            const cleanStepErr = selectedStep.error ? cleanErrorText(selectedStep.error.message) : '';

            const stepDurProvLabel = selectedStep.durationMs !== undefined
                ? timingProvenanceLabel(selectedStep.timingSource || 'framework')
                : (selectedStep.isHook && !run.capabilities.hookDurations
                    ? 'Hook timing unsupported by framework'
                    : (!run.capabilities.stepDurations ? 'Unsupported by framework' : 'Timing unavailable'));
            const gherkinUriSafe = Boolean(gherkinLoc && isSafeSourceUri(gherkinLoc.uri));
            const implUriSafe = Boolean(implLoc && isSafeSourceUri(implLoc.uri));
            const gherkinSourceValueHtml = !run.capabilities.sourceNavigation
                ? '<span style="color:var(--ei-muted);">' + esc(gherkinLoc ? ((gherkinLoc.displayPath || gherkinLoc.uri) + ':' + safeLine(gherkinLoc.line, 1) + ' (navigation unsupported)') : 'Unsupported by framework') + '</span>'
                : (gherkinLoc
                    ? (gherkinUriSafe
                        ? '<button type="button" class="link-btn" data-action="open-source" data-uri="' + escAttr(gherkinLoc.uri) + '" data-line="' + safeLine(gherkinLoc.line, 1) + '">' + esc((gherkinLoc.displayPath || gherkinLoc.uri) + ':' + safeLine(gherkinLoc.line, 1)) + '</button>'
                        : '<span style="color:var(--ei-muted);">' + esc((gherkinLoc.displayPath || gherkinLoc.uri) + ':' + safeLine(gherkinLoc.line, 1)) + '</span>')
                    : '<span style="color:var(--ei-muted);">Unavailable (not reported)</span>');
            const implSourceValueHtml = selectedStep.isHook
                ? '<span style="color:var(--ei-muted);">' + esc(selectedStep.hookKind ? ('Lifecycle hook (' + selectedStep.hookKind + ')') : 'Lifecycle hook') + '</span>'
                : (!run.capabilities.sourceNavigation
                    ? '<span style="color:var(--ei-muted);">' + esc(implLoc ? ((implLoc.displayPath || implLoc.uri) + ':' + safeLine(implLoc.line, 1) + ' (navigation unsupported)') : 'Unsupported by framework') + '</span>'
                    : (implLoc
                        ? (implUriSafe
                            ? '<button type="button" class="link-btn" data-action="open-source" data-uri="' + escAttr(implLoc.uri) + '" data-line="' + safeLine(implLoc.line, 1) + '">' + esc((implLoc.displayPath || implLoc.uri) + ':' + safeLine(implLoc.line, 1)) + '</button>'
                            : '<span style="color:var(--ei-muted);">' + esc((implLoc.displayPath || implLoc.uri) + ':' + safeLine(implLoc.line, 1)) + '</span>')
                        : '<span style="color:var(--ei-muted);">Not resolved or ambiguous</span>'));

            stepDetailCard = '<section class="section-card" aria-label="Selected step details">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<h3 class="section-title">Step Inspector</h3>' +
                        (selectedStepIdx >= 0 ? '<span class="map-count-pill">Step ' + (selectedStepIdx + 1) + ' of ' + steps.length + '</span>' : '') +
                    '</div>' +
                    '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
                        (gherkinUriSafe && run.capabilities.sourceNavigation
                            ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + escAttr(gherkinLoc.uri) + '" data-line="' + safeLine(gherkinLoc.line, 1) + '">' + svgIcon('file', 12) + '<span>Gherkin</span></button>'
                            : '') +
                        (implUriSafe && run.capabilities.sourceNavigation
                            ? '<button class="btn compact primary" type="button" data-action="open-source" data-uri="' + escAttr(implLoc.uri) + '" data-line="' + safeLine(implLoc.line, 1) + '">' + svgIcon('code', 12) + '<span>Step Code</span></button>'
                            : '') +
                        '<button class="btn compact" type="button" data-action="copy-text" data-label="Step text" data-text="' + escAttr(fullText) + '">' + svgIcon('copy', 12) + '<span>Copy</span></button>' +
                        (selectedStep.error
                            ? '<button class="btn compact" type="button" data-action="copy-text" data-label="Error message" data-text="' + escAttr(cleanStepErr || selectedStep.error.message) + '">' + svgIcon('copy', 12) + '<span>Error</span></button>'
                            : '') +
                    '</div>' +
                '</div>' +
                '<div class="detail-kv">' +
                    '<div class="detail-k">Step</div><div>' + renderStepMarkup(selectedStep) + '</div>' +
                    '<div class="detail-k">Status</div><div><span class="meta-pill status-' + safeCssToken(selectedStep.status) + '">' + statusSymbol(selectedStep.status) + ' ' + esc(statusLabel(selectedStep.status)) + '</span></div>' +
                    '<div class="detail-k">Duration</div><div><strong>' + esc(fmtPerfMs(selectedStep.durationMs)) + '</strong> <span style="color:var(--ei-muted);">(' + (selectedStep.durationMs !== undefined && sharePct !== '—' ? (esc(sharePct) + ' of measured scenario time · ') : '') + esc(stepDurProvLabel) + ')</span></div>' +
                    '<div class="detail-k">Gherkin Source</div><div>' + gherkinSourceValueHtml + '</div>' +
                    '<div class="detail-k">Implementation</div><div>' + implSourceValueHtml + '</div>' +
                '</div>' +
                (selectedStep.error ? '<pre class="code-block">' + esc(cleanStepErr || selectedStep.error.message) + '</pre>' : '') +
                (selectedStep.output && selectedStep.output.trim().length > 0 ? '<details style="margin-top:8px;"><summary style="cursor:pointer;font-size:12px;">Step Output</summary><pre class="code-block">' + esc(selectedStep.output) + '</pre></details>' : '') +
            '</section>';
        }

        const phaseFailureBanner = (
            selected.error &&
            (selected.failureOrigin === 'setup' || selected.failureOrigin === 'teardown' || selected.failureOrigin === 'scenario_body')
        )
            ? '<div class="banner error" role="alert" style="margin-bottom:10px;"><div><strong>' + esc(failureOriginLabel(selected.failureOrigin, selected.failurePhase)) + ':</strong> ' + esc(extractErrorHeadline(selected)) + '</div>' +
                '<button class="btn compact" type="button" data-action="open-failure-scenario" data-scenario-id="' + escAttr(selected.id) + '">Inspect Failure</button></div>'
            : '';

        return unsupportedStepsBanner + selectorBar + hiddenSelectionBanner + summaryHtml + phaseFailureBanner + '<div class="timeline-split"><div>' + waterfallCard + '</div><div class="timeline-sticky">' + stepDetailCard + '</div></div>';
    }`;
}
