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
        const isLoadingRunOutput = Boolean(run && ui.outputScope === 'run' && run.outputDeferred);
        const isLoadingScenarioOutput = Boolean(run && ui.outputScope === 'scenario' && selectedScenario && selectedScenario.detailsDeferred);
        const rawText = !run
            ? 'No execution output available yet.'
            : (ui.outputScope === 'scenario'
                ? (isLoadingScenarioOutput
                    ? 'Loading scenario output...'
                    : (hasScenarioOutput ? selectedScenario.output : scenarioScopeEmptyMsg))
                : (isLoadingRunOutput
                    ? 'Loading execution output...'
                    : (run.output && run.output.trim().length > 0 ? run.output : runOutputEmptyMsg)));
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
                    '<button class="chip' + (ui.outputScope === 'run' ? ' active' : '') + '" type="button" aria-pressed="' + (ui.outputScope === 'run' ? 'true' : 'false') + '" data-action="output-scope" data-scope="run">Complete Run</button>' +
                    '<button class="chip' + (ui.outputScope === 'scenario' ? ' active' : '') + '" type="button" aria-pressed="' + (ui.outputScope === 'scenario' ? 'true' : 'false') + '" data-action="output-scope" data-scope="scenario"' + (selectedScenario ? '' : ' disabled') + ' title="' + esc(scenarioTitleHint) + '">Selected Scenario</button>' +
                    truncationNotice +
                    budgetEvictionNotice +
                '</div>' +
                '<div class="output-drawer-actions">' +
                    matchInfo +
                    '<input class="search-input output-filter-input" type="search" placeholder="Filter output..." value="' + esc(ui.outputSearch) + '" data-action="output-search" aria-label="Filter execution output"/>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Execution output" data-copy-source="execution-output">Copy</button>' +
                    '<button class="btn compact" type="button" data-action="open-native-output" title="Open native VS Code Test Results output panel">VS Code Output</button>' +
                    '<button class="btn compact" type="button" data-action="toggle-output">Close</button>' +
                '</div>' +
            '</div>' +
            '<pre class="output-pre">' + esc(displayText) + '</pre>' +
            lateDiagsHtml +
        '</section>';
    }

    function requestLazyDetails(run) {
        if (!run || !run.id) { return; }
        let targetSc = null;
        if (snapshot.selection.tab === 'timeline') {
            targetSc = getSelectedScenario(run, false);
        } else if (snapshot.selection.tab === 'failures') {
            targetSc = getSelectedScenario(run, true);
        } else if (snapshot.selection.showOutput && ui.outputScope === 'scenario') {
            targetSc = getSelectedScenario(run, false);
        }
        if (targetSc && targetSc.detailsDeferred) {
            const detailKey = run.id + '::' + activeRevision + '::' + targetSc.id;
            if (!requestedScenarioDetails.has(detailKey)) {
                if (requestedScenarioDetails.size >= 1000) {
                    requestedScenarioDetails.clear();
                }
                requestedScenarioDetails.add(detailKey);
                postToHost({
                    type: 'requestScenarioDetail',
                    runId: run.id,
                    revision: activeRevision,
                    scenarioId: targetSc.id
                });
            }
        }
        if (snapshot.selection.showOutput && ui.outputScope === 'run' && run.outputDeferred) {
            const outKey = run.id + '::' + activeRevision;
            if (!requestedRunOutputs.has(outKey)) {
                if (requestedRunOutputs.size >= 100) {
                    requestedRunOutputs.clear();
                }
                requestedRunOutputs.add(outKey);
                postToHost({
                    type: 'requestRunOutput',
                    runId: run.id,
                    revision: activeRevision
                });
            }
        }
    }

    function requestLazyStepResolution(run) {
        if (!run || !run.capabilities || !run.capabilities.sourceNavigation) { return; }
        let sc = null;
        let step = null;
        if (snapshot.selection.tab === 'timeline') {
            sc = getSelectedScenario(run, false);
            if (sc && !sc.detailsDeferred) {
                step = sc.steps.find(s => s.id === ui.selectedStepId) || sc.steps[0];
            }
        } else if (snapshot.selection.tab === 'failures') {
            sc = getSelectedScenario(run, true);
            if (sc && !sc.detailsDeferred) {
                step = sc.steps.find(s => isFail(s.status)) || null;
            }
        }
        if (sc && step && !step.implementationLocation && step.text && !step.isHook) {
            const key = run.id + '::' + sc.id + '::' + step.id;
            if (requestedStepImpls.has(key)) { return; }
            if (requestedStepImpls.size >= 1000) {
                requestedStepImpls.clear();
            }
            requestedStepImpls.add(key);
            postToHost({
                type: 'resolveStepImpl',
                runId: run.id,
                scenarioId: sc.id,
                stepId: step.id
            });
        }
    }

    function ensureAppSlots(app) {
        let toolbarSlot = document.getElementById('ei-toolbar-slot');
        let mainSlot = document.getElementById('ei-main-slot');
        let mainContent = document.getElementById('ei-main-content');
        let outputSlot = document.getElementById('ei-output-slot');
        if (!toolbarSlot || !mainSlot || !mainContent || !outputSlot) {
            app.innerHTML =
                '<div id="ei-toolbar-slot" class="ei-slot-contents"></div>' +
                '<main id="ei-main-slot" class="main-content" tabindex="-1"><div id="ei-main-content" class="content-wrap" role="tabpanel" aria-labelledby="tab-overview"></div></main>' +
                '<div id="ei-output-slot" class="ei-slot-contents"></div>';
            toolbarSlot = document.getElementById('ei-toolbar-slot');
            mainSlot = document.getElementById('ei-main-slot');
            mainContent = document.getElementById('ei-main-content');
            outputSlot = document.getElementById('ei-output-slot');
            lastToolbarHtml = null;
            lastMainHtml = null;
            lastOutputHtml = null;
        }
        return { toolbarSlot, mainSlot, mainContent, outputSlot };
    }

    function captureFocusState(slots) {
        const activeEl = document.activeElement;
        if (!activeEl || !activeEl.getAttribute) { return null; }
        let slotName = null;
        if (slots.toolbarSlot && slots.toolbarSlot.contains(activeEl)) { slotName = 'toolbar'; }
        else if (slots.mainSlot && slots.mainSlot.contains(activeEl)) { slotName = 'main'; }
        else if (slots.outputSlot && slots.outputSlot.contains(activeEl)) { slotName = 'output'; }
        if (!slotName) { return null; }
        return {
            slotName,
            action: activeEl.getAttribute('data-action'),
            id: activeEl.id || null,
            rowKey: activeEl.getAttribute('data-row-key') || null,
            selStart: typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null,
            selEnd: typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null
        };
    }

    function findElementByRowKey(container, rowKey) {
        if (!container || !rowKey || typeof container.querySelectorAll !== 'function') { return null; }
        const candidates = container.querySelectorAll('[data-row-key]');
        for (let i = 0; i < candidates.length; i++) {
            if (candidates[i].getAttribute && candidates[i].getAttribute('data-row-key') === rowKey) {
                return candidates[i];
            }
        }
        return null;
    }

    function findElementByStepKey(container, stepKey) {
        if (!container || !stepKey || typeof container.querySelectorAll !== 'function') { return null; }
        const candidates = container.querySelectorAll('[data-step-key]');
        for (let i = 0; i < candidates.length; i++) {
            if (candidates[i].getAttribute && candidates[i].getAttribute('data-step-key') === stepKey) {
                return candidates[i];
            }
        }
        return null;
    }

    function applyViewportTierClass(app) {
        if (!app || !app.classList) { return; }
        app.classList.remove('layout-compact');
        app.classList.remove('layout-medium');
        app.classList.remove('layout-wide');
        app.classList.add('layout-' + (ui.viewportTier || 'wide'));
    }

    function restoreFocusState(app, focusState, changedSlots) {
        if (!focusState || !changedSlots[focusState.slotName]) { return; }
        let restored = null;
        if (focusState.action && (focusState.action === 'map-search' || focusState.action === 'timeline-search' || focusState.action === 'outline-search' || focusState.action === 'failure-search' || focusState.action === 'output-search')) {
            restored = app.querySelector('[data-action="' + focusState.action + '"]');
        } else if (focusState.rowKey) {
            restored = findElementByRowKey(app, focusState.rowKey);
        } else if (focusState.id) {
            restored = document.getElementById(focusState.id);
        }
        if (restored && typeof restored.focus === 'function') {
            restored.focus({ preventScroll: true });
            if (focusState.selStart !== null && typeof restored.setSelectionRange === 'function') {
                const endPos = focusState.selEnd !== null ? focusState.selEnd : focusState.selStart;
                restored.setSelectionRange(focusState.selStart, endPos);
            }
        }
    }

    function render(options) {
        const app = document.getElementById('app');
        if (!app) { return; }

        applyViewportTierClass(app);
        const onlySlot = options && options.onlySlot ? options.onlySlot : null;
        const slots = ensureAppSlots(app);
        const focusState = captureFocusState(slots);

        const prevMainScroll = slots.mainSlot ? slots.mainSlot.scrollTop : 0;
        const prevFailList = slots.mainContent ? slots.mainContent.querySelector('.failure-list') : null;
        const prevFailScroll = prevFailList ? prevFailList.scrollTop : 0;
        const prevOutlineWrap = slots.mainContent ? slots.mainContent.querySelector('.outline-table-wrap') : null;
        const prevOutlineScroll = prevOutlineWrap ? prevOutlineWrap.scrollTop : 0;
        const prevOutput = slots.outputSlot ? slots.outputSlot.querySelector('.output-pre') : null;
        const prevOutputScroll = prevOutput ? prevOutput.scrollTop : 0;

        const run = snapshot.selectedRun || null;
        const curTab = snapshot.selection.tab || 'overview';
        if (slots.mainContent && typeof slots.mainContent.setAttribute === 'function') {
            slots.mainContent.setAttribute('aria-labelledby', 'tab-' + curTab);
        }
        const curRunId = run ? run.id : null;
        const sameContext = lastRenderedTab === curTab && lastRenderedRunId === curRunId;
        if (!sameContext) {
            hideMapPopover();
        }
        lastRenderedTab = curTab;
        lastRenderedRunId = curRunId;

        const changedSlots = { toolbar: false, main: false, output: false };

        if (!onlySlot || onlySlot === 'toolbar') {
            const nextToolbarHtml = renderUnifiedToolbar(run);
            if (nextToolbarHtml !== lastToolbarHtml && slots.toolbarSlot) {
                slots.toolbarSlot.innerHTML = nextToolbarHtml;
                lastToolbarHtml = nextToolbarHtml;
                changedSlots.toolbar = true;
            }
        }

        if (!onlySlot || onlySlot === 'main') {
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
            if (bodyHtml !== lastMainHtml && slots.mainContent) {
                slots.mainContent.innerHTML = bodyHtml;
                lastMainHtml = bodyHtml;
                changedSlots.main = true;
            }
        }

        if (!onlySlot || onlySlot === 'output') {
            const nextOutputHtml = renderOutputDrawer(run);
            if (nextOutputHtml !== lastOutputHtml && slots.outputSlot) {
                slots.outputSlot.innerHTML = nextOutputHtml;
                lastOutputHtml = nextOutputHtml;
                changedSlots.output = true;
            }
        }

        if (sameContext) {
            if (changedSlots.main && slots.mainSlot && prevMainScroll > 0) {
                slots.mainSlot.scrollTop = prevMainScroll;
            }
            if (changedSlots.main && slots.mainContent) {
                const nextFailList = slots.mainContent.querySelector('.failure-list');
                if (nextFailList && prevFailScroll > 0) {
                    nextFailList.scrollTop = prevFailScroll;
                }
                const nextOutlineWrap = slots.mainContent.querySelector('.outline-table-wrap');
                if (nextOutlineWrap && prevOutlineScroll > 0) {
                    nextOutlineWrap.scrollTop = prevOutlineScroll;
                }
            }
            if (changedSlots.output && slots.outputSlot && prevOutputScroll > 0) {
                const nextOutput = slots.outputSlot.querySelector('.output-pre');
                if (nextOutput) {
                    nextOutput.scrollTop = prevOutputScroll;
                }
            }
        } else if (changedSlots.main && slots.mainSlot) {
            slots.mainSlot.scrollTop = 0;
        }

        restoreFocusState(app, focusState, changedSlots);

        syncLiveClock(run);
        requestLazyDetails(run);
        requestLazyStepResolution(run);
        persistUiState();
    }

    function applyOutputPatch(msg) {
        const run = snapshot && snapshot.selectedRun;
        if (!run || run.id !== msg.runId) { return; }

        const prevRunHadOutput = Boolean(run.output && run.output.trim().length > 0);
        if (typeof msg.outputDelta === 'string' && msg.outputDelta.length > 0) {
            if (run.outputDeferred) {
                run.hasOutput = true;
            } else {
                run.output = (run.output || '') + msg.outputDelta;
            }
        }

        let matchedScenario = null;
        let prevScenarioHadOutput = false;
        if (msg.scenarioId && typeof msg.scenarioOutputDelta === 'string' && msg.scenarioOutputDelta.length > 0 && Array.isArray(run.scenarios)) {
            matchedScenario = run.scenarios.find(s => s.id === msg.scenarioId) || null;
            if (matchedScenario) {
                if (matchedScenario.detailsDeferred) {
                    matchedScenario.hasOutput = true;
                } else {
                    prevScenarioHadOutput = Boolean(matchedScenario.output && matchedScenario.output.trim().length > 0);
                    matchedScenario.output = (matchedScenario.output || '') + msg.scenarioOutputDelta;
                }
            }
        }

        if (!snapshot.selection || !snapshot.selection.showOutput) {
            return;
        }
        if ((ui.outputScope === 'run' && run.outputDeferred) || (ui.outputScope === 'scenario' && matchedScenario && matchedScenario.detailsDeferred)) {
            requestLazyDetails(run);
            return;
        }

        const outputSlot = document.getElementById('ei-output-slot');
        const pre = outputSlot ? outputSlot.querySelector('.output-pre') : null;
        const hasSearch = Boolean(ui.outputSearch && ui.outputSearch.trim().length > 0);
        const selectedScenario = ui.outputScope === 'scenario' ? getSelectedScenario(run, snapshot.selection.tab === 'failures') : null;
        if (ui.outputScope === 'scenario' && (!selectedScenario || !matchedScenario || selectedScenario.id !== matchedScenario.id)) {
            return;
        }
        const canDirectAppend =
            Boolean(pre) &&
            !hasSearch &&
            ((ui.outputScope === 'run' && prevRunHadOutput && typeof msg.outputDelta === 'string' && msg.outputDelta.length > 0) ||
                (ui.outputScope === 'scenario' &&
                    selectedScenario &&
                    matchedScenario &&
                    selectedScenario.id === matchedScenario.id &&
                    prevScenarioHadOutput &&
                    typeof msg.scenarioOutputDelta === 'string' &&
                    msg.scenarioOutputDelta.length > 0));

        if (canDirectAppend && pre) {
            const deltaText = ui.outputScope === 'scenario' ? msg.scenarioOutputDelta : msg.outputDelta;
            const wasAtBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight <= 24;
            pre.textContent = (pre.textContent || '') + deltaText;
            if (wasAtBottom) {
                pre.scrollTop = pre.scrollHeight;
            }
            lastOutputHtml = null;
            return;
        }

        render({ onlySlot: 'output' });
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
                    '<span class="meta-pill status-' + safeCssToken(sc.status) + '" style="padding:1px 7px;font-size:10.5px;">' + statusSymbol(sc.status) + ' ' + esc(statusLabel(sc.status)) + '</span>' +
                    (isSlowest ? '<span class="slow-tag" style="margin-left:0;">Slowest</span>' : '') +
                '</span>' +
                '<span style="font-family:var(--ei-mono);font-size:11px;color:var(--ei-muted);">' + esc(fmtMs(sc.durationMs)) + '</span>' +
            '</div>' +
            '<div style="font-weight:600;line-height:1.3;">' + esc(formatScenarioTitle(sc)) + '</div>' +
            '<div style="font-size:11px;color:var(--ei-muted);margin-top:2px;">' + esc(sc.featureName) + '</div>' +
            tagsHtml;
        if (activePopoverTrigger && activePopoverTrigger !== cell) {
            resetPopoverTriggerState(activePopoverTrigger);
        }
        activePopoverTrigger = cell;
        const rect = cell.getBoundingClientRect();
        const top = Math.max(8, rect.top > 120 ? rect.top - pop.offsetHeight - 8 : rect.bottom + 8);
        const popWidth = Math.min(315, Math.max(180, window.innerWidth - 16));
        const left = Math.max(8, Math.min(window.innerWidth - popWidth - 8, rect.left - 20));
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
        const popWidth = Math.min(315, Math.max(180, Math.min(pop.offsetWidth || 315, window.innerWidth - 16)));
        const left = Math.max(8, Math.min(window.innerWidth - popWidth - 8, rect.left));
        pop.style.top = top + 'px';
        pop.style.left = left + 'px';
        pop.setAttribute('aria-hidden', 'false');
        pop.classList.add('visible');
    }

    let activePopoverTrigger = null;
    let popoverSuppressNextToggleClick = false;

    function resetPopoverTriggerState(trigger) {
        if (!trigger) { return; }
        if (typeof trigger.getAttribute === 'function' && trigger.getAttribute('aria-expanded') !== null && typeof trigger.setAttribute === 'function') {
            trigger.setAttribute('aria-expanded', 'false');
        }
        if (typeof trigger.removeAttribute === 'function') {
            trigger.removeAttribute('aria-describedby');
        }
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
            const canComputeOverhead = Boolean(
                !perf.hasParallelOverlap &&
                !perf.timingIncomplete &&
                run.capabilities &&
                run.capabilities.stepDurations &&
                perf.totalSteps > 0 &&
                perf.measuredSteps === perf.totalSteps
            );
            const overheadMs = (canComputeOverhead && typeof run.durationMs === 'number' && stepMs !== null && run.durationMs > stepMs + 20)
                ? (run.durationMs - stepMs)
                : null;
            html = '<div class="popover-title"><span style="color:var(--ei-running);">' + svgIcon('clock', 12) + '</span><span>Wall-Clock Time & Overhead</span></div>' +
                '<div class="popover-body">Total real elapsed time from run start to finish (<strong>' + esc(fmtMs(run.durationMs)) + '</strong>).</div>' +
                '<ul class="popover-list">' +
                    (perf.throughputScenariosPerSec ? '<li><strong>' + esc(perf.throughputScenariosPerSec) + ' sc/s:</strong> average throughput in scenarios completed per second.</li>' : '') +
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
        if (activePopoverTrigger && activePopoverTrigger !== tile) {
            resetPopoverTriggerState(activePopoverTrigger);
        }
        activePopoverTrigger = tile;
        if (tile && typeof tile.getAttribute === 'function' && tile.getAttribute('aria-expanded') !== null && typeof tile.setAttribute === 'function') {
            tile.setAttribute('aria-expanded', 'true');
            tile.setAttribute('aria-describedby', 'map-popover');
        }
        positionPopover(pop, tile);
    }

    function hideMapPopover(returnFocus) {
        const pop = document.getElementById('map-popover');
        const prevTrigger = activePopoverTrigger;
        resetPopoverTriggerState(prevTrigger);
        activePopoverTrigger = null;
        popoverSuppressNextToggleClick = false;
        if (pop) {
            pop.classList.remove('visible');
            pop.setAttribute('aria-hidden', 'true');
        }
        if (returnFocus && prevTrigger && typeof prevTrigger.focus === 'function') {
            prevTrigger.focus();
        }
    }

    document.addEventListener('mousedown', (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('[data-action="toggle-insight"]') : null;
        if (!btn) {
            popoverSuppressNextToggleClick = false;
            return;
        }
        const pop = document.getElementById('map-popover');
        const alreadyOpen = Boolean(pop && pop.classList && pop.classList.contains('visible') && activePopoverTrigger === btn);
        popoverSuppressNextToggleClick = !alreadyOpen;
    });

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
            case 'toggle-insight': {
                if (popoverSuppressNextToggleClick) {
                    popoverSuppressNextToggleClick = false;
                    showInsightPopover(target);
                    break;
                }
                const pop = document.getElementById('map-popover');
                const isSameOpen = Boolean(pop && pop.classList && pop.classList.contains('visible') && activePopoverTrigger === target);
                if (isSameOpen) {
                    hideMapPopover(true);
                } else {
                    showInsightPopover(target);
                }
                break;
            }
            case 'toggle-run-picker': {
                ui.runPickerOpen = !ui.runPickerOpen;
                render({ onlySlot: 'toolbar' });
                if (ui.runPickerOpen) {
                    const selectedOpt = document.querySelector('#run-picker-listbox [role="option"][aria-selected="true"]')
                        || document.querySelector('#run-picker-listbox [role="option"]');
                    if (selectedOpt && typeof selectedOpt.focus === 'function') {
                        selectedOpt.focus();
                    }
                    announcePolite('Execution history menu opened');
                } else {
                    const triggerBtn = document.getElementById('run-picker-trigger');
                    if (triggerBtn && typeof triggerBtn.focus === 'function') {
                        triggerBtn.focus();
                    }
                }
                break;
            }
            case 'choose-run': {
                const runId = target.getAttribute('data-run-id');
                ui.runPickerOpen = false;
                if (runId) {
                    ui.tagsExpanded = false;
                    ui.siblingsExpanded = false;
                    ui.erroredOnly = false;
                    ui.mapPage = 1;
                    ui.featurePage = 1;
                    ui.failedSummaryPage = 1;
                    postToHost({ type: 'selectRun', runId });
                    announcePolite('Selected execution run');
                }
                render();
                const triggerBtn = document.getElementById('run-picker-trigger');
                if (triggerBtn && typeof triggerBtn.focus === 'function') {
                    triggerBtn.focus();
                }
                break;
            }
            case 'reset-timeline-filters': {
                ui.timelineSearch = '';
                ui.timelineStatusFilter = 'all';
                ui.timelineSort = 'order';
                render({ onlySlot: 'main' });
                break;
            }
            case 'select-tab': {
                const tab = target.getAttribute('data-tab');
                if (tab) {
                    snapshot.selection.tab = tab;
                    postToHost({ type: 'selectTab', tab });
                    render();
                    announcePolite('Switched to ' + tab + ' tab');
                }
                break;
            }
            case 'open-regressions': {
                ui.regressionsOnly = true;
                ui.erroredOnly = false;
                ui.failureClusterId = 'all';
                snapshot.selection.tab = 'failures';
                postToHost({ type: 'selectTab', tab: 'failures' });
                render();
                break;
            }
            case 'toggle-regressions-only': {
                ui.regressionsOnly = !ui.regressionsOnly;
                ui.erroredOnly = false;
                ui.failureClusterId = 'all';
                ui.failurePage = 1;
                render({ onlySlot: 'main' });
                break;
            }
            case 'open-process-errors': {
                const alreadyOnFailures = snapshot.selection.tab === 'failures';
                ui.erroredOnly = alreadyOnFailures ? !ui.erroredOnly : true;
                ui.regressionsOnly = false;
                ui.failureClusterId = 'all';
                ui.failurePage = 1;
                if (!alreadyOnFailures) {
                    snapshot.selection.tab = 'failures';
                    postToHost({ type: 'selectTab', tab: 'failures' });
                }
                render();
                break;
            }
            case 'toggle-errored-only': {
                ui.erroredOnly = !ui.erroredOnly;
                ui.regressionsOnly = false;
                ui.failureClusterId = 'all';
                ui.failurePage = 1;
                render();
                break;
            }
            case 'failure-cluster': {
                ui.failureClusterId = target.getAttribute('data-cluster-id') || 'all';
                ui.regressionsOnly = false;
                ui.erroredOnly = false;
                ui.failurePage = 1;
                render();
                break;
            }
            case 'open-failure-cluster': {
                const cid = target.getAttribute('data-cluster-id') || 'all';
                const scId = target.getAttribute('data-scenario-id') || undefined;
                ui.failureClusterId = cid;
                ui.regressionsOnly = false;
                ui.erroredOnly = false;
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
                    persistUiState();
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
                if (ui.mapTagFilter === tag) {
                    ui.mapTagFilter = '';
                } else if (!ui.mapTagFilter && ui.mapSearch.trim().toLowerCase() === tag.toLowerCase()) {
                    ui.mapSearch = '';
                } else {
                    ui.mapTagFilter = tag;
                }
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
                ui.failurePage = 1;
                render({ onlySlot: 'main' });
                break;
            }
            case 'filter-failure-tag': {
                const tag = target.getAttribute('data-tag') || '';
                ui.failureSearch = ((ui.failureSearch || '').trim().toLowerCase() === tag.toLowerCase()) ? '' : tag;
                ui.failurePage = 1;
                render({ onlySlot: 'main' });
                break;
            }
            case 'clear-timeline-search': {
                ui.timelineSearch = '';
                render();
                break;
            }
            case 'filter-timeline-tag': {
                const tag = target.getAttribute('data-tag') || '';
                ui.timelineSearch = (ui.timelineSearch.trim().toLowerCase() === tag.toLowerCase()) ? '' : tag;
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
                announcePolite(next ? 'Execution output drawer opened' : 'Execution output drawer closed');
                if (!next) {
                    const outToggleBtn = document.querySelector('#ei-toolbar-slot [data-action="toggle-output"]');
                    if (outToggleBtn && typeof outToggleBtn.focus === 'function') {
                        outToggleBtn.focus();
                    }
                }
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
            case 'open-manage-trust':
                postToHost({ type: 'openManageTrust' });
                break;
            case 'open-diagnostics':
                postToHost({ type: 'openDiagnostics' });
                break;
            case 'open-execution-settings':
                postToHost({ type: 'openExecutionSettings' });
                break;
            case 'select-run-button': {
                const targetRunId = target.getAttribute('data-run-id');
                if (targetRunId) {
                    postToHost({ type: 'selectRun', runId: targetRunId });
                }
                break;
            }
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
                    render({ onlySlot: 'main' });
                }
                break;
            }
            case 'outline-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.outlinePage = p;
                    render({ onlySlot: 'main' });
                }
                break;
            }
            case 'outline-jump-selected': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.outlinePage = p;
                    render({ onlySlot: 'main' });
                }
                break;
            }
            case 'clear-outline-search': {
                ui.outlineSearch = '';
                ui.outlinePage = 1;
                render({ onlySlot: 'main' });
                break;
            }
            case 'reset-outline-filters': {
                ui.outlineSearch = '';
                ui.outlineStatusFilter = 'all';
                ui.outlineParamFilter = null;
                ui.outlinePage = 1;
                ui.outlineLastAutoSelectionId = null;
                render({ onlySlot: 'main' });
                break;
            }
            case 'clear-outline-param-filter': {
                ui.outlineParamFilter = null;
                ui.outlinePage = 1;
                render({ onlySlot: 'main' });
                break;
            }
            case 'outline-param-filter-value': {
                const paramName = target.getAttribute('data-param-name') || '';
                const idxAttr = target.getAttribute('data-param-idx');
                const bucketIdx = idxAttr !== null && idxAttr !== '' ? Number(idxAttr) : -1;
                const rawVal = (Number.isInteger(bucketIdx) && bucketIdx >= 0 && bucketIdx < outlineParamBucketValues.length)
                    ? outlineParamBucketValues[bucketIdx]
                    : (target.getAttribute('data-param-value') || '');
                const nextNorm = rawVal.trim().toLowerCase();
                if (paramName) {
                    ui.outlineInsightParam = paramName;
                }
                const sameActiveParam = Boolean(
                    ui.outlineParamFilter &&
                    ui.outlineParamFilter.param === paramName &&
                    ui.outlineParamFilter.value === rawVal
                );
                if (sameActiveParam) {
                    ui.outlineParamFilter = null;
                } else if (!ui.outlineParamFilter && ui.outlineSearch.trim().toLowerCase() === nextNorm) {
                    ui.outlineSearch = '';
                } else if (paramName) {
                    ui.outlineParamFilter = { param: paramName, value: rawVal };
                } else {
                    const curNorm = (ui.outlineSearch || '').trim().toLowerCase();
                    ui.outlineSearch = (curNorm && curNorm === nextNorm) ? '' : rawVal;
                }
                ui.outlinePage = 1;
                render({ onlySlot: 'main' });
                break;
            }
            case 'toggle-outline-insights-expand': {
                ui.outlineInsightExpanded = !ui.outlineInsightExpanded;
                render({ onlySlot: 'main' });
                break;
            }
            case 'failure-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.failurePage = p;
                    render({ onlySlot: 'main' });
                }
                break;
            }
            case 'reset-failure-filters': {
                ui.failureSearch = '';
                ui.failureClusterId = 'all';
                ui.regressionsOnly = false;
                ui.erroredOnly = false;
                ui.failurePage = 1;
                ui.failureLastAutoSelectionId = null;
                render({ onlySlot: 'main' });
                break;
            }
            case 'filter-feature-paginated': {
                const feat = target.getAttribute('data-feature') || '';
                ui.mapSearch = feat;
                ui.mapViewMode = 'grid';
                ui.mapPage = 1;
                render({ onlySlot: 'main' });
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
                    const activeSc = run ? getSelectedScenario(run, false) : null;
                    const scId = snapshot.selection.scenarioId || (activeSc ? activeSc.id : undefined);
                    if (scId) {
                        snapshot.selection.scenarioId = scId;
                        postToHost({ type: 'selectScenario', scenarioId: scId, tab: 'timeline', stepId });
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
                if (uri && isSafeSourceUri(uri)) {
                    postToHost({ type: 'openSource', uri, line: Number.isFinite(line) && line >= 1 ? Math.floor(line) : undefined });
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
                let text = target.getAttribute('data-text') || '';
                if (target.getAttribute('data-copy-source') === 'execution-output' && run) {
                    const selectedScenario = ui.outputScope === 'scenario'
                        ? getSelectedScenario(run, snapshot.selection.tab === 'failures')
                        : null;
                    text = (ui.outputScope === 'scenario' && selectedScenario)
                        ? (selectedScenario.output || '')
                        : (run.output || '');
                }
                const label = target.getAttribute('data-label') || 'Text';
                flashCopiedButton(target);
                postToHost({ type: 'copyText', text, label });
                announcePolite(label + ' copied');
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
            ui.erroredOnly = false;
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
        } else if (action === 'outline-status-filter') {
            ui.outlineStatusFilter = target.value || 'all';
            ui.outlinePage = 1;
            render({ onlySlot: 'main' });
        } else if (action === 'outline-param-select') {
            ui.outlineInsightParam = target.value || '';
            ui.outlineInsightExpanded = false;
            render({ onlySlot: 'main' });
        } else if (action === 'outline-page-size') {
            const sz = parseInt(target.value || '50', 10);
            if (Number.isFinite(sz) && sz >= 10 && sz <= 200) {
                ui.outlinePageSize = sz;
                ui.outlinePage = 1;
                render({ onlySlot: 'main' });
            }
        } else if (action === 'failure-page-size') {
            const sz = parseInt(target.value || '50', 10);
            if (Number.isFinite(sz) && sz >= 10 && sz <= 200) {
                ui.failurePageSize = sz;
                ui.failurePage = 1;
                render({ onlySlot: 'main' });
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
            render({ onlySlot: 'main' });
        } else if (action === 'timeline-search') {
            ui.timelineSearch = target.value || '';
            render({ onlySlot: 'main' });
        } else if (action === 'outline-search') {
            ui.outlineSearch = target.value || '';
            ui.outlinePage = 1;
            render({ onlySlot: 'main' });
        } else if (action === 'failure-search') {
            ui.failureSearch = target.value || '';
            ui.failurePage = 1;
            render({ onlySlot: 'main' });
        } else if (action === 'output-search') {
            ui.outputSearch = target.value || '';
            render({ onlySlot: 'output' });
        }
    });

    // Keyboard shortcuts & accessible focus management (no focus traps)
    document.addEventListener('keydown', (e) => {
        const target = e.target;
        const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
        const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';

        // 1. Run-picker listbox keyboard navigation (ArrowUp/Down/Home/End/Escape/Tab)
        if (ui.runPickerOpen) {
            const listbox = document.getElementById('run-picker-listbox');
            const options = listbox && typeof listbox.querySelectorAll === 'function'
                ? Array.from(listbox.querySelectorAll('[role="option"]'))
                : [];
            if (e.key === 'Escape') {
                e.preventDefault();
                ui.runPickerOpen = false;
                render({ onlySlot: 'toolbar' });
                const triggerBtn = document.getElementById('run-picker-trigger');
                if (triggerBtn && typeof triggerBtn.focus === 'function') {
                    triggerBtn.focus();
                }
                announcePolite('Execution history menu closed');
                return;
            }
            if (e.key === 'Tab') {
                // Close menu smoothly on Tab instead of creating a focus trap
                ui.runPickerOpen = false;
                render({ onlySlot: 'toolbar' });
                return;
            }
            if (options.length > 0 && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
                e.preventDefault();
                const curOptIdx = Math.max(0, options.indexOf(target));
                let nextOptIdx = curOptIdx;
                if (e.key === 'ArrowDown') {
                    nextOptIdx = (curOptIdx + 1) % options.length;
                } else if (e.key === 'ArrowUp') {
                    nextOptIdx = (curOptIdx - 1 + options.length) % options.length;
                } else if (e.key === 'Home') {
                    nextOptIdx = 0;
                } else if (e.key === 'End') {
                    nextOptIdx = options.length - 1;
                }
                options.forEach((opt, i) => opt.setAttribute('tabindex', i === nextOptIdx ? '0' : '-1'));
                if (options[nextOptIdx] && typeof options[nextOptIdx].focus === 'function') {
                    options[nextOptIdx].focus();
                }
                return;
            }
        }

        // 2. Escape dismisses visible hover/focus tooltip (WCAG 1.4.13) and returns focus to its trigger, or closes output drawer returning focus
        if (e.key === 'Escape') {
            const pop = document.getElementById('map-popover');
            if (pop && pop.classList && pop.classList.contains('visible')) {
                e.preventDefault();
                hideMapPopover(true);
                return;
            }
            const inOutputDrawer = target && typeof target.closest === 'function' ? target.closest('.output-drawer') : null;
            if (inOutputDrawer && snapshot.selection && snapshot.selection.showOutput) {
                e.preventDefault();
                snapshot.selection.showOutput = false;
                postToHost({ type: 'toggleOutput', showOutput: false });
                render();
                const outToggleBtn = document.querySelector('#ei-toolbar-slot [data-action="toggle-output"]');
                if (outToggleBtn && typeof outToggleBtn.focus === 'function') {
                    outToggleBtn.focus();
                }
                announcePolite('Execution output drawer closed');
                return;
            }
        }

        if (!isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
            // Accessible keyboard navigation inside Scenario Outline Results grid
            const outlineRowEl = target && typeof target.closest === 'function' ? target.closest('[data-outline-nav-row="1"]') : null;
            if (outlineRowEl && snapshot.selection.tab === 'timeline' && snapshot.selectedRun) {
                const actionButtonEl = target && typeof target.closest === 'function' ? target.closest('.outline-row-actions button') : null;
                if (actionButtonEl) {
                    const rowButtons = Array.from(outlineRowEl.querySelectorAll('.outline-row-actions button:not(:disabled)'));
                    const btnIdx = rowButtons.indexOf(actionButtonEl);
                    if (e.key === 'Escape') {
                        e.preventDefault();
                        if (typeof outlineRowEl.focus === 'function') {
                            outlineRowEl.focus();
                        }
                        return;
                    }
                    if ((e.key === 'ArrowRight' || e.key === 'ArrowLeft') && rowButtons.length > 0 && btnIdx >= 0) {
                        e.preventDefault();
                        if (e.key === 'ArrowLeft' && btnIdx === 0) {
                            if (typeof outlineRowEl.focus === 'function') {
                                outlineRowEl.focus();
                            }
                        } else {
                            const nextBtnIdx = e.key === 'ArrowRight'
                                ? Math.min(rowButtons.length - 1, btnIdx + 1)
                                : Math.max(0, btnIdx - 1);
                            if (rowButtons[nextBtnIdx] && typeof rowButtons[nextBtnIdx].focus === 'function') {
                                rowButtons[nextBtnIdx].focus();
                            }
                        }
                        return;
                    }
                    // Allow native Enter / Space activation on row action buttons without hijacking
                    if (e.key === 'Enter' || e.key === ' ') {
                        return;
                    }
                } else if (e.key === 'ArrowRight') {
                    const firstEnabledBtn = outlineRowEl.querySelector('.outline-row-actions button:not(:disabled)');
                    if (firstEnabledBtn && typeof firstEnabledBtn.focus === 'function') {
                        e.preventDefault();
                        firstEnabledBtn.focus();
                        return;
                    }
                }
                const run = snapshot.selectedRun;
                const activeSc = getSelectedScenario(run, false);
                const activeOutline = getActiveOutlineView(run, activeSc);
                if (activeOutline) {
                    const entries = getFilteredOutlineEntries(activeOutline.view, activeOutline.key);
                    const curIdxAttr = parseInt(outlineRowEl.getAttribute('data-outline-index') || '-1', 10);
                    const curIdx = Number.isFinite(curIdxAttr) && curIdxAttr >= 0 ? curIdxAttr : entries.findIndex(en => en.row.scenarioId === (activeSc && activeSc.id));
                    const pageSize = Math.max(10, Math.min(200, ui.outlinePageSize || 50));
                    let nextIdx = -1;
                    if (e.key === 'ArrowDown') {
                        nextIdx = Math.min(entries.length - 1, Math.max(0, curIdx) + 1);
                    } else if (e.key === 'ArrowUp') {
                        nextIdx = Math.max(0, curIdx - 1);
                    } else if (e.key === 'PageDown') {
                        nextIdx = Math.min(entries.length - 1, Math.max(0, curIdx) + pageSize);
                    } else if (e.key === 'PageUp') {
                        nextIdx = Math.max(0, curIdx - pageSize);
                    } else if (e.key === 'Home') {
                        nextIdx = 0;
                    } else if (e.key === 'End') {
                        nextIdx = entries.length - 1;
                    } else if (e.key === 'Enter' || e.key === ' ') {
                        nextIdx = curIdx;
                    }
                    if (nextIdx >= 0 && nextIdx < entries.length) {
                        e.preventDefault();
                        const nextEntry = entries[nextIdx];
                        ui.outlinePage = Math.floor(nextIdx / pageSize) + 1;
                        ui.outlineLastAutoSelectionId = nextEntry.row.scenarioId;
                        snapshot.selection.scenarioId = nextEntry.row.scenarioId;
                        snapshot.selection.tab = 'timeline';
                        ui.selectedStepId = null;
                        postToHost({ type: 'selectScenario', scenarioId: nextEntry.row.scenarioId, tab: 'timeline' });
                        render({ onlySlot: 'main' });
                        const appEl = document.getElementById('app');
                        const nextFocusEl = findElementByRowKey(appEl, nextEntry.rowKey);
                        if (nextFocusEl && typeof nextFocusEl.focus === 'function') {
                            nextFocusEl.focus({ preventScroll: false });
                        }
                        return;
                    }
                }
            }

            // Accessible keyboard navigation inside Execution Map grid/list
            const mapItemEl = target && typeof target.closest === 'function' ? target.closest('[data-map-nav-item="1"]') : null;
            if (mapItemEl && snapshot.selection.tab === 'overview') {
                if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
                    const appEl = document.getElementById('app');
                    const items = appEl && typeof appEl.querySelectorAll === 'function'
                        ? Array.from(appEl.querySelectorAll('[data-map-nav-item="1"]'))
                        : [];
                    const curMapIdx = items.indexOf(mapItemEl);
                    if (curMapIdx >= 0 && items.length > 1) {
                        let targetMapIdx = curMapIdx;
                        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
                            targetMapIdx = Math.min(items.length - 1, curMapIdx + 1);
                        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
                            targetMapIdx = Math.max(0, curMapIdx - 1);
                        } else if (e.key === 'Home') {
                            targetMapIdx = 0;
                        } else if (e.key === 'End') {
                            targetMapIdx = items.length - 1;
                        }
                        if (targetMapIdx !== curMapIdx) {
                            e.preventDefault();
                            items[targetMapIdx].focus();
                            return;
                        }
                    }
                }
            }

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
            const inOutputDrawer = Boolean(target && typeof target.closest === 'function' && target.closest('.output-drawer'));
            const inTablist = Boolean(target && typeof target.closest === 'function' && target.closest('[role="tablist"]'));
            const inFailureList = Boolean(target && typeof target.closest === 'function' && target.closest('.failure-list'));
            const allowFailureKey = (e.key === 'ArrowDown' || e.key === 'ArrowUp')
                ? (!inOutputDrawer && !inTablist)
                : (inFailureList && (e.key === 'Home' || e.key === 'End'));
            if (allowFailureKey && snapshot.selection.tab === 'failures' && snapshot.selectedRun) {
                const failedList = getFilteredFailures(snapshot.selectedRun);
                if (failedList.length > 1) {
                    e.preventDefault();
                    const curIdx = Math.max(0, failedList.findIndex(s => s.id === snapshot.selection.scenarioId));
                    const nextIdx = e.key === 'ArrowDown'
                        ? Math.min(failedList.length - 1, curIdx + 1)
                        : (e.key === 'ArrowUp'
                            ? Math.max(0, curIdx - 1)
                            : (e.key === 'Home' ? 0 : failedList.length - 1));
                    if (nextIdx !== curIdx) {
                        const nextId = failedList[nextIdx].id;
                        snapshot.selection.scenarioId = nextId;
                        postToHost({ type: 'selectScenario', scenarioId: nextId, tab: 'failures' });
                        render({ onlySlot: 'main' });
                        const appEl = document.getElementById('app');
                        const nextEl = findElementByRowKey(appEl, nextId);
                        if (nextEl && typeof nextEl.focus === 'function') {
                            nextEl.focus({ preventScroll: false });
                        }
                    }
                    return;
                }
            }
            const inWaterfall = Boolean(target && typeof target.closest === 'function' && target.closest('.waterfall-row'));
            const allowWaterfallKey = (e.key === 'ArrowDown' || e.key === 'ArrowUp')
                ? (!inOutputDrawer && !inTablist)
                : (inWaterfall && (e.key === 'Home' || e.key === 'End'));
            if (allowWaterfallKey && snapshot.selection.tab === 'timeline' && snapshot.selectedRun) {
                const sc = getSelectedScenario(snapshot.selectedRun, false);
                if (sc && sc.steps && sc.steps.length > 1) {
                    e.preventDefault();
                    const curIdx = Math.max(0, sc.steps.findIndex(s => s.id === ui.selectedStepId));
                    const nextIdx = e.key === 'ArrowDown'
                        ? Math.min(sc.steps.length - 1, curIdx + 1)
                        : (e.key === 'ArrowUp'
                            ? Math.max(0, curIdx - 1)
                            : (e.key === 'Home' ? 0 : sc.steps.length - 1));
                    if (nextIdx !== curIdx) {
                        const nextStepId = sc.steps[nextIdx].id;
                        ui.selectedStepId = nextStepId;
                        snapshot.selection.scenarioId = sc.id;
                        postToHost({ type: 'selectScenario', scenarioId: sc.id, tab: 'timeline', stepId: nextStepId });
                        render({ onlySlot: 'main' });
                        if (inWaterfall) {
                            const appEl = document.getElementById('app');
                            const nextStepEl = findElementByStepKey(appEl, nextStepId);
                            if (nextStepEl && typeof nextStepEl.focus === 'function') {
                                nextStepEl.focus({ preventScroll: false });
                            }
                        }
                    }
                    return;
                }
            }
        }

        if (!target || typeof target.getAttribute !== 'function' || target.getAttribute('role') !== 'tab') { return; }
        const order = ['overview', 'timeline', 'failures'];
        const current = target.getAttribute('data-tab');
        const idx = order.indexOf(current);
        if (idx === -1) { return; }
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
            e.preventDefault();
            let nextIdx = idx;
            if (e.key === 'ArrowRight') {
                nextIdx = (idx + 1) % order.length;
            } else if (e.key === 'ArrowLeft') {
                nextIdx = (idx - 1 + order.length) % order.length;
            } else if (e.key === 'Home') {
                nextIdx = 0;
            } else if (e.key === 'End') {
                nextIdx = order.length - 1;
            }
            const nextTab = order[nextIdx];
            snapshot.selection.tab = nextTab;
            postToHost({ type: 'selectTab', tab: nextTab });
            render();
            const nextBtn = document.getElementById('tab-' + nextTab);
            if (nextBtn) { nextBtn.focus(); }
            announcePolite('Switched to ' + nextTab + ' tab');
        }
    });

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object' || msg.protocolVersion !== PROTOCOL_VERSION) { return; }

        if (msg.type === 'snapshot' && msg.payload && typeof msg.payload === 'object') {
            if (typeof msg.version === 'number') {
                if (msg.version < lastAppliedVersion && msg.version !== 1) { return; }
                lastAppliedVersion = msg.version;
            }
            const prevRunId = snapshot && snapshot.selectedRun ? snapshot.selectedRun.id : null;
            snapshot = msg.payload;
            const nextRunId = snapshot && snapshot.selectedRun ? snapshot.selectedRun.id : null;
            if (typeof snapshot.revision === 'number' && Number.isInteger(snapshot.revision) && snapshot.revision >= 1) {
                activeRevision = snapshot.revision;
            } else if (prevRunId !== nextRunId) {
                activeRevision = activeRevision + 1;
            }
            requestedScenarioDetails.clear();
            requestedRunOutputs.clear();
            if (prevRunId !== nextRunId) {
                requestedStepImpls.clear();
                outlineParamBucketValues = [];
                const syncedUi = snapshot && snapshot.uiState ? snapshot.uiState : null;
                ui.selectedStepId = (snapshot.selection && snapshot.selection.stepId)
                    || (syncedUi && syncedUi.selectedStepId)
                    || null;
                ui.failureClusterId = (syncedUi && typeof syncedUi.failureClusterId === 'string')
                    ? syncedUi.failureClusterId
                    : 'all';
                ui.outputSearch = (syncedUi && typeof syncedUi.outputSearch === 'string')
                    ? syncedUi.outputSearch
                    : '';
                ui.failurePage = 1;
                ui.outlinePage = 1;
                ui.outlineParamFilter = null;
                ui.outlineLastAutoSelectionId = null;
                ui.failureLastAutoSelectionId = null;
            } else if (snapshot.selection && snapshot.selection.stepId && !ui.selectedStepId) {
                ui.selectedStepId = snapshot.selection.stepId;
            }
            render();
            return;
        }

        if (msg.type === 'selection_patch' && msg.selection && typeof msg.selection === 'object') {
            if (typeof msg.version === 'number') {
                if (msg.version < lastAppliedVersion) { return; }
                lastAppliedVersion = msg.version;
            }
            const prevSel = snapshot.selection || {};
            const nextSel = msg.selection;
            const prevSidebarVisible = snapshot.isExecutionSidebarVisible;
            snapshot.selection = nextSel;
            if (typeof msg.isExecutionSidebarVisible === 'boolean') {
                snapshot.isExecutionSidebarVisible = msg.isExecutionSidebarVisible;
            }
            if (prevSel.scenarioId !== nextSel.scenarioId) {
                ui.selectedStepId = nextSel.stepId || null;
            } else if (nextSel.stepId) {
                ui.selectedStepId = nextSel.stepId;
            }
            const onlySidebarChanged =
                prevSel.tab === nextSel.tab &&
                prevSel.runId === nextSel.runId &&
                prevSel.scenarioId === nextSel.scenarioId &&
                prevSel.stepId === nextSel.stepId &&
                prevSel.showOutput === nextSel.showOutput &&
                prevSidebarVisible !== snapshot.isExecutionSidebarVisible;
            if (onlySidebarChanged) {
                render({ onlySlot: 'toolbar' });
                return;
            }
            const onlyOutputToggleChanged =
                prevSel.tab === nextSel.tab &&
                prevSel.runId === nextSel.runId &&
                prevSel.scenarioId === nextSel.scenarioId &&
                prevSel.stepId === nextSel.stepId &&
                prevSidebarVisible === snapshot.isExecutionSidebarVisible &&
                prevSel.showOutput !== nextSel.showOutput;
            if (onlyOutputToggleChanged) {
                render({ onlySlot: 'toolbar' });
                render({ onlySlot: 'output' });
                return;
            }
            render();
            return;
        }

        if (msg.type === 'output_patch' && typeof msg.runId === 'string') {
            if (typeof msg.version === 'number') {
                if (msg.version < lastAppliedVersion) { return; }
                lastAppliedVersion = msg.version;
            }
            applyOutputPatch(msg);
            return;
        }

        if (msg.type === 'scenario_detail_patch' && typeof msg.runId === 'string' && typeof msg.revision === 'number' && msg.scenario && typeof msg.scenario === 'object') {
            if (typeof msg.version === 'number') {
                if (msg.version < lastAppliedVersion) { return; }
                lastAppliedVersion = msg.version;
            }
            const run = snapshot && snapshot.selectedRun;
            if (!run || run.id !== msg.runId || msg.revision !== activeRevision) {
                return;
            }
            if (Array.isArray(run.scenarios)) {
                const idx = run.scenarios.findIndex(s => s.id === msg.scenario.id);
                if (idx >= 0) {
                    run.scenarios[idx] = msg.scenario;
                    requestedScenarioDetails.delete(run.id + '::' + activeRevision + '::' + msg.scenario.id);
                    if (snapshot.selection && snapshot.selection.showOutput && ui.outputScope === 'scenario') {
                        render();
                    } else {
                        render({ onlySlot: 'main' });
                    }
                }
            }
            return;
        }

        if (msg.type === 'run_output_patch' && typeof msg.runId === 'string' && typeof msg.revision === 'number' && typeof msg.output === 'string') {
            if (typeof msg.version === 'number') {
                if (msg.version < lastAppliedVersion) { return; }
                lastAppliedVersion = msg.version;
            }
            const run = snapshot && snapshot.selectedRun;
            if (!run || run.id !== msg.runId || msg.revision !== activeRevision) {
                return;
            }
            run.output = msg.output;
            run.outputDeferred = false;
            run.hasOutput = msg.output.trim().length > 0;
            if (typeof msg.outputTruncated === 'boolean') {
                run.outputTruncated = msg.outputTruncated;
            }
            if (typeof msg.outputOmittedChars === 'number') {
                run.outputOmittedChars = msg.outputOmittedChars;
            }
            requestedRunOutputs.delete(run.id + '::' + activeRevision);
            render({ onlySlot: 'output' });
        }
    });

    window.addEventListener('resize', () => {
        hideMapPopover();
        if (resizeDebounceTimer) {
            clearTimeout(resizeDebounceTimer);
        }
        resizeDebounceTimer = setTimeout(() => {
            resizeDebounceTimer = null;
            try {
                const nextTier = computeViewportTier();
                if (nextTier !== ui.viewportTier) {
                    ui.viewportTier = nextTier;
                    const appEl = document.getElementById('app');
                    applyViewportTierClass(appEl);
                    render({ onlySlot: 'main' });
                }
            } catch {
                // Preserve current layout state if resize measurement fails
            }
        }, 120);
    });

    window.addEventListener('unload', () => {
        if (liveClockInterval) {
            clearInterval(liveClockInterval);
            liveClockInterval = null;
        }
        if (resizeDebounceTimer) {
            clearTimeout(resizeDebounceTimer);
            resizeDebounceTimer = null;
        }
    });

    render();
    postToHost({ type: 'ready' });
})();`;
}
