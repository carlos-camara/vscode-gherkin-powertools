import { getSharedWebviewThemeStyles } from '../../webview/themeTokens';

/**
 * Shared theme-native VS Code stylesheet for the Gherkin Execution Inspector webview.
 * Reuses the unified `--gpt-*` design token layer from `src/webview/themeTokens.ts`
 * with zero external assets or CDNs.
 */
export function getExecutionInspectorStyles(): string {
    return `${getSharedWebviewThemeStyles()}
:root {
    --ei-bg: var(--gpt-bg);
    --ei-surface: var(--gpt-surface);
    --ei-surface-elevated: var(--gpt-surface);
    --ei-surface-2: var(--gpt-card);
    --ei-card: var(--gpt-card);
    --ei-card-hover: var(--gpt-card-hover);
    --ei-fg: var(--gpt-fg);
    --ei-muted: var(--gpt-muted);
    --ei-hairline: var(--gpt-border);
    --ei-hairline-strong: var(--gpt-border-strong);
    --ei-hover: var(--gpt-hover);
    --ei-active: var(--gpt-active);
    --ei-focus: var(--gpt-focus);
    --ei-btn-bg: var(--gpt-btn-bg);
    --ei-btn-fg: var(--gpt-btn-fg);
    --ei-btn-hover: var(--gpt-btn-hover);
    --ei-btn2-bg: var(--gpt-btn2-bg);
    --ei-btn2-fg: var(--gpt-btn2-fg);
    --ei-btn2-hover: var(--gpt-btn2-hover);
    --ei-input-bg: var(--gpt-input-bg);
    --ei-input-fg: var(--gpt-input-fg);
    --ei-input-border: var(--gpt-input-border);
    --ei-passed: var(--gpt-status-passed);
    --ei-failed: var(--gpt-status-failed);
    --ei-errored: var(--gpt-status-errored);
    --ei-amber: var(--gpt-status-errored);
    --ei-running: var(--gpt-status-running);
    --ei-pending: var(--gpt-status-pending);
    --ei-skipped: var(--gpt-status-skipped);
    --ei-warning: var(--gpt-status-warning);
    --ei-purple: var(--gpt-status-purple);
    --ei-code-bg: var(--gpt-code-bg);
    --ei-link: var(--gpt-link);
    --ei-radius-sm: var(--gpt-radius-sm);
    --ei-radius: var(--gpt-radius-md);
    --ei-radius-lg: var(--gpt-radius-lg);
    --ei-ease: var(--gpt-ease);
    --ei-font: var(--gpt-font-family);
    --ei-mono: var(--gpt-font-mono);
}
html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--ei-bg);
    color: var(--ei-fg);
    font-family: var(--gpt-font-family);
    font-size: var(--gpt-font-size);
    line-height: var(--gpt-line-height);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
}
button, select, input {
    font-family: inherit;
    font-size: inherit;
    color: inherit;
}
button:focus-visible, select:focus-visible, input:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--ei-focus);
    outline-offset: 2px;
}
.ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    vertical-align: middle;
}
.app-shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
}
.ei-slot-contents {
    display: contents;
}

/* Single Unified Translucent Toolbar */
.unified-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    flex: 0 0 auto;
    padding: 8px 16px;
    background: color-mix(in srgb, var(--ei-surface) 92%, transparent);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border-bottom: 1px solid var(--ei-hairline);
    z-index: 30;
    position: relative;
}
.bar-left {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 240px;
    min-width: 0;
}
.bar-center {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
}
.bar-right {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    flex: 0 0 auto;
}
@media (max-width: 820px) {
    .bar-left {
        flex: 1 1 100%;
    }
    .bar-center {
        flex: 0 1 auto;
    }
    .bar-right .btn-label {
        display: none;
    }
    .bar-right .btn.icon-pill {
        padding: 5px 8px;
    }
}
@media (max-width: 520px) {
    .segmented-control,
    .bar-right,
    .hero-cta-row,
    .failures-top-actions {
        flex-wrap: wrap;
    }
    .seg-btn {
        padding: 4px 9px;
        font-size: 12px;
    }
    .main-content {
        padding: 12px 14px 24px;
    }
}
.brand-mark {
    width: 26px;
    height: 26px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--ei-running) 15%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-running) 28%, transparent);
    color: var(--ei-running);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
}
/* Popover Run Picker */
.run-picker-wrap {
    position: relative;
    min-width: 0;
    max-width: 340px;
    flex: 0 1 300px;
}
.run-picker-trigger {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    min-width: 150px;
    padding: 4.5px 10px;
    border-radius: 8px;
    border: 1px solid var(--ei-hairline-strong);
    background: var(--ei-input-bg);
    color: var(--ei-input-fg);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
    transition: border-color 140ms var(--ei-ease), background 140ms var(--ei-ease);
}
.run-picker-trigger:hover {
    background: var(--ei-card-hover);
    border-color: color-mix(in srgb, var(--ei-fg) 26%, transparent);
}
.run-picker-trigger[aria-expanded="true"] {
    border-color: var(--ei-focus);
}
.run-dot {
    min-width: 14px;
    height: 14px;
    border-radius: 999px;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 9.5px;
    font-weight: 700;
    line-height: 1;
    border: 1px solid color-mix(in srgb, var(--ei-skipped) 45%, transparent);
    background: color-mix(in srgb, var(--ei-skipped) 16%, transparent);
    color: var(--ei-muted);
}
.run-dot.passed { background: color-mix(in srgb, var(--ei-passed) 16%, transparent); border-color: color-mix(in srgb, var(--ei-passed) 45%, transparent); color: var(--ei-passed); }
.run-dot.failed, .run-dot.errored { background: color-mix(in srgb, var(--ei-failed) 16%, transparent); border-color: color-mix(in srgb, var(--ei-failed) 45%, transparent); color: var(--ei-failed); }
.run-dot.running, .run-dot.starting { background: color-mix(in srgb, var(--ei-running) 16%, transparent); border-color: color-mix(in srgb, var(--ei-running) 45%, transparent); color: var(--ei-running); animation: eiPulse 1.5s ease-in-out infinite; }
.run-dot.cancelled { background: color-mix(in srgb, var(--ei-warning) 16%, transparent); border-color: color-mix(in srgb, var(--ei-warning) 45%, transparent); color: var(--ei-warning); border-style: dashed; }
.run-picker-num {
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    font-weight: 600;
    flex-shrink: 0;
}
.run-picker-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.run-picker-chevron {
    color: var(--ei-muted);
    flex-shrink: 0;
    margin-left: 2px;
    transition: transform 140ms var(--ei-ease);
}
.run-picker-trigger[aria-expanded="true"] .run-picker-chevron {
    transform: rotate(180deg);
}
.run-picker-menu {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    width: min(380px, calc(100vw - 36px));
    max-height: 320px;
    overflow-y: auto;
    padding: 5px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--vscode-editorHoverWidget-background, var(--vscode-editor-background)) 96%, transparent);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid var(--ei-hairline-strong);
    box-shadow: var(--gpt-shadow-lg);
    z-index: 100;
}
.run-picker-item {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    text-align: left;
    cursor: pointer;
    transition: background 110ms var(--ei-ease);
}
.run-picker-item:hover { background: var(--ei-hover); }
.run-picker-item.selected {
    background: color-mix(in srgb, var(--ei-focus) 14%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 36%, transparent);
}
.run-picker-item-body {
    flex: 1 1 auto;
    min-width: 0;
}
.run-picker-item-top {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-weight: 600;
}
.run-picker-item-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.run-picker-item-sub {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
}
.run-select, .scenario-select, .compare-select {
    background-color: var(--ei-input-bg);
    color: var(--ei-input-fg);
    border: 1px solid var(--ei-input-border);
    text-overflow: ellipsis;
    overflow: hidden;
    white-space: nowrap;
    cursor: pointer;
    transition: border-color 140ms var(--ei-ease), background-color 140ms var(--ei-ease);
}
.run-select {
    border-radius: 8px;
    padding: 5px 10px;
    max-width: 280px;
    min-width: 120px;
    font-size: 12px;
    font-weight: 500;
}
.run-select:hover, .scenario-select:hover, .compare-select:hover { border-color: var(--ei-hairline-strong); }

/* Segmented Control */
.segmented-control {
    display: inline-flex;
    align-items: center;
    padding: 3px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--ei-fg) 6.5%, transparent);
    border: 1px solid var(--ei-hairline);
    gap: 2px;
}
.seg-btn {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 7px;
    padding: 4.5px 13px;
    cursor: pointer;
    color: var(--ei-muted);
    font-weight: 500;
    font-size: 12.5px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: background 150ms var(--ei-ease), color 150ms var(--ei-ease), border-color 150ms var(--ei-ease), box-shadow 150ms var(--ei-ease);
}
.seg-btn:hover { color: var(--ei-fg); }
.seg-btn[aria-selected="true"] {
    background: var(--ei-bg);
    color: var(--ei-fg);
    border-color: var(--ei-hairline);
    box-shadow: var(--gpt-shadow-sm);
    font-weight: 600;
}
.seg-badge {
    font-size: 10.5px;
    padding: 0.5px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 9%, transparent);
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
}
.seg-btn[aria-selected="true"] .seg-badge { color: var(--ei-fg); }
.seg-badge.has-failures {
    background: color-mix(in srgb, var(--ei-failed) 20%, transparent);
    color: var(--ei-failed);
    font-weight: 600;
}

.meta-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2.5px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 500;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-card);
    color: var(--ei-muted);
    white-space: nowrap;
}
.meta-pill.status-passed { background: color-mix(in srgb, var(--ei-passed) 13%, transparent); border-color: color-mix(in srgb, var(--ei-passed) 32%, transparent); color: var(--ei-passed); }
.meta-pill.status-failed { background: color-mix(in srgb, var(--ei-failed) 13%, transparent); border-color: color-mix(in srgb, var(--ei-failed) 32%, transparent); color: var(--ei-failed); }
.meta-pill.status-errored { background: color-mix(in srgb, var(--ei-errored) 13%, transparent); border-color: color-mix(in srgb, var(--ei-errored) 32%, transparent); color: var(--ei-errored); }
.meta-pill.status-running, .meta-pill.status-starting { background: color-mix(in srgb, var(--ei-running) 13%, transparent); border-color: color-mix(in srgb, var(--ei-running) 32%, transparent); color: var(--ei-running); }
.meta-pill.status-cancelled { background: color-mix(in srgb, var(--ei-warning) 13%, transparent); border-color: color-mix(in srgb, var(--ei-warning) 32%, transparent); color: var(--ei-warning); }
.meta-pill.status-not_executed { background: color-mix(in srgb, var(--ei-muted) 11%, transparent); border-color: color-mix(in srgb, var(--ei-muted) 26%, transparent); color: var(--ei-muted); border-style: dashed; }
.meta-pill.status-unknown { background: color-mix(in srgb, var(--ei-warning) 11%, transparent); border-color: color-mix(in srgb, var(--ei-warning) 28%, transparent); color: var(--ei-warning); }
.meta-pill.historical { border-style: dashed; }
.meta-pill.delta-good { background: color-mix(in srgb, var(--ei-passed) 12%, transparent); border-color: color-mix(in srgb, var(--ei-passed) 28%, transparent); color: var(--ei-passed); }
.meta-pill.delta-bad { background: color-mix(in srgb, var(--ei-failed) 12%, transparent); border-color: color-mix(in srgb, var(--ei-failed) 28%, transparent); color: var(--ei-failed); }
.meta-pill.delta-warn { background: color-mix(in srgb, var(--ei-warning) 14%, transparent); border-color: color-mix(in srgb, var(--ei-warning) 34%, transparent); color: var(--ei-warning); }
.meta-pill.clickable { cursor: pointer; transition: filter 140ms var(--ei-ease), transform 100ms var(--ei-ease); }
.meta-pill.clickable:hover { filter: brightness(1.12); transform: translateY(-0.5px); }

.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5.5px;
    padding: 5.5px 11px;
    border-radius: 8px;
    border: 1px solid var(--ei-hairline);
    cursor: pointer;
    font-size: 12px;
    font-weight: 500;
    background: var(--ei-btn2-bg);
    color: var(--ei-btn2-fg);
    white-space: nowrap;
    transition: background 140ms var(--ei-ease), border-color 140ms var(--ei-ease), color 140ms var(--ei-ease), transform 90ms var(--ei-ease);
}
.btn:hover:not(:disabled) { background: var(--ei-btn2-hover); border-color: var(--ei-hairline-strong); }
.btn:active:not(:disabled) { transform: scale(0.975); }
.btn.primary { background: var(--ei-btn-bg); color: var(--ei-btn-fg); border-color: transparent; }
.btn.primary:hover:not(:disabled) { background: var(--ei-btn-hover); }
.btn.danger { background: color-mix(in srgb, var(--ei-failed) 14%, transparent); color: var(--ei-failed); border-color: color-mix(in srgb, var(--ei-failed) 32%, transparent); }
.btn.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--ei-failed) 22%, transparent); }
.btn.copied { background: color-mix(in srgb, var(--ei-passed) 16%, transparent) !important; color: var(--ei-passed) !important; border-color: color-mix(in srgb, var(--ei-passed) 38%, transparent) !important; }
.btn:disabled {
    opacity: 0.68;
    cursor: not-allowed;
    color: var(--gpt-disabled-fg);
    border-color: var(--gpt-disabled-border);
    border-style: dashed;
}
.btn.primary:disabled {
    background: var(--ei-btn2-bg);
    color: var(--gpt-disabled-fg);
    border-color: var(--gpt-disabled-border);
}
.btn.compact { padding: 4px 9px; font-size: 11.5px; border-radius: 7px; }
.btn.icon-pill { padding: 4.5px 9px; font-size: 11.5px; }
.btn.stack-frame-app {
    border-color: color-mix(in srgb, var(--ei-focus) 42%, var(--ei-hairline));
    color: var(--ei-fg);
    font-weight: 600;
}
.btn.stack-frame-lib {
    color: var(--ei-muted);
    background: transparent;
}

.main-content {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 18px 22px 32px;
}
.content-wrap {
    max-width: 1400px;
    margin: 0 auto;
}

/* Unified Overview Summary Header */
@keyframes eiPulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.8); }
}
.live-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--ei-running);
    display: inline-block;
    animation: eiPulse 1.5s ease-in-out infinite;
}
.hero-bento {
    display: grid;
    grid-template-columns: minmax(0, 1.45fr) minmax(280px, 1fr);
    gap: 14px;
    margin-bottom: 14px;
}
@media (max-width: 960px) {
    .hero-bento { grid-template-columns: minmax(0, 1fr); }
    .hero-bento > * { min-width: 0; }
}
.hero-card {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: center;
    gap: 20px;
    padding: 20px 22px;
    border-radius: var(--ei-radius-lg);
    background: var(--ei-card);
    border: 1px solid var(--ei-hairline);
    position: relative;
    overflow: hidden;
}
.hero-card::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 2.5px;
    background: var(--ei-hairline);
}
.hero-card.tone-passed::before { background: var(--ei-passed); }
.hero-card.tone-failed::before { background: var(--ei-failed); }
.hero-card.tone-errored::before { background: var(--ei-errored); }
.hero-card.tone-running::before, .hero-card.tone-starting::before { background: var(--ei-running); }
.hero-card.tone-cancelled::before { background: var(--ei-warning); }
@media (max-width: 580px) {
    .hero-card { grid-template-columns: 1fr; }
}
.ring-box {
    position: relative;
    width: 96px;
    height: 96px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
}
.ring-svg { transform: rotate(-90deg); }
.ring-track { fill: none; stroke: color-mix(in srgb, var(--ei-fg) 9%, transparent); stroke-width: 7.5; }
.ring-seg { fill: none; stroke-width: 7.5; stroke-linecap: butt; transition: stroke-dasharray 280ms var(--ei-ease), stroke-dashoffset 280ms var(--ei-ease); }
.ring-center {
    position: absolute;
    text-align: center;
    line-height: 1.08;
}
.ring-pct {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.03em;
    font-variant-numeric: tabular-nums;
}
.ring-sub {
    font-size: 9.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--ei-muted);
    margin-top: 2px;
}
.hero-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 4px;
}
.hero-title {
    font-size: 17px;
    font-weight: 650;
    letter-spacing: -0.025em;
    margin: 0;
}
.hero-meta {
    font-size: 12px;
    color: var(--ei-muted);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 10px;
    margin-bottom: 10px;
}
.hero-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 11px;
}
.hero-deltas {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
.hero-cta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

/* Right-side 2x2 Key Insights Grid */
.insights-bento {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
}
.insight-tile {
    background: var(--ei-card);
    border: 1px solid var(--ei-hairline);
    border-radius: var(--ei-radius);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    text-align: left;
    min-width: 0;
    transition: background 140ms var(--ei-ease), border-color 140ms var(--ei-ease), transform 110ms var(--ei-ease);
}
button.insight-tile { cursor: pointer; }
button.insight-tile:hover { background: var(--ei-card-hover); border-color: var(--ei-hairline-strong); transform: translateY(-1px); }
.kpi-label {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--ei-muted);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
}
.kpi-label-left {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}
.kpi-info-hint {
    color: var(--ei-muted);
    opacity: 0.36;
    display: inline-flex;
    align-items: center;
    transition: opacity 130ms var(--ei-ease);
}
.insight-tile:hover .kpi-info-hint,
.insight-tile:focus-visible .kpi-info-hint {
    opacity: 0.85;
}
.popover-title {
    font-weight: 600;
    font-size: 12px;
    margin-bottom: 4px;
    display: flex;
    align-items: center;
    gap: 6px;
}
.popover-body {
    font-size: 11.5px;
    color: var(--ei-muted);
    line-height: 1.48;
}
.popover-body strong { color: var(--ei-fg); font-weight: 600; }
.popover-list {
    margin: 5px 0 0;
    padding-left: 14px;
    font-size: 11px;
    color: var(--ei-muted);
    line-height: 1.5;
}
.popover-list strong { color: var(--ei-fg); font-weight: 600; }
.popover-swatch {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    vertical-align: -1px;
    margin-right: 4px;
}
.kpi-mini-filter {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 999px;
    padding: 1px 6px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--ei-muted);
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease), color 120ms var(--ei-ease);
}
.kpi-mini-filter:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline);
    color: var(--ei-fg);
}
.kpi-mini-filter.active {
    background: color-mix(in srgb, var(--ei-focus) 15%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 48%, transparent);
    color: var(--ei-fg);
}
.hero-live-strip {
    margin-top: 9px;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--ei-running) 28%, transparent);
    background: color-mix(in srgb, var(--ei-running) 8%, transparent);
    color: var(--ei-fg);
    font-size: 11.5px;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.hero-live-strip:hover {
    background: color-mix(in srgb, var(--ei-running) 14%, transparent);
    border-color: color-mix(in srgb, var(--ei-running) 46%, transparent);
}
.hero-live-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.hero-live-step {
    color: var(--ei-muted);
    font-weight: 400;
}
.hero-live-timer {
    font-family: var(--ei-mono);
    font-size: 11px;
    color: var(--ei-running);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
}
.section-card.collapsed {
    padding: 12px 18px;
}
.section-card.collapsed .section-header {
    margin-bottom: 0;
}
.section-collapse-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: transparent;
    border: none;
    padding: 2px 4px 2px 0;
    margin: -2px 0 -2px -2px;
    border-radius: 6px;
    color: inherit;
    cursor: pointer;
    transition: color 120ms var(--ei-ease);
}
.section-collapse-btn:hover .section-title {
    color: var(--ei-fg);
}
.section-collapse-chev {
    color: var(--ei-muted);
    display: inline-flex;
    align-items: center;
    transition: transform 150ms var(--ei-ease), color 120ms var(--ei-ease);
}
.section-card.collapsed .section-collapse-chev {
    transform: rotate(-90deg);
}
.section-info-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 19px;
    height: 19px;
    padding: 0;
    border: none;
    background: transparent;
    font: inherit;
    border-radius: 999px;
    color: var(--ei-muted);
    opacity: 0.65;
    cursor: pointer;
    transition: opacity 120ms var(--ei-ease), background 120ms var(--ei-ease), color 120ms var(--ei-ease);
}
.section-info-btn:hover,
.section-info-btn:focus-visible,
.section-info-btn[aria-expanded="true"] {
    opacity: 1;
    background: var(--ei-hover);
    color: var(--ei-fg);
}
.section-info-btn:focus-visible {
    outline: 2px solid var(--ei-focus);
    outline-offset: 2px;
}
.section-header-right {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
.root-cause-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-bottom: 10px;
}
.root-cause-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    padding: 3.5px 9px;
    border-radius: 999px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    color: var(--ei-fg);
    font-size: 11px;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.root-cause-chip:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
}
.root-cause-count {
    font-weight: 650;
    color: var(--ei-failed);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
}
.root-cause-count.is-error { color: var(--ei-amber); }
.root-cause-sig {
    font-family: var(--ei-mono);
    font-size: 10.5px;
    color: var(--ei-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 280px;
}
.kpi-value {
    font-size: 21px;
    font-weight: 650;
    letter-spacing: -0.03em;
    margin-top: 6px;
    font-variant-numeric: tabular-nums;
    line-height: 1.15;
}
.kpi-sub {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.results-split {
    display: flex;
    align-items: stretch;
    gap: 10px;
    margin-top: 6px;
}
.result-stat-btn {
    flex: 1 1 0;
    background: transparent;
    border: 1px solid transparent;
    padding: 3px 6px;
    margin: -3px -4px;
    border-radius: 7px;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.result-stat-btn:hover { background: var(--ei-hover); }
.result-stat-btn.active {
    background: color-mix(in srgb, var(--ei-focus) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 42%, transparent);
}
.result-stat-num {
    display: block;
    font-size: 21px;
    font-weight: 650;
    letter-spacing: -0.03em;
    line-height: 1.15;
    font-variant-numeric: tabular-nums;
}
.result-stat-cap {
    display: block;
    font-size: 10.5px;
    color: var(--ei-muted);
    margin-top: 2px;
}
.results-divider {
    width: 1px;
    background: var(--ei-hairline);
    align-self: stretch;
}
.latency-pair {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin-top: 6px;
    flex-wrap: wrap;
}
.latency-item {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
}
.latency-num {
    font-size: 19px;
    font-weight: 650;
    letter-spacing: -0.03em;
    font-variant-numeric: tabular-nums;
    line-height: 1.15;
}
.latency-tag {
    font-size: 10px;
    font-weight: 600;
    color: var(--ei-muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
}
.micro-bar-track {
    height: 3.5px;
    width: 100%;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 9%, transparent);
    overflow: hidden;
    margin-top: 7px;
    position: relative;
}
.micro-bar-fill {
    height: 100%;
    border-radius: 999px;
}
.bottleneck-pill {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    background: color-mix(in srgb, var(--ei-amber) 15%, transparent);
    color: var(--ei-amber);
}
.kpi-value.passed { color: var(--ei-passed); }
.kpi-value.failed { color: var(--ei-failed); }
.kpi-value.running { color: var(--ei-running); }

.progress-track {
    height: 6px;
    width: 100%;
    background: color-mix(in srgb, var(--ei-fg) 8.5%, transparent);
    border-radius: 999px;
    overflow: hidden;
    display: flex;
}
.progress-seg-passed { background: var(--ei-passed); height: 100%; }
.progress-seg-failed { background: var(--ei-failed); height: 100%; }
.progress-seg-errored { background: var(--ei-errored); height: 100%; }
.progress-seg-running { background: var(--ei-running); height: 100%; }
.progress-seg-skipped { background: var(--ei-skipped); height: 100%; }
.progress-seg-cancelled { background: var(--ei-warning); height: 100%; }

/* 2-Column Overview Analytics Row */
.overview-bento-row {
    display: grid;
    grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
    gap: 14px;
    align-items: start;
}
@media (max-width: 980px) {
    .overview-bento-row { grid-template-columns: minmax(0, 1fr); }
    .overview-bento-row > * { min-width: 0; }
}

/* Floating frosted hover popover for Execution Map */
.map-popover {
    position: fixed;
    z-index: 999;
    pointer-events: none;
    max-width: min(315px, calc(100vw - 16px));
    padding: 11px 13px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--vscode-editorHoverWidget-background, var(--vscode-editor-background)) 92%, transparent);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border: 1px solid var(--ei-hairline-strong);
    box-shadow: var(--gpt-shadow-lg);
    font-size: 12px;
    opacity: 0;
    transform: translateY(4px);
    transition: opacity 110ms var(--ei-ease), transform 110ms var(--ei-ease);
}
.map-popover.visible { opacity: 1; transform: translateY(0); }

/* Split Timeline Inspector on wide screens */
.timeline-split {
    display: grid;
    grid-template-columns: minmax(0, 1.48fr) minmax(310px, 1fr);
    gap: 14px;
    align-items: start;
}
.timeline-sticky { position: sticky; top: 8px; }
@media (max-width: 1040px) {
    .timeline-split { grid-template-columns: minmax(0, 1fr); }
    .timeline-split > * { min-width: 0; }
    .timeline-sticky { position: static; }
}

.tag-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 500;
    font-family: var(--ei-mono);
    background: var(--ei-bg);
    color: var(--ei-fg);
    border: 1px solid var(--ei-hairline);
}
.tag-chip-btn {
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease), color 120ms var(--ei-ease);
}
.tag-chip-btn:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
}
.tag-chip-btn.has-fail {
    border-color: color-mix(in srgb, var(--ei-failed) 34%, transparent);
}
.tag-chip-btn.active {
    background: color-mix(in srgb, var(--ei-focus) 16%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 55%, transparent);
    color: var(--ei-fg);
    font-weight: 600;
}
.tag-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--ei-passed);
}
.tag-dot.has-fail { background: var(--ei-failed); }
.tag-dot.neutral { background: var(--ei-skipped); }
.tag-metric {
    font-family: var(--ei-font);
    font-variant-numeric: tabular-nums;
    font-size: 10.5px;
    color: var(--ei-muted);
    font-weight: 600;
}
.tag-chip-btn.has-fail .tag-metric { color: var(--ei-failed); }
.tag-chip-btn.active .tag-metric { color: var(--ei-fg); }
.mini-seg {
    display: inline-flex;
    padding: 2.5px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
    border: 1px solid var(--ei-hairline);
    gap: 2px;
}
.mini-seg-btn {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 3px 9px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--ei-muted);
    cursor: pointer;
    transition: background 130ms var(--ei-ease), color 130ms var(--ei-ease);
}
.mini-seg-btn:hover { color: var(--ei-fg); }
.mini-seg-btn.active {
    background: var(--ei-bg);
    color: var(--ei-fg);
    border-color: var(--ei-hairline);
    font-weight: 600;
}
.compare-select {
    border-radius: 999px;
    padding: 3px 26px 3px 10px;
    font-size: 11px;
    font-weight: 500;
}

.banner {
    padding: 10px 14px;
    border-radius: var(--ei-radius);
    border: 1px solid var(--ei-hairline);
    background: var(--ei-card);
    margin-bottom: 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 12.5px;
}
.banner.error { background: color-mix(in srgb, var(--ei-failed) 9%, var(--ei-bg)); border-color: color-mix(in srgb, var(--ei-failed) 32%, transparent); }
.banner.warning { background: color-mix(in srgb, var(--ei-warning) 9%, var(--ei-bg)); border-color: color-mix(in srgb, var(--ei-warning) 32%, transparent); }

.section-card {
    background: var(--ei-card);
    border: 1px solid var(--ei-hairline);
    border-radius: var(--ei-radius-lg);
    padding: 16px 18px;
    margin-bottom: 14px;
}
.section-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
}
.section-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--ei-muted);
    margin: 0;
}
.toolbar-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
}
/* Compact Search Field */
.search-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex: 1 1 200px;
    max-width: 340px;
    min-width: 170px;
}
.search-wrap .search-ico {
    position: absolute;
    left: 9px;
    color: var(--ei-muted);
    pointer-events: none;
}
.search-input {
    background: var(--ei-input-bg);
    color: var(--ei-input-fg);
    border: 1px solid var(--ei-input-border);
    border-radius: 8px;
    padding: 5px 28px 5px 29px;
    width: 100%;
    font-size: 12.5px;
    transition: border-color 140ms var(--ei-ease);
}
.search-input:hover { border-color: var(--ei-hairline-strong); }
.search-wrap .search-input::-webkit-search-cancel-button,
.search-wrap .search-input::-webkit-search-decoration {
    -webkit-appearance: none;
    appearance: none;
    display: none;
}
.search-kbd {
    position: absolute;
    right: 7px;
    font-family: var(--ei-mono);
    font-size: 10px;
    padding: 0 4.5px;
    border-radius: 4px;
    border: 1px solid var(--ei-hairline);
    color: var(--ei-muted);
    pointer-events: none;
}
.search-clear-btn {
    position: absolute;
    right: 6px;
    width: 17px;
    height: 17px;
    border-radius: 999px;
    border: none;
    background: color-mix(in srgb, var(--ei-fg) 14%, transparent);
    color: var(--ei-fg);
    font-size: 11px;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
}
.search-clear-btn:hover { background: color-mix(in srgb, var(--ei-fg) 24%, transparent); }
.chip-group {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
}
.chip {
    display: inline-flex;
    align-items: center;
    gap: 5.5px;
    background: transparent;
    border: 1px solid var(--ei-hairline);
    border-radius: 999px;
    padding: 3.5px 10px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
    transition: background 140ms var(--ei-ease), color 140ms var(--ei-ease), border-color 140ms var(--ei-ease);
}
.chip:hover { color: var(--ei-fg); background: var(--ei-hover); }
.chip.active {
    background: color-mix(in srgb, var(--ei-focus) 15%, transparent);
    color: var(--ei-fg);
    border-color: color-mix(in srgb, var(--ei-focus) 50%, transparent);
    font-weight: 600;
}
.chip:disabled {
    opacity: 0.62;
    cursor: not-allowed;
    color: var(--gpt-disabled-fg);
    border-color: var(--gpt-disabled-border);
    border-style: dashed;
}
.chip:disabled:hover {
    color: var(--gpt-disabled-fg);
    background: transparent;
}
.chip-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 999px;
    flex-shrink: 0;
}
.chip-dot.passed { background: var(--ei-passed); }
.chip-dot.failed { background: var(--ei-failed); }
.chip-dot.running { background: var(--ei-running); animation: eiPulse 1.5s ease-in-out infinite; }
.chip-dot.pending { background: var(--ei-pending); }
.chip-dot.skipped { background: var(--ei-skipped); }
.chip-dot.cancelled { background: var(--ei-warning); }

.map-header-left {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
.map-count-pill {
    font-size: 11px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
    padding: 1.5px 7.5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
    border: 1px solid var(--ei-hairline);
}
.map-reset-btn {
    background: transparent;
    border: none;
    color: var(--ei-link);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    padding: 1px 4px;
    border-radius: 5px;
}
.map-reset-btn:hover { background: var(--ei-hover); text-decoration: underline; }

/* Execution Map Squircle Cells & Adaptive List Cards */
.exec-map-grid { display: flex; flex-wrap: wrap; gap: 5px; }
.map-list-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 230px), 1fr));
    gap: 7px;
}
.map-list-card {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7.5px 10px;
    border-radius: 9px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    cursor: pointer;
    text-align: left;
    min-width: 0;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease), transform 90ms var(--ei-ease);
}
.map-list-card:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
    transform: translateY(-0.5px);
}
.map-list-card.selected {
    border-color: var(--ei-focus);
    box-shadow: 0 0 0 1px var(--ei-focus);
}
.map-list-card.failed, .map-list-card.errored {
    border-color: color-mix(in srgb, var(--ei-failed) 34%, transparent);
}
.map-card-badge {
    width: 19px;
    height: 19px;
    border-radius: 5.5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 700;
    color: var(--gpt-badge-on-solid);
    flex-shrink: 0;
}
.map-card-badge.passed { background: var(--ei-passed); }
.map-card-badge.failed, .map-card-badge.undefined, .map-card-badge.ambiguous { background: var(--ei-failed); }
.map-card-badge.errored { background: var(--ei-errored); }
.map-card-badge.running { background: var(--ei-running); }
.map-card-badge.pending { background: transparent; color: var(--ei-pending); border: 1px dashed var(--ei-pending); }
.map-card-badge.skipped { background: var(--ei-skipped); }
.map-card-badge.cancelled { background: var(--ei-warning); color: var(--gpt-badge-on-warning); }
.map-card-body {
    flex: 1 1 auto;
    min-width: 0;
}
.map-card-name {
    font-size: 12px;
    font-weight: 500;
    color: var(--ei-fg);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.map-card-sub {
    font-size: 10.5px;
    color: var(--ei-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: 1px;
}
.map-card-dur {
    font-family: var(--ei-mono);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    flex-shrink: 0;
}
.map-card-dur.slowest {
    color: var(--ei-amber);
    font-weight: 600;
}
.map-group { margin-bottom: 14px; }
.map-group:last-child { margin-bottom: 0; }
.map-group-title {
    font-size: 12px;
    font-weight: 600;
    margin-bottom: 7px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}
.map-cell {
    position: relative;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    border: 1px solid var(--ei-hairline-strong);
    cursor: pointer;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10.5px;
    font-weight: 700;
    line-height: 1;
    color: var(--gpt-badge-on-solid);
    transition: transform 110ms var(--ei-ease), filter 110ms var(--ei-ease);
}
.map-cell.slowest::after {
    content: '';
    position: absolute;
    top: -2px;
    right: -2px;
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--ei-amber);
    border: 1.5px solid var(--ei-card);
}
.map-grid-legend {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 8px;
    font-size: 11px;
    color: var(--ei-muted);
}
.map-legend-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 999px;
    background: var(--ei-amber);
    display: inline-block;
}
.map-cell.passed { background: var(--ei-passed); }
.map-cell.failed, .map-cell.undefined, .map-cell.ambiguous { background: var(--ei-failed); }
.map-cell.errored { background: var(--ei-errored); }
.map-cell.running { background: var(--ei-running); }
.map-cell.pending { background: transparent; color: var(--ei-pending); border-style: dashed; }
.map-cell.skipped { background: var(--ei-skipped); }
.map-cell.cancelled { background: var(--ei-warning); color: var(--gpt-badge-on-warning); }
.map-cell.selected { outline: 2px solid var(--ei-focus); outline-offset: 2px; }
.map-cell:hover { transform: translateY(-1px) scale(1.1); filter: brightness(1.08); }

.map-tags-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--ei-hairline);
}
.pagination-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid var(--ei-hairline);
    font-size: 11.5px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
}
.pagination-nav {
    display: inline-flex;
    align-items: center;
    gap: 3px;
}
.page-btn {
    min-width: 26px;
    height: 25px;
    padding: 0 7px;
    border-radius: 7px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--ei-muted);
    font-size: 11.5px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), color 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.page-btn:hover:not(:disabled) {
    background: var(--ei-hover);
    color: var(--ei-fg);
}
.page-btn.active {
    background: color-mix(in srgb, var(--ei-focus) 16%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 48%, transparent);
    color: var(--ei-fg);
    font-weight: 600;
}
.page-btn:disabled {
    opacity: 0.58;
    cursor: not-allowed;
    color: var(--gpt-disabled-fg);
    border-color: var(--gpt-disabled-border);
    border-style: dashed;
}
.page-ellipsis {
    padding: 0 4px;
    color: var(--ei-muted);
    user-select: none;
}
.page-size-select {
    background-color: var(--ei-input-bg);
    color: var(--ei-fg);
    border: 1px solid var(--ei-hairline);
    border-radius: 7px;
    padding: 3px 8px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
}
.page-size-select:hover { border-color: var(--ei-hairline-strong); }

/* Feature Health List */
.feature-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
}
.feature-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px 14px;
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid transparent;
    background: transparent;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.feature-item:hover {
    background: var(--ei-hover);
}
.feature-item.active {
    background: color-mix(in srgb, var(--ei-focus) 12%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 38%, transparent);
}
.feature-item-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: flex-start;
    gap: 9px;
    background: transparent;
    border: none;
    padding: 0;
    text-align: left;
    cursor: pointer;
    color: inherit;
}
.feature-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex-shrink: 0;
    margin-top: 5px;
    background: var(--ei-passed);
}
.feature-dot.has-fail { background: var(--ei-failed); }
.feature-dot.neutral { background: var(--ei-skipped); }
.feature-name-wrap {
    min-width: 0;
    flex: 1 1 auto;
}
.feature-name {
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.3;
    word-break: break-word;
}
.feature-sub {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
}
.feature-metrics {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    flex-shrink: 0;
}
.feature-counts {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
}
.feature-stat-pill {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1.5px 6.5px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
.feature-stat-pill.passed {
    background: color-mix(in srgb, var(--ei-passed) 13%, transparent);
    color: var(--ei-passed);
}
.feature-stat-pill.failed {
    background: color-mix(in srgb, var(--ei-failed) 13%, transparent);
    color: var(--ei-failed);
}
.feature-stat-pill.skipped {
    background: color-mix(in srgb, var(--ei-fg) 7%, transparent);
    color: var(--ei-muted);
}
.feature-rate-wrap {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    white-space: nowrap;
}
.feature-bar {
    width: 68px;
    height: 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 9%, transparent);
    overflow: hidden;
    display: inline-flex;
    flex-shrink: 0;
}
.feature-open-btn {
    padding: 4px 6px;
    border-radius: 7px;
}
@media (max-width: 620px) {
    .feature-item { flex-direction: column; align-items: stretch; }
    .feature-metrics { justify-content: flex-start; padding-left: 16px; }
}

.bar-list { display: flex; flex-direction: column; gap: 3px; }
.bar-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5.5px 8px;
    border-radius: 9px;
    border: 1px solid transparent;
    background: transparent;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.bar-item:hover { background: var(--ei-hover); }
.bar-item.is-top-hot {
    background: color-mix(in srgb, var(--ei-amber) 6%, transparent);
    border-color: color-mix(in srgb, var(--ei-amber) 20%, transparent);
}
.bar-item.is-top-hot:hover {
    background: color-mix(in srgb, var(--ei-amber) 11%, transparent);
}
.bar-row {
    flex: 1 1 auto;
    min-width: 0;
    display: grid;
    grid-template-columns: 20px minmax(100px, 1fr) 92px 44px 50px 12px;
    align-items: center;
    gap: 8px;
    padding: 0;
    border: none;
    background: transparent;
    text-align: left;
    cursor: pointer;
    color: inherit;
}
.bar-rank {
    width: 18px;
    height: 18px;
    border-radius: 5px;
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--ei-muted);
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
}
.bar-item.is-top-hot .bar-rank {
    background: color-mix(in srgb, var(--ei-amber) 18%, transparent);
    color: var(--ei-amber);
}
.bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 500; }
.bar-sub { display: block; font-size: 11px; font-weight: 400; color: var(--ei-muted); overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
.bar-sub-src { font-family: var(--ei-mono); font-size: 10.5px; opacity: 0.85; }
.bar-track { height: 6px; width: 100%; background: color-mix(in srgb, var(--ei-fg) 8.5%, transparent); border-radius: 999px; overflow: hidden; }
.bar-fill { height: 100%; border-radius: 999px; background: var(--ei-running); }
.bar-fill.failed { background: var(--ei-failed); }
.bar-fill.slow { background: var(--ei-amber); }
.bar-val { font-family: var(--ei-mono); font-size: 11.5px; text-align: right; color: var(--ei-muted); font-variant-numeric: tabular-nums; }
.bar-share-col {
    display: flex;
    justify-content: flex-end;
    white-space: nowrap;
}
.bar-val-main {
    font-family: var(--ei-mono);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-fg);
    font-weight: 600;
    text-align: right;
    white-space: nowrap;
}
.bar-val-main.subms {
    color: var(--ei-muted);
    font-weight: 400;
}
.bar-share-pill {
    font-size: 10px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    padding: 0.5px 5.5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-amber) 14%, transparent);
    color: var(--ei-amber);
}
.bar-share-muted {
    font-size: 10.5px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    opacity: 0.7;
}
.bar-chevron {
    color: var(--ei-muted);
    opacity: 0.32;
    display: inline-flex;
    justify-content: flex-end;
    transition: opacity 120ms var(--ei-ease), transform 120ms var(--ei-ease);
}
.bar-item:hover .bar-chevron {
    opacity: 0.9;
    transform: translateX(1.5px);
}
.bar-src-btn {
    flex-shrink: 0;
    padding: 4px 6px;
    border-radius: 7px;
}
@media (max-width: 560px) {
    .bar-row { grid-template-columns: 18px minmax(80px, 1fr) 50px 46px 10px; gap: 6px; }
    .bar-share-col { display: none; }
}
.perf-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 12px;
    margin-top: 10px;
    padding-top: 9px;
    border-top: 1px solid var(--ei-hairline);
    font-size: 11px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
}

.failure-summary-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 11px 13px;
    border-radius: 11px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    margin-bottom: 8px;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.failure-summary-card:last-child { margin-bottom: 0; }
.failure-summary-card:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
}
.failure-card-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: flex-start;
    gap: 11px;
    background: transparent;
    border: none;
    padding: 0;
    text-align: left;
    cursor: pointer;
    color: inherit;
}
.failure-card-badge {
    width: 22px;
    height: 22px;
    border-radius: 6.5px;
    background: color-mix(in srgb, var(--ei-failed) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-failed) 28%, transparent);
    color: var(--ei-failed);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
}
.failure-card-badge.is-error {
    background: color-mix(in srgb, var(--ei-amber) 14%, transparent);
    border-color: color-mix(in srgb, var(--ei-amber) 34%, transparent);
    color: var(--ei-amber);
}
.cause-count-badge {
    min-width: 30px;
    height: 24px;
    padding: 0 7px;
    border-radius: 7px;
    background: color-mix(in srgb, var(--ei-failed) 11%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-failed) 26%, transparent);
    color: var(--ei-failed);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11.5px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
    margin-top: 1px;
}
.cause-count-badge.is-error {
    background: color-mix(in srgb, var(--ei-amber) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-amber) 32%, transparent);
    color: var(--ei-amber);
}
.failure-card-body {
    flex: 1 1 auto;
    min-width: 0;
}
.failure-card-title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
}
.failure-card-meta {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 3px 10px;
    font-size: 11.5px;
    color: var(--ei-muted);
    margin-top: 3px;
}
.failure-card-affected {
    display: flex;
    align-items: baseline;
    gap: 6px;
    margin-top: 2px;
    font-size: 11.5px;
    color: var(--ei-muted);
    opacity: 0.88;
    min-width: 0;
}
.failure-card-affected-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
}
.failure-card-more {
    flex-shrink: 0;
    white-space: nowrap;
    font-weight: 500;
}
.failure-card-step {
    color: var(--ei-fg);
    opacity: 0.88;
}
.failure-err-snippet {
    display: block;
    width: fit-content;
    max-width: 100%;
    margin-top: 6px;
    padding: 5px 10px;
    border-radius: 7px;
    background: var(--ei-code-bg);
    border: 1px solid var(--ei-hairline);
    border-left: 2.5px solid var(--ei-failed);
    font-family: var(--ei-mono);
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--ei-fg);
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.failure-err-snippet.is-error {
    border-left-color: var(--ei-amber);
}
.err-prefix-fail { color: var(--ei-failed); font-weight: 600; }
.err-prefix-error { color: var(--ei-amber); font-weight: 600; }
.failure-card-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    flex-shrink: 0;
}
.failure-card-actions .btn {
    opacity: 0.78;
    transition: opacity 120ms var(--ei-ease), background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.failure-summary-card:hover .failure-card-actions .btn,
.failure-summary-card:focus-within .failure-card-actions .btn {
    opacity: 1;
}
.failure-step-counts {
    font-size: 10.5px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    padding: 1px 6.5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
    border: 1px solid var(--ei-hairline);
}
@media (max-width: 780px) {
    .failure-summary-card { flex-direction: column; align-items: stretch; }
    .failure-card-actions { justify-content: flex-end; padding-left: 33px; }
}

/* Outline Sibling Matrix Strip */
.sibling-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--ei-hairline);
}
.sibling-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 9px;
    border-radius: 7px;
    font-size: 11.5px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    cursor: pointer;
    color: var(--ei-muted);
    transition: background 120ms var(--ei-ease);
}
.sibling-pill:hover { background: var(--ei-hover); color: var(--ei-fg); }
.sibling-pill.active { border-color: var(--ei-focus); color: var(--ei-fg); font-weight: 600; background: color-mix(in srgb, var(--ei-focus) 14%, transparent); }
.sibling-pill.failed, .sibling-pill.errored { border-color: color-mix(in srgb, var(--ei-failed) 42%, transparent); color: var(--ei-failed); }
.sibling-pill.passed { border-color: color-mix(in srgb, var(--ei-passed) 32%, transparent); }

/* Scenario Outline Results Grouped Examples Tables */
.outline-results-card {
    margin-bottom: 12px;
}
.outline-block {
    border: 1px solid var(--ei-hairline);
    border-radius: 10px;
    background: var(--ei-bg);
    overflow: hidden;
    margin-top: 8px;
}
.outline-block:first-of-type { margin-top: 0; }
.outline-block-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 12px;
    background: var(--ei-surface-elevated);
    border-bottom: 1px solid var(--ei-hairline);
    font-size: 12px;
}
.outline-block-title {
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 6px;
}
.outline-block-meta {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--ei-muted);
}
.outline-results-card,
.outline-block {
    min-width: 0;
}
.outline-table-wrap {
    overflow-x: auto;
    max-width: 100%;
    overscroll-behavior-x: contain;
    -webkit-overflow-scrolling: touch;
    border-radius: 8px;
}
.outline-table-wrap:focus-visible {
    outline: 2px solid var(--ei-focus);
    outline-offset: 2px;
}
.outline-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
    table-layout: auto;
}
.outline-table th {
    text-align: left;
    padding: 6px 10px;
    font-size: 11px;
    font-weight: 600;
    color: var(--ei-muted);
    background: color-mix(in srgb, var(--ei-surface-elevated) 55%, transparent);
    border-bottom: 1px solid var(--ei-hairline);
    white-space: nowrap;
}
.outline-table td {
    padding: 6px 10px;
    border-bottom: 1px solid var(--ei-hairline);
    vertical-align: middle;
}
.outline-table tbody tr:last-child td { border-bottom: none; }
.outline-row {
    cursor: pointer;
    transition: background 110ms var(--ei-ease);
}
.outline-row:hover { background: var(--ei-hover); }
.outline-row.is-failed {
    background: color-mix(in srgb, var(--ei-failed) 4.5%, transparent);
}
.outline-row.is-failed:hover {
    background: color-mix(in srgb, var(--ei-failed) 9%, transparent);
}
.outline-row.selected,
.outline-row.selected.is-failed {
    background: color-mix(in srgb, var(--ei-focus) 12%, transparent);
    box-shadow: inset 3px 0 0 var(--ei-focus);
}
.outline-row:focus-visible {
    outline: 2px solid var(--ei-focus);
    outline-offset: -2px;
}
.outline-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 10px;
}
.outline-toolbar-left, .outline-toolbar-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
.outline-row-idx-btn {
    border: none;
    background: transparent;
    color: var(--ei-muted);
    font-family: var(--ei-mono);
    font-size: 11px;
    padding: 2px 4px;
    cursor: pointer;
}
.outline-row.selected .outline-row-idx-btn { color: var(--ei-fg); font-weight: 600; }
.outline-cell-val {
    display: inline-block;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    vertical-align: bottom;
    font-family: var(--ei-mono);
    font-size: 11.5px;
}
.app-shell.layout-medium .outline-cell-val { max-width: 150px; }
.app-shell.layout-compact .outline-cell-val { max-width: 96px; }
.app-shell.layout-compact .outline-table th,
.app-shell.layout-compact .outline-table td { padding: 4px 6px; font-size: 11px; }
.outline-table th.outline-col-dur,
.outline-table th.outline-col-actions {
    text-align: right;
}
.outline-dur {
    font-family: var(--ei-mono);
    font-size: 11.5px;
    color: var(--ei-muted);
    white-space: nowrap;
    text-align: right;
    font-variant-numeric: tabular-nums;
}
.outline-dur.is-slow {
    color: var(--ei-amber);
    font-weight: 600;
}
.outline-actions-cell {
    text-align: right;
    white-space: nowrap;
}
.outline-row-actions {
    display: inline-flex;
    align-items: center;
    justify-content: flex-end;
    gap: 4px;
    white-space: nowrap;
}
.outline-block-line-btn {
    margin-left: 4px;
}
.outline-param-insights {
    margin: 0 0 10px 0;
    padding: 8px 10px;
    border: 1px solid var(--ei-hairline);
    border-radius: 8px;
    background: var(--ei-surface-2);
    min-width: 0;
}
.outline-param-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
.outline-param-title {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--ei-fg);
}
.outline-param-group-label {
    font-size: 11px;
    color: var(--ei-muted);
    margin-left: 4px;
}
.outline-param-select {
    min-width: 104px;
    max-width: 200px;
}
.outline-param-notice {
    margin-top: 4px;
    font-size: 11px;
    color: var(--ei-muted);
    line-height: 1.4;
}
.outline-param-grid {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 8px;
}
.outline-param-chip {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 152px;
    max-width: 240px;
    padding: 7px 10px;
    border: 1px solid var(--ei-hairline);
    border-radius: 8px;
    background: var(--ei-bg);
    color: var(--ei-fg);
    font-size: 11.5px;
    text-align: left;
    cursor: pointer;
    transition: background 110ms var(--ei-ease), border-color 110ms var(--ei-ease);
}
.outline-param-chip:hover {
    background: var(--ei-hover);
}
.outline-param-chip:focus-visible {
    outline: 2px solid var(--ei-focus);
    outline-offset: 2px;
}
.outline-param-chip.has-failures {
    border-color: color-mix(in srgb, var(--ei-failed) 42%, var(--ei-hairline));
    background: color-mix(in srgb, var(--ei-failed) 3.5%, var(--ei-bg));
}
.outline-param-chip.has-failures:hover {
    background: color-mix(in srgb, var(--ei-failed) 8%, var(--ei-bg));
}
.outline-param-chip.active {
    border-color: var(--ei-focus);
    background: color-mix(in srgb, var(--ei-focus) 14%, var(--ei-bg));
}
.outline-param-card-top {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 10px;
    min-width: 0;
}
.outline-param-val {
    font-family: var(--ei-mono);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
}
.outline-param-bar {
    display: flex;
    width: 100%;
    height: 3.5px;
    border-radius: 999px;
    overflow: hidden;
    background: color-mix(in srgb, var(--ei-fg) 10%, transparent);
}
.outline-param-bar-seg { height: 100%; }
.outline-param-bar-seg.passed { background: var(--ei-passed); }
.outline-param-bar-seg.failed { background: var(--ei-failed); }
.outline-param-card-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 10.5px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
}
.outline-param-n {
    font-size: 10.5px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
.outline-param-counts {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    flex-shrink: 0;
}
.param-stat.passed { color: var(--ei-passed); font-weight: 500; }
.param-stat.failed { color: var(--ei-failed); font-weight: 600; }
.param-stat.skipped { color: var(--ei-muted); }
.outline-param-more {
    flex-direction: row;
    align-items: center;
    justify-content: center;
    min-width: auto;
    color: var(--ei-muted);
    border-style: dashed;
}
@media (forced-colors: active) {
    .outline-param-chip.active {
        border: 2px solid Highlight;
    }
}

.kw { font-weight: 600; color: var(--ei-purple); margin-right: 4px; }

/* Timeline Waterfall with Quarter Gridlines */
.timeline-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
}
.scenario-select {
    border-radius: 8px;
    padding: 5px 28px 5px 10px;
    min-width: 0;
    max-width: 100%;
    flex: 1 1 200px;
    font-size: 12.5px;
}
.timeline-axis {
    display: grid;
    grid-template-columns: minmax(220px, 42%) minmax(0, 1fr) 112px;
    gap: 10px;
    align-items: center;
    padding: 0 8px 6px;
    border-left: 1px solid transparent;
    border-right: 1px solid transparent;
    border-bottom: 1px solid var(--ei-hairline);
    margin-bottom: 6px;
}
.timeline-axis-ticks {
    grid-column: 2;
    display: flex;
    justify-content: space-between;
    font-family: var(--ei-mono);
    font-size: 10.5px;
    color: var(--ei-muted);
    min-width: 0;
}
.waterfall-row {
    display: grid;
    grid-template-columns: minmax(220px, 42%) minmax(0, 1fr) 112px;
    align-items: center;
    gap: 10px;
    padding: 6.5px 8px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    width: 100%;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.waterfall-row:hover { background: var(--ei-hover); }
.waterfall-row.selected {
    background: color-mix(in srgb, var(--ei-focus) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 48%, transparent);
}
.waterfall-step-label {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 12.5px;
    min-width: 0;
}
.waterfall-step-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    flex: 0 1 auto;
}
.waterfall-track {
    position: relative;
    height: 16px;
    border-radius: 5px;
    overflow: hidden;
    background-color: color-mix(in srgb, var(--ei-fg) 5.5%, transparent);
    background-image: linear-gradient(
        to right,
        transparent 24.8%,
        color-mix(in srgb, var(--ei-fg) 8%, transparent) 25%,
        transparent 25.2%,
        transparent 49.8%,
        color-mix(in srgb, var(--ei-fg) 8%, transparent) 50%,
        transparent 50.2%,
        transparent 74.8%,
        color-mix(in srgb, var(--ei-fg) 8%, transparent) 75%,
        transparent 75.2%
    );
}
.waterfall-bar {
    position: absolute;
    top: 3px;
    bottom: 3px;
    min-width: 5px;
    border-radius: 999px;
}
.waterfall-bar.is-instant {
    min-width: 4px;
    width: 4px;
    opacity: 0.5;
}
.timeline-hint {
    font-size: 11.5px;
    color: var(--ei-muted);
    margin: -6px 0 10px;
}
.timeline-pos-count {
    font-size: 11.5px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
.waterfall-bar.passed { background: var(--ei-passed); }
.waterfall-bar.failed, .waterfall-bar.undefined, .waterfall-bar.ambiguous { background: var(--ei-failed); }
.waterfall-bar.errored { background: var(--ei-errored); }
.waterfall-bar.running { background: var(--ei-running); }
.waterfall-bar.skipped, .waterfall-bar.pending, .waterfall-bar.cancelled { background: var(--ei-skipped); opacity: 0.65; }
.slow-tag {
    font-size: 9.5px;
    padding: 1px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-amber) 18%, transparent);
    color: var(--ei-amber);
    font-weight: 600;
    flex-shrink: 0;
    white-space: nowrap;
}

.detail-kv {
    display: grid;
    grid-template-columns: 120px minmax(0, 1fr);
    gap: 7px 12px;
    font-size: 12.5px;
    margin-bottom: 10px;
}
.detail-kv > * {
    min-width: 0;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.detail-k { color: var(--ei-muted); font-size: 12px; }
.link-btn {
    background: none;
    border: none;
    padding: 0;
    color: var(--ei-link);
    cursor: pointer;
    text-decoration: none;
    font-size: inherit;
    text-align: left;
    overflow-wrap: anywhere;
    word-break: break-word;
    max-width: 100%;
}
.link-btn:hover { text-decoration: underline; }

/* Failures Master-Detail & Vertical Connected Step Trail */
.failures-top-bar {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px 14px;
    margin-bottom: 12px;
}
.cluster-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    flex: 1 1 auto;
    min-width: 0;
}
.failures-top-actions {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 6px;
}
.cluster-count {
    font-weight: 700;
    color: var(--ei-failed);
    font-variant-numeric: tabular-nums;
}
.chip.active .cluster-count { color: inherit; }
.cluster-divider {
    display: inline-block;
    width: 1px;
    height: 18px;
    background: var(--ei-hairline-strong);
    margin: 0 3px;
    align-self: center;
}
@media (max-width: 720px) {
    .failures-top-bar { flex-direction: column; align-items: stretch; }
    .failures-top-actions { justify-content: flex-end; }
}
.failures-layout {
    display: grid;
    grid-template-columns: minmax(min(100%, 250px), 320px) minmax(0, 1fr);
    gap: 14px;
    align-items: start;
}
@media (min-width: 761px) {
    .failures-layout > aside {
        position: sticky;
        top: 0;
    }
}
@media (max-width: 760px) {
    .failures-layout { grid-template-columns: minmax(0, 1fr); }
    .failures-layout > * { min-width: 0; }
    .timeline-axis { grid-template-columns: minmax(0, 1fr); }
    .timeline-axis-ticks { grid-column: 1; }
    .waterfall-row { grid-template-columns: minmax(0, 1fr) 96px; }
    .waterfall-track { grid-column: 1 / -1; }
}
.failure-list { display: flex; flex-direction: column; gap: 5px; max-height: 580px; overflow-y: auto; }
.failure-nav-item {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    text-align: left;
    cursor: pointer;
    width: 100%;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.failure-nav-item:hover { background: var(--ei-hover); }
.failure-nav-item.selected {
    background: color-mix(in srgb, var(--ei-focus) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 52%, transparent);
}
.failure-nav-badge {
    width: 20px;
    height: 20px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--ei-failed) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-failed) 34%, transparent);
    color: var(--ei-failed);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10.5px;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
}
.failure-nav-body {
    flex: 1 1 auto;
    min-width: 0;
}
.failure-nav-title {
    font-weight: 600;
    font-size: 12px;
    line-height: 1.3;
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
}
.failure-nav-meta {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.failure-nav-err {
    font-family: var(--ei-mono);
    font-size: 10.5px;
    color: var(--ei-failed);
    margin-top: 3px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.failure-detail-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px 14px;
    margin-bottom: 12px;
}
.failure-detail-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
.failure-shared-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 12px;
    margin-bottom: 12px;
    border-radius: 9px;
    border: 1px solid var(--ei-hairline-strong);
    background: var(--ei-surface);
    font-size: 12px;
}
.failure-error-callout {
    margin-top: 10px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--ei-failed) 28%, transparent);
    border-left: 3.5px solid var(--ei-failed);
    background: color-mix(in srgb, var(--ei-failed) 5.5%, var(--ei-bg));
    overflow: hidden;
}
.failure-error-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 13px;
    border-bottom: 1px solid color-mix(in srgb, var(--ei-failed) 16%, transparent);
    background: color-mix(in srgb, var(--ei-failed) 7%, transparent);
}
.failure-error-headline {
    font-family: var(--ei-mono);
    font-size: 12px;
    font-weight: 600;
    color: var(--ei-failed);
    line-height: 1.45;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.failure-error-pre {
    font-family: var(--ei-mono);
    font-size: 11.5px;
    line-height: 1.5;
    padding: 10px 13px;
    margin: 0;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 260px;
    overflow-y: auto;
    color: var(--ei-fg);
}
.assertion-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr));
    gap: 10px;
    margin: 10px 0;
}
.assertion-box {
    border: 1px solid var(--ei-hairline);
    border-radius: 10px;
    padding: 10px 13px;
    background: var(--ei-code-bg);
    min-width: 0;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.assertion-box.expected { border-top: 3px solid var(--ei-passed); }
.assertion-box.actual { border-top: 3px solid var(--ei-failed); }
.code-block {
    font-family: var(--ei-mono);
    font-size: 12px;
    background: var(--ei-code-bg);
    border: 1px solid var(--ei-hairline);
    border-radius: 9px;
    padding: 11px 13px;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 290px;
    overflow-y: auto;
    margin: 6px 0 0;
}
.step-trail {
    position: relative;
    padding-left: 18px;
}
.step-trail::before {
    content: '';
    position: absolute;
    left: 6px;
    top: 12px;
    bottom: 12px;
    width: 1.5px;
    background: var(--ei-hairline-strong);
}
.step-seq-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6.5px 10px;
    border-radius: 8px;
    font-size: 12.5px;
    margin-bottom: 5px;
    background: var(--ei-bg);
    border: 1px solid transparent;
    width: 100%;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease);
}
.step-seq-row::before {
    content: '';
    position: absolute;
    left: -15.5px;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--ei-skipped);
    border: 2px solid var(--ei-card);
}
.step-seq-row.passed::before { background: var(--ei-passed); }
.step-seq-row.failed::before, .step-seq-row.errored::before, .step-seq-row.undefined::before, .step-seq-row.ambiguous::before { background: var(--ei-failed); }
.step-seq-row:hover { background: var(--ei-hover); }
.step-seq-row.failed, .step-seq-row.errored, .step-seq-row.undefined, .step-seq-row.ambiguous {
    border-color: color-mix(in srgb, var(--ei-failed) 42%, transparent);
    background: color-mix(in srgb, var(--ei-failed) 11%, var(--ei-bg));
    font-weight: 600;
}
.step-seq-row.skipped { opacity: 0.6; }

/* Output drawer */
.output-drawer {
    flex: 0 0 auto;
    border-top: 1px solid var(--ei-hairline);
    background: var(--ei-surface);
    display: flex;
    flex-direction: column;
    max-height: 36vh;
    min-height: 155px;
}
.output-drawer-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 18px;
    border-bottom: 1px solid var(--ei-hairline);
}
.output-pre {
    flex: 1 1 auto;
    margin: 0;
    padding: 12px 18px;
    overflow: auto;
    font-family: var(--ei-mono);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    background: var(--ei-bg);
}

.timeline-empty-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
}
.timeline-empty-banner {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 10px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
}
.timeline-empty-icon {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    font-weight: 700;
    flex-shrink: 0;
    background: color-mix(in srgb, var(--ei-fg) 8%, transparent);
    color: var(--ei-muted);
}
.timeline-empty-icon.skipped { background: color-mix(in srgb, var(--ei-skipped) 18%, transparent); color: var(--ei-muted); }
.timeline-empty-icon.cancelled { background: color-mix(in srgb, var(--ei-warning) 18%, transparent); color: var(--ei-warning); }
.timeline-empty-icon.errored, .timeline-empty-icon.failed { background: color-mix(in srgb, var(--ei-failed) 15%, transparent); color: var(--ei-failed); }
.skip-reason-box {
    margin-top: 6px;
    padding: 6px 10px;
    border-radius: 7px;
    background: color-mix(in srgb, var(--ei-fg) 5.5%, transparent);
    border: 1px solid var(--ei-hairline);
    font-family: var(--ei-mono);
    font-size: 11.5px;
    color: var(--ei-fg);
    white-space: pre-wrap;
    word-break: break-word;
}

.empty-state {
    max-width: 500px;
    margin: 64px auto;
    text-align: center;
    padding: 32px 28px;
    border: 1px solid var(--ei-hairline);
    border-radius: var(--ei-radius-lg);
    background: var(--ei-card);
}
.empty-state h2 { margin: 14px 0 8px; font-size: 18px; letter-spacing: -0.025em; }
.empty-state p { margin: 0 0 18px; color: var(--ei-muted); font-size: 13px; }

button.insight-tile {
    width: 100%;
    text-align: left;
    font: inherit;
    color: inherit;
    cursor: pointer;
}
.outline-search-wrap {
    min-width: 210px;
    max-width: 300px;
}
.output-drawer-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
}
.output-filter-input {
    flex: 1 1 120px;
    min-width: 0;
    max-width: 210px;
    padding: 3px 8px;
}

/* High-contrast & narrow-panel adaptations */
body.vscode-high-contrast .unified-bar,
body.vscode-high-contrast-light .unified-bar,
body.vscode-high-contrast .section-card,
body.vscode-high-contrast-light .section-card,
body.vscode-high-contrast .hero-card,
body.vscode-high-contrast-light .hero-card,
body.vscode-high-contrast .insight-tile,
body.vscode-high-contrast-light .insight-tile,
body.vscode-high-contrast .segmented-control,
body.vscode-high-contrast-light .segmented-control,
body.vscode-high-contrast .run-picker-trigger,
body.vscode-high-contrast-light .run-picker-trigger,
body.vscode-high-contrast .run-picker-menu,
body.vscode-high-contrast-light .run-picker-menu,
body.vscode-high-contrast .map-popover,
body.vscode-high-contrast-light .map-popover,
body.vscode-high-contrast .map-cell,
body.vscode-high-contrast-light .map-cell,
body.vscode-high-contrast .meta-pill,
body.vscode-high-contrast-light .meta-pill,
body.vscode-high-contrast .banner,
body.vscode-high-contrast-light .banner,
body.vscode-high-contrast .btn,
body.vscode-high-contrast-light .btn {
    border-color: var(--vscode-contrastBorder, currentColor);
    box-shadow: none;
}
body.vscode-high-contrast .map-popover,
body.vscode-high-contrast-light .map-popover {
    background: var(--vscode-editor-background);
}
body.vscode-high-contrast .progress-track,
body.vscode-high-contrast-light .progress-track {
    border: 1px solid var(--vscode-contrastBorder, currentColor);
}
body.vscode-high-contrast .section-info-btn:focus-visible,
body.vscode-high-contrast-light .section-info-btn:focus-visible,
body.vscode-high-contrast .section-info-btn[aria-expanded="true"],
body.vscode-high-contrast-light .section-info-btn[aria-expanded="true"] {
    outline: 2px solid var(--vscode-focusBorder, var(--vscode-contrastBorder, currentColor));
    outline-offset: 2px;
    color: var(--ei-fg);
}

body.vscode-high-contrast .btn:disabled,
body.vscode-high-contrast-light .btn:disabled,
body.vscode-high-contrast .chip:disabled,
body.vscode-high-contrast-light .chip:disabled,
body.vscode-high-contrast .page-btn:disabled,
body.vscode-high-contrast-light .page-btn:disabled {
    opacity: 1;
    color: var(--gpt-disabled-fg);
    border-color: var(--gpt-disabled-border);
    border-style: dashed;
    background: var(--vscode-editor-background);
}

body.vscode-high-contrast .map-cell.skipped,
body.vscode-high-contrast-light .map-cell.skipped,
body.vscode-high-contrast .map-cell.not_executed,
body.vscode-high-contrast-light .map-cell.not_executed,
body.vscode-high-contrast .map-cell.cancelled,
body.vscode-high-contrast-light .map-cell.cancelled,
body.vscode-high-contrast .meta-pill.status-cancelled,
body.vscode-high-contrast-light .meta-pill.status-cancelled {
    border-style: dashed;
}

body.vscode-high-contrast .map-cell.pending,
body.vscode-high-contrast-light .map-cell.pending,
body.vscode-high-contrast .map-cell.unknown,
body.vscode-high-contrast-light .map-cell.unknown,
body.vscode-high-contrast .meta-pill.status-unknown,
body.vscode-high-contrast-light .meta-pill.status-unknown {
    border-style: dotted;
}

@media (max-width: 480px) {
    .insights-bento {
        grid-template-columns: 1fr;
    }
    .insights-bento > *,
    .detail-kv > * {
        min-width: 0;
    }
    .detail-kv {
        grid-template-columns: 1fr;
        gap: 4px;
    }
    .search-wrap {
        min-width: 0;
        max-width: 100%;
        width: 100%;
    }
    .outline-search-wrap {
        min-width: 0;
        max-width: 100%;
        width: 100%;
    }
    .output-drawer-header {
        padding: 7px 10px;
    }
    .hero-title {
        overflow-wrap: anywhere;
        word-break: break-word;
    }
}

@media (max-width: 420px) {
    .bar-row {
        grid-template-columns: 18px minmax(0, 1fr) 44px 10px;
        gap: 5px;
    }
    .bar-track {
        display: none;
    }
    .unified-bar {
        padding: 8px 10px;
        gap: 6px 8px;
    }
    .bar-left,
    .bar-center,
    .bar-right {
        max-width: 100%;
    }
    .run-picker-wrap {
        flex: 1 1 100%;
        max-width: 100%;
    }
    .run-picker-trigger {
        min-width: 0;
    }
    .main-content {
        padding: 10px 10px 20px;
    }
    .section-card,
    .hero-card {
        padding: 12px;
        min-width: 0;
    }
}

@media (forced-colors: active) {
    .map-cell, .meta-pill, .banner, .btn, .section-card, .insight-tile, .hero-card, .segmented-control, .run-picker-trigger, .run-dot, .progress-track {
        border: 1px solid CanvasText;
    }
    .section-info-btn:focus-visible, .section-info-btn[aria-expanded="true"] {
        outline: 2px solid Highlight;
        outline-offset: 2px;
    }
    .btn:disabled, .chip:disabled, .page-btn:disabled {
        opacity: 1;
        color: GrayText;
        border: 1px dashed GrayText;
    }
}`;
}
