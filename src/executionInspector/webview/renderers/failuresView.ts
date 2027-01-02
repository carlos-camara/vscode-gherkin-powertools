/**
 * Client-side Failures tab renderer (similar-failure cluster bar, searchable failure
 * list, Assertion Comparison, error callout, stack trace, step trail, and rerun/debug).
 */
export function getFailuresViewScript(): string {
    return `    function renderFailures(run) {
        const c = run.counts;
        const allFailed = run.scenarios.filter(s => isFail(s.status));
        if (allFailed.length === 0 && !run.processError) {
            let stateKind = 'no-failures';
            let iconChar = '✓';
            let iconColor = 'var(--ei-passed)';
            let emptyHeading = 'Zero Failures in Run #' + run.sequenceNumber;
            let emptyDesc = 'Every executed scenario passed cleanly.';
            let actionsHtml =
                '<button class="btn primary compact" type="button" data-action="select-tab" data-tab="overview">View Overview</button>' +
                '<button class="btn compact" type="button" data-action="select-tab" data-tab="timeline">Open Timeline</button>';

            if (run.status === 'cancelled') {
                stateKind = 'cancelled';
                iconChar = '⊘';
                iconColor = 'var(--ei-warning)';
                emptyHeading = 'Execution Cancelled — No Failures Recorded (Run #' + run.sequenceNumber + ')';
                emptyDesc = c.executed > 0
                    ? ('Run was cancelled after ' + c.executed + ' executed scenario' + (c.executed === 1 ? '' : 's') + ' (' + c.completed + '/' + c.total + ' completed) with no reported failures.')
                    : 'Run was cancelled before any scenarios finished executing.';
                actionsHtml =
                    '<button class="btn primary compact" type="button" data-action="select-tab" data-tab="overview">View Overview</button>' +
                    '<button class="btn compact" type="button" data-action="toggle-output">View Execution Output</button>';
            } else if (c.total === 0) {
                stateKind = 'no-results';
                iconChar = '○';
                iconColor = 'var(--ei-muted)';
                emptyHeading = 'No Test Cases Selected in Run #' + run.sequenceNumber;
                emptyDesc = 'No executable scenarios or Scenario Outline rows were selected or discovered in this run.';
                actionsHtml =
                    '<button class="btn primary compact" type="button" data-action="open-testing-view">Open Testing View</button>' +
                    '<button class="btn compact" type="button" data-action="toggle-output">View Execution Output</button>';
            } else if (c.executed === 0) {
                stateKind = 'no-results';
                iconChar = '○';
                iconColor = 'var(--ei-muted)';
                emptyHeading = 'No Failures — 0 Executed in Run #' + run.sequenceNumber;
                emptyDesc = 'No scenarios executed to a pass/fail outcome (' + c.completed + '/' + c.total + ' completed as skipped, not executed, cancelled, or unknown).';
                actionsHtml =
                    '<button class="btn primary compact" type="button" data-action="select-tab" data-tab="overview">View Overview</button>' +
                    '<button class="btn compact" type="button" data-action="toggle-output">View Execution Output</button>';
            } else if (c.unknown > 0 || c.notExecuted > 0 || c.cancelled > 0) {
                iconChar = c.unknown > 0 ? statusSymbol('unknown') : statusSymbol('passed');
                iconColor = c.unknown > 0 ? 'var(--ei-muted)' : 'var(--ei-passed)';
                const nonExecBits = [];
                if (c.notExecuted > 0) { nonExecBits.push(c.notExecuted + ' not executed'); }
                if (c.unknown > 0) { nonExecBits.push(c.unknown + ' unknown'); }
                if (c.cancelled > 0) { nonExecBits.push(c.cancelled + ' cancelled'); }
                emptyDesc = 'All ' + c.executed + ' executed scenario' + (c.executed === 1 ? '' : 's') + ' passed (' + nonExecBits.join(', ') + ').';
            }
            return '<div class="empty-state" data-state-kind="' + stateKind + '">' +
                '<div style="font-size:28px;color:' + iconColor + ';" aria-hidden="true">' + iconChar + '</div>' +
                '<h2>' + esc(emptyHeading) + '</h2>' +
                '<p>' + esc(emptyDesc) + '</p>' +
                '<div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">' + actionsHtml + '</div>' +
            '</div>';
        }

        if (allFailed.length === 0 && run.processError) {
            const procMsg = (run.processError && typeof run.processError.message === 'string' && run.processError.message.trim())
                ? run.processError.message
                : 'The test runner failed without producing an error message. Inspect the output panel or run workspace diagnostics.';
            return '<section class="section-card" data-state-kind="process-error">' +
                '<div class="section-header"><h3 class="section-title">Execution Process Failure</h3>' +
                    '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                        '<button class="btn primary compact" type="button" data-action="toggle-output">View Execution Output</button>' +
                        '<button class="btn compact" type="button" data-action="open-native-output">VS Code Output</button>' +
                        '<button class="btn compact" type="button" data-action="open-diagnostics">Diagnose Workspace</button>' +
                        '<button class="btn compact" type="button" data-action="open-execution-settings">Execution Settings</button>' +
                        '<button class="btn compact" type="button" data-action="copy-text" data-label="Process error" data-text="' + esc(procMsg) + '">Copy Error</button>' +
                    '</div>' +
                '</div>' +
                '<pre class="code-block">' + esc(procMsg) + '</pre>' +
            '</section>';
        }

        const clusters = run.failureClusters || [];
        if (ui.failureClusterId !== 'all' && !clusters.some(cl => cl.id === ui.failureClusterId)) {
            ui.failureClusterId = 'all';
        }
        const regressionIds = new Set((run.comparisonDelta && run.comparisonDelta.regressionScenarioIds) || []);
        const filtered = getFilteredFailures(run);

        const hasFailureFilter = Boolean((ui.failureSearch && ui.failureSearch.trim()) || ui.failureClusterId !== 'all' || ui.regressionsOnly || ui.erroredOnly);
        const explicitFailureInRun = snapshot.selection.scenarioId
            ? allFailed.find(s => s.id === snapshot.selection.scenarioId) || null
            : null;
        const selectedInFiltered = filtered.find(s => s.id === snapshot.selection.scenarioId) || null;
        const failureSelectedHiddenByFilter = Boolean(explicitFailureInRun && !selectedInFiltered && hasFailureFilter);
        const selected = selectedInFiltered || filtered[0] || allFailed[0];
        const selIdx = selected ? filtered.findIndex(s => s.id === selected.id) : -1;

        const failurePageSize = Math.max(10, Math.min(200, ui.failurePageSize || 50));
        const failureTotalPages = Math.max(1, Math.ceil(filtered.length / failurePageSize));
        const selectedFailurePage = selIdx >= 0 ? (Math.floor(selIdx / failurePageSize) + 1) : -1;
        if (selectedFailurePage > 0 && selected && ui.failureLastAutoSelectionId !== selected.id) {
            ui.failurePage = selectedFailurePage;
            ui.failureLastAutoSelectionId = selected.id;
        }
        const curFailurePage = Math.max(1, Math.min(failureTotalPages, ui.failurePage || 1));
        ui.failurePage = curFailurePage;
        const failureStartIdx = (curFailurePage - 1) * failurePageSize;
        const pageFailures = filtered.slice(failureStartIdx, failureStartIdx + failurePageSize);
        const failurePaginationHtml = renderPaginationBar({
            page: curFailurePage,
            totalPages: failureTotalPages,
            startIdx: failureStartIdx,
            endIdx: failureStartIdx + pageFailures.length,
            totalItems: filtered.length,
            unitLabel: 'failures',
            pageAction: 'failure-page',
            sizeAction: 'failure-page-size',
            viewKey: 'failures',
            pageSize: failurePageSize,
            sizeOptions: [25, 50, 100]
        });
        const hiddenFailureSelectionBanner = failureSelectedHiddenByFilter
            ? '<div class="banner warning" role="status" style="margin-bottom:8px;"><div>Selected failure <strong>' + esc(formatBoundedCellText(formatScenarioTitle(explicitFailureInRun), 100)) + '</strong> is hidden by the active filter. Selection remains preserved.</div><button type="button" class="btn compact" data-action="reset-failure-filters">Clear Filter</button></div>'
            : '';
        const failAvail = run.availability || null;
        const canBatchRerun = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && (!failAvail || failAvail.hasRerunnableFailures));
        const failBatchHint = !snapshot.isWorkspaceTrusted
            ? 'Disabled in untrusted workspace'
            : (run.isActive
                ? 'Unavailable while execution is running'
                : (failAvail && !failAvail.hasRerunnableFailures
                    ? (failAvail.allSourcesMissing ? 'Source locations unavailable for failed scenarios' : (!run.capabilities.outlineExampleGranularity ? 'Precise outline example rerun is not supported by this framework' : 'No rerunnable failed scenarios available'))
                    : 'Rerun all failed scenarios'));

        // Similar Failure Cluster Filter Bar with pinned right action
        const erroredScenarios = allFailed.filter(s => s.status === 'errored');
        const erroredOnlyCount = erroredScenarios.length;
        const hasProcessOrHookError = Boolean(
            run.processError ||
            erroredScenarios.some(s =>
                (typeof s.stepCount === 'number' ? s.stepCount === 0 : (!s.steps || s.steps.length === 0)) ||
                s.failureOrigin === 'setup' ||
                s.failureOrigin === 'teardown' ||
                s.failureOrigin === 'collection' ||
                Boolean(s.failedStepSummary && s.failedStepSummary.isHook) ||
                (s.steps && s.steps.some(st => st.isHook && isFail(st.status)))
            )
        );
        const erroredChipLabel = hasProcessOrHookError ? 'Process Errors' : 'Runtime Errors';
        const erroredChipTitle = hasProcessOrHookError
            ? 'Filter to runner, parser, and hook errors (excluding normal step assertion failures)'
            : 'Filter to runtime step exceptions such as RuntimeError or TimeoutError (excluding assertion failures)';
        const maxInlineClusters = (ui.clustersExpanded || clusters.length <= 6) ? clusters.length : 5;
        const hiddenClusters = Math.max(0, clusters.length - maxInlineClusters);
        const allFailuresChipActive = ui.failureClusterId === 'all' && !ui.regressionsOnly && !ui.erroredOnly;
        let chipsHtml = '<button type="button" class="chip' + (allFailuresChipActive ? ' active' : '') + '" aria-pressed="' + (allFailuresChipActive ? 'true' : 'false') + '" data-action="failure-cluster" data-cluster-id="all">All Failures (' + allFailed.length + ')</button>';
        if (erroredOnlyCount > 0 && (erroredOnlyCount < allFailed.length || ui.erroredOnly)) {
            chipsHtml += '<button type="button" class="chip' + (ui.erroredOnly ? ' active' : '') + '" aria-pressed="' + (ui.erroredOnly ? 'true' : 'false') + '" data-action="toggle-errored-only" title="' + escAttr(erroredChipTitle) + '"><span class="chip-dot failed" aria-hidden="true"></span><span>' + esc(erroredChipLabel + ' (' + erroredOnlyCount + ')') + '</span></button>';
        }
        if (regressionIds.size > 0) {
            chipsHtml += '<button type="button" class="chip' + (ui.regressionsOnly ? ' active' : '') + '" aria-pressed="' + (ui.regressionsOnly ? 'true' : 'false') + '" data-action="toggle-regressions-only">Regressions (' + regressionIds.size + ')</button>';
        }
        if (clusters.length > 1 || (clusters.length === 1 && clusters[0].count > 1)) {
            const visibleClusters = clusters.slice(0, maxInlineClusters);
            const sigCounts = new Map();
            const sigPaths = new Map();
            const clusterSampleLoc = new Map();
            for (const cl of visibleClusters) {
                const baseSig = cl.signature.length > 52 ? cl.signature.slice(0, 51) + '…' : cl.signature;
                sigCounts.set(baseSig, (sigCounts.get(baseSig) || 0) + 1);
                const sampleSc = cl.scenarioIds && cl.scenarioIds.length > 0
                    ? allFailed.find(s => s.id === cl.scenarioIds[0])
                    : null;
                const sampleFailedStep = sampleSc ? sampleSc.steps.find(st => isFail(st.status)) : null;
                const sampleLoc = (sampleFailedStep && sampleFailedStep.error && sampleFailedStep.error.location)
                    || (sampleSc && sampleSc.error && sampleSc.error.location)
                    || null;
                clusterSampleLoc.set(cl.id, sampleLoc);
                if (sampleLoc && sampleLoc.displayPath) {
                    if (!sigPaths.has(baseSig)) { sigPaths.set(baseSig, new Set()); }
                    sigPaths.get(baseSig).add(sampleLoc.displayPath);
                }
            }
            chipsHtml += '<span class="cluster-divider" aria-hidden="true"></span>';
            chipsHtml += visibleClusters.map(cl => {
                const baseSig = cl.signature.length > 52 ? cl.signature.slice(0, 51) + '…' : cl.signature;
                let displaySig = baseSig;
                if ((sigCounts.get(baseSig) || 0) > 1) {
                    const sampleLoc = clusterSampleLoc.get(cl.id) || null;
                    const pathsForSig = sigPaths.get(baseSig);
                    const sameLongFile = Boolean(
                        sampleLoc &&
                        sampleLoc.displayPath &&
                        sampleLoc.line &&
                        sampleLoc.displayPath.length > 24 &&
                        pathsForSig &&
                        pathsForSig.size === 1
                    );
                    const suffix = sampleLoc && sampleLoc.displayPath
                        ? (sameLongFile ? ('L' + sampleLoc.line) : (sampleLoc.displayPath + (sampleLoc.line ? ':' + sampleLoc.line : '')))
                        : String(cl.fingerprint || cl.id).slice(-5);
                    const maxMsgLen = sameLongFile ? 44 : 34;
                    const trimmed = cl.signature.length > maxMsgLen ? cl.signature.slice(0, maxMsgLen - 1) + '…' : cl.signature;
                    displaySig = trimmed + ' · ' + suffix;
                }
                return '<button type="button" class="chip' + (ui.failureClusterId === cl.id ? ' active' : '') + '" aria-pressed="' + (ui.failureClusterId === cl.id ? 'true' : 'false') + '" data-action="failure-cluster" data-cluster-id="' + esc(cl.id) + '" title="' + esc('Similar failures (' + (cl.fingerprint || cl.id) + '): ' + cl.signature) + '"><span class="cluster-count">' + cl.count + '×</span><span>' + esc(displaySig) + '</span></button>';
            }).join('');
            if (hiddenClusters > 0) {
                chipsHtml += '<button type="button" class="chip" data-action="toggle-clusters-expand">+' + hiddenClusters + ' more</button>';
            } else if (clusters.length > 6) {
                chipsHtml += '<button type="button" class="chip" data-action="toggle-clusters-expand">Show less</button>';
            }
        }
        const processErrorAlertBanner = run.processError
            ? (function () {
                const procMsg = (run.processError && typeof run.processError.message === 'string' && run.processError.message.trim())
                    ? run.processError.message
                    : 'The test runner reported a process error alongside scenario failures.';
                return '<section class="banner error" role="alert" data-state-kind="process-error" style="margin-bottom:10px;align-items:flex-start;flex-wrap:wrap;gap:8px;">' +
                    '<div style="flex:1 1 280px;min-width:0;">' +
                        '<strong>Runner Process Error:</strong> ' + esc(formatBoundedCellText(procMsg, 220)) +
                    '</div>' +
                    '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                        '<button class="btn compact" type="button" data-action="toggle-output">View Execution Output</button>' +
                        '<button class="btn compact" type="button" data-action="open-native-output">VS Code Output</button>' +
                        '<button class="btn compact" type="button" data-action="open-diagnostics">Diagnose Workspace</button>' +
                        '<button class="btn compact" type="button" data-action="open-execution-settings">Execution Settings</button>' +
                        '<button class="btn compact" type="button" data-action="copy-text" data-label="Process error" data-text="' + esc(procMsg) + '">Copy Error</button>' +
                    '</div>' +
                '</section>';
            })()
            : '';
        const clusterBarHtml = processErrorAlertBanner + '<div class="failures-top-bar" role="group" aria-label="Filter by similar failure group">' +
            '<div class="cluster-chips">' + chipsHtml + '</div>' +
            '<div class="failures-top-actions">' +
                '<button type="button" class="btn compact primary" data-action="rerun-failed" data-run-id="' + esc(run.id) + '" title="' + esc(failBatchHint) + '"' + (canBatchRerun ? '' : ' disabled') + '>' + svgIcon('refresh', 12) + '<span>Rerun All Failed (' + allFailed.length + ')</span></button>' +
            '</div>' +
        '</div>';

        const countLabel = filtered.length > 0 && selIdx >= 0
            ? (selIdx + 1) + ' / ' + filtered.length
            : (filtered.length + ' shown');

        const listPane = '<aside class="section-card" aria-label="Failed scenarios list">' +
            '<div class="toolbar-row" style="margin-bottom:8px;">' +
                '<span class="search-wrap" style="max-width:none;">' +
                    '<span class="search-ico">' + svgIcon('search', 12) + '</span>' +
                    '<input class="search-input" type="search" placeholder="Search failures or errors..." value="' + esc(ui.failureSearch) + '" data-action="failure-search" aria-label="Search failed scenarios"/>' +
                    (ui.failureSearch
                        ? '<button type="button" class="search-clear-btn" data-action="clear-failure-search" aria-label="Clear failure search" title="Clear search">×</button>'
                        : '<span class="search-kbd">/</span>') +
                '</span>' +
            '</div>' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-size:11.5px;color:var(--ei-muted);font-variant-numeric:tabular-nums;">' +
                '<span>' + esc(countLabel) + '</span>' +
                '<div style="display:flex;gap:4px;">' +
                    '<button class="btn compact" type="button" data-action="failure-prev"' + (selIdx <= 0 ? ' disabled' : '') + ' title="Previous failure (ArrowUp)">' + svgIcon('chevronLeft', 12) + '<span>Prev</span></button>' +
                    '<button class="btn compact" type="button" data-action="failure-next"' + (selIdx < 0 || selIdx >= filtered.length - 1 ? ' disabled' : '') + ' title="Next failure (ArrowDown)"><span>Next</span>' + svgIcon('chevronRight', 12) + '</button>' +
                '</div>' +
            '</div>' +
            hiddenFailureSelectionBanner +
            '<div class="failure-list" role="listbox" aria-label="Failed scenarios">' +
                (filtered.length === 0
                    ? '<div style="font-size:12px;color:var(--ei-muted);padding:10px 2px;">No failures match the current filter.</div>'
                    : pageFailures.map(sc => {
                        const active = selected && sc.id === selected.id;
                        const errLine = extractErrorHeadline(sc);
                        const isReg = regressionIds.has(sc.id);
                        const navOriginLabel = (sc.failureOrigin && sc.failureOrigin !== 'step')
                            ? failureOriginLabel(sc.failureOrigin, sc.failurePhase)
                            : '';
                        const navAnnLabel = outcomeAnnotationLabel(sc.outcomeAnnotation);
                        const metaSub = sc.featureName + (typeof sc.durationMs === 'number' ? ' · ' + fmtMs(sc.durationMs) : '');
                        return '<button type="button" class="failure-nav-item' + (active ? ' selected' : '') + '" role="option" tabindex="' + (active ? '0' : '-1') + '" aria-selected="' + (active ? 'true' : 'false') + '" data-row-key="' + esc(sc.id) + '" data-action="open-failure-scenario" data-scenario-id="' + esc(sc.id) + '">' +
                            '<span class="failure-nav-badge" aria-hidden="true">' + statusSymbol(sc.status) + '</span>' +
                            '<span class="failure-nav-body">' +
                                '<div class="failure-nav-title">' +
                                    '<span>' + esc(formatBoundedCellText(formatScenarioTitle(sc), 120)) + '</span>' +
                                    (navOriginLabel ? '<span class="meta-pill status-errored" style="padding:0 5px;font-size:9.5px;">' + esc(navOriginLabel) + '</span>' : '') +
                                    (navAnnLabel ? '<span class="meta-pill" style="padding:0 5px;font-size:9.5px;">' + esc(navAnnLabel) + '</span>' : '') +
                                    (isReg ? '<span class="meta-pill delta-bad" style="padding:0 5px;font-size:9.5px;">Regression</span>' : '') +
                                '</div>' +
                                '<div class="failure-nav-meta">' + esc(formatBoundedCellText(metaSub, 100)) + '</div>' +
                                '<div class="failure-nav-err" title="' + esc(formatBoundedTooltip(errLine)) + '">' + esc(formatBoundedCellText(errLine, 140)) + '</div>' +
                            '</span>' +
                        '</button>';
                    }).join('')) +
            '</div>' +
            failurePaginationHtml +
        '</aside>';

        const failedStep = selected.steps.find(st => isFail(st.status));
        const selectedOrigin = selected.failureOrigin || (selected.error && selected.error.failureOrigin) || (failedStep ? 'step' : undefined);
        const preferScenarioPhaseError = Boolean(
            selected.error &&
            (selectedOrigin === 'setup' || selectedOrigin === 'teardown' || selectedOrigin === 'collection' || !failedStep)
        );
        const activeError = preferScenarioPhaseError ? selected.error : ((failedStep && failedStep.error) || selected.error);
        const activeOriginLabel = failureOriginLabel(selectedOrigin, selected.failurePhase || (activeError && activeError.phase));
        const activeAnnLabel = outcomeAnnotationLabel(selected.outcomeAnnotation);
        const selectedCluster = clusters.find(cl => cl.scenarioIds && cl.scenarioIds.includes(selected.id)) || null;
        const selectedFreshness = getScenarioFreshness(run, selected);
        const isDeletedFailSrc = Boolean((selected.sourceFreshness && selected.sourceFreshness.state === 'deleted') || (selectedFreshness && selectedFreshness.state === 'deleted'));
        const isStaleFailSrc = Boolean((selected.sourceFreshness && selected.sourceFreshness.state === 'modified') || (selectedFreshness && selectedFreshness.state === 'modified'));
        const canRerun = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && !isDeletedFailSrc && selected.featureUri && (!selected.isOutlineExample || run.capabilities.outlineExampleGranularity));
        const canDebug = Boolean(canRerun && run.capabilities.debugging);
        const rerunHint = !snapshot.isWorkspaceTrusted
            ? 'Disabled in untrusted workspace'
            : (run.isActive
                ? 'Unavailable while execution is running'
                : (isDeletedFailSrc
                    ? 'Source file was deleted after this execution'
                    : (!selected.featureUri
                        ? 'Source location unavailable for this scenario'
                        : (selected.isOutlineExample && !run.capabilities.outlineExampleGranularity
                            ? 'Precise example-level rerun is not supported by this framework'
                            : 'Rerun this exact test case via native TestController'))));
        const debugHint = !run.capabilities.debugging ? 'Debugging is not supported by this framework' : rerunHint;

        const errLoc = activeError && activeError.location ? activeError.location : null;
        const errLocLabel = errLoc
            ? ((errLoc.displayPath || 'Error Line') + (errLoc.line ? ':' + errLoc.line : ''))
            : 'Error Line';
        const cleanErrMsg = activeError ? cleanErrorText(activeError.message) : '';
        const errHeadline = extractErrorHeadline(selected);

        const sharedRootBannerHtml = (selectedCluster && selectedCluster.count > 1)
            ? '<div class="failure-shared-banner" title="' + esc('Heuristic similar-failure group ' + (selectedCluster.fingerprint || selectedCluster.id) + ' (not a proven root cause)') + '">' +
                '<span><strong>Similar failures</strong> · <strong>' + selectedCluster.count + ' scenarios</strong> share fingerprint <code>' + esc(selectedCluster.fingerprint || selectedCluster.id) + '</code></span>' +
                (ui.failureClusterId === selectedCluster.id
                    ? '<button type="button" class="btn compact" data-action="failure-cluster" data-cluster-id="all">Show All Failures</button>'
                    : '<button type="button" class="btn compact" data-action="failure-cluster" data-cluster-id="' + esc(selectedCluster.id) + '">Filter Group (' + selectedCluster.count + ')</button>') +
              '</div>'
            : '';

        const hasStructuredAssertionDiff = Boolean(
            run.capabilities.structuredAssertionDiff &&
            activeError &&
            typeof activeError.expected === 'string' &&
            activeError.expected.trim().length > 0 &&
            typeof activeError.actual === 'string' &&
            activeError.actual.trim().length > 0
        );
        const assertionHtml = hasStructuredAssertionDiff
            ? '<div style="margin-top:12px;"><div class="section-title">Assertion Comparison</div>' +
                '<div class="assertion-grid">' +
                    '<div class="assertion-box expected"><div class="kpi-label">Expected</div><pre style="margin:6px 0 0;font-family:var(--ei-mono);white-space:pre-wrap;">' + esc(activeError.expected) + '</pre></div>' +
                    '<div class="assertion-box actual"><div class="kpi-label">Actual</div><pre style="margin:6px 0 0;font-family:var(--ei-mono);white-space:pre-wrap;">' + esc(activeError.actual) + '</pre></div>' +
                '</div></div>'
            : '';

        let displayErrHeadline = errHeadline;
        if (activeError && activeError.exceptionType) {
            const typePrefix = activeError.exceptionType + ':';
            if (displayErrHeadline.startsWith(typePrefix)) {
                const stripped = displayErrHeadline.slice(typePrefix.length).trim();
                if (stripped) {
                    displayErrHeadline = stripped;
                }
            }
        }

        const cleanErrLines = cleanErrMsg ? cleanErrMsg.split('\\n').map(l => l.trim()).filter(Boolean) : [];
        const hasExtraErrorDetail = cleanErrLines.some(line =>
            line !== errHeadline &&
            line !== displayErrHeadline &&
            !(selected.steps.length > 0 && /^Step:\\s*/i.test(line))
        );

        const errorCalloutHtml = activeError
            ? '<div class="failure-error-callout">' +
                '<div class="failure-error-head">' +
                    '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;">' +
                        (activeOriginLabel ? '<span class="meta-pill ' + (selectedOrigin === 'step' ? 'status-failed' : 'status-errored') + '" style="padding:1px 7px;font-size:10.5px;">' + esc(activeOriginLabel) + '</span>' : '') +
                        (activeAnnLabel ? '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;">' + esc(activeAnnLabel) + '</span>' : '') +
                        (activeError.exceptionType ? '<span class="meta-pill status-failed" style="padding:1px 7px;font-size:10.5px;">' + esc(activeError.exceptionType) + '</span>' : '') +
                        (activeError.truncated ? '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;color:var(--ei-warning);">Error truncated to fit memory budget</span>' : '') +
                        '<span class="failure-error-headline">' + esc(displayErrHeadline) + '</span>' +
                    '</div>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Error message" data-text="' + esc(cleanErrMsg || activeError.message) + '">' + svgIcon('copy', 12) + '<span>Copy</span></button>' +
                '</div>' +
                (hasExtraErrorDetail
                    ? '<pre class="failure-error-pre">' + esc(cleanErrMsg) + '</pre>'
                    : '') +
              '</div>'
            : '<div style="color:var(--ei-muted);font-size:12px;margin-top:8px;">No error message was reported for this failure.</div>';

        const isLibraryFrame = (uriStr) => /\\/(?:site-packages|dist-packages|node_modules|\\.venv|venv)\\//i.test(String(uriStr || '').replace(/\\\\/g, '/'));
        const orderedStackLinks = (run.capabilities.sourceNavigation && activeError && activeError.stackLinks && activeError.stackLinks.length > 0)
            ? activeError.stackLinks
                .filter(l => l && isSafeSourceUri(l.uri))
                .slice()
                .sort((a, b) => Number(isLibraryFrame(a.uri)) - Number(isLibraryFrame(b.uri)))
                .slice(0, 6)
            : [];

        const stackHtml = (activeError && activeError.stackTrace)
            ? '<details open style="margin-top:12px;"><summary style="cursor:pointer;font-weight:600;font-size:12px;">Stack Trace</summary>' +
                '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-top:8px;">' +
                    '<div style="display:flex;flex-wrap:wrap;gap:6px;">' +
                        orderedStackLinks.map(l => {
                            const isLib = isLibraryFrame(l.uri);
                            const frameCls = isLib ? 'btn compact stack-frame-lib' : 'btn compact stack-frame-app';
                            const frameTitle = (isLib ? 'Open library frame: ' : 'Open workspace file: ') + l.displayPath + ':' + safeLine(l.line, 1);
                            return '<button type="button" class="' + frameCls + '" data-action="open-source" data-uri="' + escAttr(l.uri) + '" data-line="' + safeLine(l.line, 1) + '" title="' + escAttr(frameTitle) + '">' + svgIcon('file', 11) + '<span>' + esc(l.displayPath + ':' + safeLine(l.line, 1)) + '</span></button>';
                        }).join('') +
                    '</div>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Stack trace" data-text="' + esc(activeError.stackTrace) + '" title="Copy full stack trace to clipboard">' + svgIcon('copy', 12) + '<span>Copy Stack</span></button>' +
                '</div>' +
                '<pre class="code-block">' + esc(activeError.stackTrace) + '</pre>' +
              '</details>'
            : '';

        const gherkinLine = (failedStep && failedStep.location ? failedStep.location.line : selected.line) || 1;
        const errLocDuplicatesGherkin = Boolean(
            errLoc &&
            selected.featureUri &&
            errLoc.uri === selected.featureUri &&
            (errLoc.line || 1) === gherkinLine
        );
        const isPytestRun = String(run.framework || '').toLowerCase().includes('pytest');
        const isParseErr = Boolean(
            (activeError && activeError.exceptionType && /ParserError/i.test(activeError.exceptionType)) ||
            /ParserError|Failed to parse/i.test(cleanErrMsg)
        );
        const isHookOrProcessFailure = Boolean((activeError && activeError.isHookOrProcessError) || selected.status === 'errored');
        const noStepsHeading = isParseErr
            ? 'Feature Parse Error (Before Steps Executed)'
            : (selectedOrigin === 'setup'
                ? 'Setup / Fixture Error (Before Steps Executed)'
                : (selectedOrigin === 'teardown'
                    ? 'Teardown Error (After Scenario Execution)'
                    : (selectedOrigin === 'scenario_body'
                        ? 'Scenario Body Failure (Outside Step Definitions)'
                        : (!run.capabilities.stepStatus
                            ? 'Step Details Unsupported'
                            : (isHookOrProcessFailure ? 'Failed Outside Gherkin Steps' : 'No Step Events Recorded')))));
        const noStepsBody = isParseErr
            ? 'The test runner could not parse the Gherkin feature file, so none of its scenarios executed. Fixing the syntax error resolves all affected scenarios in this file.'
            : (selectedOrigin === 'setup'
                ? (isPytestRun
                    ? 'A pytest fixture or setup hook raised an error before any Gherkin step executed. Inspect the stack trace and conftest/test links above.'
                    : 'A setup hook or test fixture raised an error before any Gherkin step executed. Inspect the stack trace and source links above.')
                : (selectedOrigin === 'teardown'
                    ? (isPytestRun
                        ? 'A pytest fixture or teardown hook failed during cleanup after the scenario body completed.'
                        : 'A teardown hook or test fixture failed during cleanup after the scenario body completed.')
                    : (selectedOrigin === 'scenario_body'
                        ? 'The scenario test function raised an exception outside a Gherkin step definition.'
                        : (!run.capabilities.stepStatus
                            ? 'Step-level trail is not provided by this framework. Inspect the reported error message above for failure details.'
                            : (isHookOrProcessFailure
                                ? 'This failure was reported outside a Gherkin step (such as a lifecycle hook or runner process error).'
                                : 'The runner reported a scenario failure without emitting individual step events.')))));
        const stepSeqHtml = selected.detailsDeferred
            ? '<div class="timeline-empty-banner" role="status" aria-busy="true" data-loading-scenario-detail="' + escAttr(selected.id) + '" style="margin-top:14px;">' +
                '<span class="timeline-empty-icon running" aria-hidden="true">●</span>' +
                '<div style="flex:1;min-width:0;">' +
                    '<div style="font-weight:600;font-size:12.5px;">Loading scenario details...</div>' +
                    '<div style="font-size:11.5px;color:var(--ei-muted);margin-top:3px;line-height:1.48;">Fetching full step trail, stack trace, and captured output for this scenario.</div>' +
                '</div>' +
              '</div>'
            : (selected.steps.length > 0
            ? '<div style="margin-top:14px;"><div class="section-title" style="margin-bottom:8px;">Step Trail <span style="font-weight:400;text-transform:none;letter-spacing:0;">(click any step to inspect in Timeline)</span></div>' +
                '<div class="step-trail">' + selected.steps.map(st => {
                    const note = (st.status === 'skipped' || st.status === 'not_executed' || st.status === 'unknown' || st.status === 'cancelled')
                        ? statusLabel(st.status)
                        : fmtPerfMs(st.durationMs);
                    return '<button type="button" class="step-seq-row ' + safeCssToken(st.status) + '" data-action="open-timeline-scenario" data-scenario-id="' + escAttr(selected.id) + '" data-step-id="' + escAttr(st.id) + '">' +
                        '<span>' + renderStepMarkup(st) + '</span>' +
                        '<span style="font-family:var(--ei-mono);font-size:11px;color:var(--ei-muted);">' + esc(note) + '</span>' +
                    '</button>';
                }).join('') + '</div>' +
              '</div>'
            : '<div class="timeline-empty-banner" style="margin-top:14px;">' +
                '<span class="timeline-empty-icon errored" aria-hidden="true">!</span>' +
                '<div style="flex:1;min-width:0;">' +
                    '<div style="font-weight:600;font-size:12.5px;">' + esc(noStepsHeading) + '</div>' +
                    '<div style="font-size:11.5px;color:var(--ei-muted);margin-top:3px;line-height:1.48;">' + esc(noStepsBody) + '</div>' +
                    '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">' +
                        (errLoc && isSafeSourceUri(errLoc.uri) && run.capabilities.sourceNavigation
                            ? '<button class="btn compact primary" type="button" data-action="open-source" data-uri="' + escAttr(errLoc.uri) + '" data-line="' + safeLine(errLoc.line, 1) + '">' + svgIcon('alert', 12) + '<span>Open ' + esc(errLocLabel) + '</span></button>'
                            : '') +
                        ((run.capabilities.executionLogs || run.hasOutput || (run.output && run.output.trim().length > 0))
                            ? '<button class="btn compact" type="button" data-action="toggle-output">' + svgIcon('terminal', 12) + '<span>View Runner Output</span></button>'
                            : '') +
                    '</div>' +
                '</div>' +
              '</div>');

        const failedStepIndex = failedStep ? selected.steps.indexOf(failedStep) : -1;
        const failedStepLine = failedStep && failedStep.location && failedStep.location.line > 0
            ? failedStep.location.line
            : undefined;
        const failedStepMeta = failedStep
            ? (failedStepIndex >= 0
                ? (' · failed at step ' + (failedStepIndex + 1) + (failedStepLine ? ' (line ' + failedStepLine + ')' : ''))
                : (failedStepLine ? ' · failed at line ' + failedStepLine : ''))
            : (selected.failedStepSummary && selected.failedStepSummary.line
                ? (' · failed at line ' + selected.failedStepSummary.line)
                : '');

        const detailPane = '<section class="section-card" aria-label="Failure details">' +
            '<div class="failure-detail-header">' +
                '<div style="min-width:0;flex:1 1 260px;">' +
                    '<div style="font-size:15px;font-weight:600;letter-spacing:-0.015em;display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
                        '<span class="meta-pill status-' + safeCssToken(selected.status) + '" style="padding:1px 7px;font-size:10.5px;">' + statusSymbol(selected.status) + ' ' + esc(statusLabel(selected.status)) + '</span>' +
                        '<span title="' + escAttr(formatBoundedTooltip(formatScenarioTitle(selected))) + '">' + esc(formatBoundedCellText(formatScenarioTitle(selected), 160)) + '</span>' +
                        (regressionIds.has(selected.id) ? '<span class="meta-pill delta-bad">Regression</span>' : '') +
                    '</div>' +
                    '<div style="font-size:12px;color:var(--ei-muted);margin-top:4px;">' +
                        esc(selected.featureName) +
                        (typeof selected.durationMs === 'number' ? ' · ' + esc(fmtMs(selected.durationMs)) : '') +
                        esc(failedStepMeta) +
                    '</div>' +
                    (selected.tags && selected.tags.length > 0
                        ? '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;">' + selected.tags.map(t => {
                            const isActiveTag = (ui.failureSearch || '').trim().toLowerCase() === t.toLowerCase();
                            return '<button type="button" class="tag-pill tag-chip-btn' + (isActiveTag ? ' active' : '') + '" aria-pressed="' + (isActiveTag ? 'true' : 'false') + '" data-action="filter-failure-tag" data-tag="' + escAttr(t) + '" title="' + escAttr(isActiveTag ? ('Clear ' + t + ' filter') : ('Filter failures by ' + t)) + '">' + esc(t) + '</button>';
                        }).join('') + '</div>'
                        : '') +
                '</div>' +
                '<div class="failure-detail-actions">' +
                    '<button class="btn compact primary" type="button" data-action="rerun-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(selected.id) + '" title="' + esc(rerunHint) + '"' + (canRerun ? '' : ' disabled') + '>' + svgIcon('play', 11) + '<span>Rerun</span></button>' +
                    '<button class="btn compact" type="button" data-action="debug-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(selected.id) + '" title="' + esc(debugHint) + '"' + (canDebug ? '' : ' disabled') + '>' + svgIcon('bug', 12) + '<span>Debug</span></button>' +
                    (isSafeSourceUri(selected.featureUri) && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + escAttr(selected.featureUri) + '" data-line="' + safeLine(gherkinLine, 1) + '" title="' + escAttr(isDeletedFailSrc ? 'Source feature file was deleted after this run' : (isStaleFailSrc ? 'Source feature file was edited after this run; line may have moved' : 'Open scenario in Gherkin feature')) + '"' + (isDeletedFailSrc ? ' disabled' : '') + '>' + svgIcon('file', 12) + '<span>' + (isDeletedFailSrc ? 'Gherkin (Deleted)' : (isStaleFailSrc ? 'Gherkin (Stale)' : 'Gherkin')) + '</span></button>'
                        : '') +
                    (failedStep && failedStep.implementationLocation && isSafeSourceUri(failedStep.implementationLocation.uri) && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + escAttr(failedStep.implementationLocation.uri) + '" data-line="' + safeLine(failedStep.implementationLocation.line, 1) + '" title="Open step implementation code">' + svgIcon('code', 12) + '<span>Step Code</span></button>'
                        : '') +
                    (errLoc && isSafeSourceUri(errLoc.uri) && !errLocDuplicatesGherkin && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + escAttr(errLoc.uri) + '" data-line="' + safeLine(errLoc.line, 1) + '" title="Jump directly to ' + escAttr(errLocLabel) + '">' + svgIcon('alert', 12) + '<span>' + esc(errLocLabel) + '</span></button>'
                        : '') +
                '</div>' +
            '</div>' +
            sharedRootBannerHtml +
            renderSiblingStrip(run, selected, 'failures') +
            assertionHtml +
            errorCalloutHtml +
            stackHtml +
            stepSeqHtml +
            (selected.output
                ? '<details style="margin-top:12px;"><summary style="cursor:pointer;font-weight:600;font-size:12px;">Relevant Execution Output</summary><pre class="code-block">' + esc(selected.output) + '</pre></details>'
                : '') +
        '</section>';

        return clusterBarHtml + '<div class="failures-layout">' + listPane + detailPane + '</div>';
    }`;
}
