/**
 * Shared VS Code theme-native visual tokens and base primitives reused across
 * extension webviews (Project Health Dashboard and Execution Inspector).
 *
 * Pure CSS string helpers with zero `vscode` runtime imports, zero external assets,
 * and full adaptation across Dark, Light, High Contrast Dark, High Contrast Light,
 * forced-colors, and reduced-motion user preferences.
 */

export const SHARED_THEME_TOKEN_NAMES = [
    '--gpt-bg',
    '--gpt-surface',
    '--gpt-card',
    '--gpt-card-hover',
    '--gpt-code-bg',
    '--gpt-fg',
    '--gpt-muted',
    '--gpt-border',
    '--gpt-border-strong',
    '--gpt-hover',
    '--gpt-active',
    '--gpt-focus',
    '--gpt-link',
    '--gpt-btn-bg',
    '--gpt-btn-fg',
    '--gpt-btn-hover',
    '--gpt-btn2-bg',
    '--gpt-btn2-fg',
    '--gpt-btn2-hover',
    '--gpt-input-bg',
    '--gpt-input-fg',
    '--gpt-input-border',
    '--gpt-status-passed',
    '--gpt-status-failed',
    '--gpt-status-errored',
    '--gpt-status-warning',
    '--gpt-status-info',
    '--gpt-status-running',
    '--gpt-status-skipped',
    '--gpt-status-pending',
    '--gpt-status-purple',
    '--gpt-badge-on-solid',
    '--gpt-badge-on-warning',
    '--gpt-font-family',
    '--gpt-font-mono',
    '--gpt-font-size',
    '--gpt-line-height',
    '--gpt-radius-sm',
    '--gpt-radius-md',
    '--gpt-radius-lg',
    '--gpt-radius-xl',
    '--gpt-space-1',
    '--gpt-space-2',
    '--gpt-space-3',
    '--gpt-space-4',
    '--gpt-space-5',
    '--gpt-space-6',
    '--gpt-shadow-sm',
    '--gpt-shadow-lg',
    '--gpt-ease'
] as const;

export type SharedThemeTokenName = typeof SHARED_THEME_TOKEN_NAMES[number];

/**
 * Returns the shared theme-native CSS tokens, theme-kind overrides (dark, light,
 * high-contrast dark, high-contrast light), accessibility preferences, and base
 * interactive primitives shared by both extension webviews.
 */
export function getSharedWebviewThemeStyles(): string {
    return `:root {
    /* Surfaces & borders (100% derived from VS Code theme variables) */
    --gpt-bg: var(--vscode-editor-background);
    --gpt-surface: color-mix(in srgb, var(--vscode-sideBar-background, var(--vscode-editorWidget-background, var(--vscode-editor-background))) 78%, var(--vscode-editor-background));
    --gpt-card: color-mix(in srgb, var(--vscode-foreground) 3%, var(--vscode-editor-background));
    --gpt-card-hover: color-mix(in srgb, var(--vscode-foreground) 5.5%, var(--vscode-editor-background));
    --gpt-code-bg: color-mix(in srgb, var(--vscode-foreground) 4.5%, var(--vscode-editor-background));
    --gpt-fg: var(--vscode-foreground);
    --gpt-muted: var(--vscode-descriptionForeground, var(--vscode-foreground));
    --gpt-border: color-mix(in srgb, var(--vscode-foreground) 12%, transparent);
    --gpt-border-strong: color-mix(in srgb, var(--vscode-foreground) 20%, transparent);
    --gpt-hover: color-mix(in srgb, var(--vscode-foreground) 6.5%, transparent);
    --gpt-active: var(--vscode-list-activeSelectionBackground, color-mix(in srgb, var(--vscode-focusBorder, currentColor) 20%, transparent));
    --gpt-shadow-sm: 0 2px 10px color-mix(in srgb, var(--vscode-widget-shadow, #000000) 20%, transparent);
    --gpt-shadow-lg: 0 10px 30px color-mix(in srgb, var(--vscode-widget-shadow, #000000) 32%, transparent);

    /* Interactive controls */
    --gpt-focus: var(--vscode-focusBorder, var(--vscode-textLink-foreground));
    --gpt-link: var(--vscode-textLink-foreground, var(--vscode-focusBorder));
    --gpt-btn-bg: var(--vscode-button-background);
    --gpt-btn-fg: var(--vscode-button-foreground);
    --gpt-btn-hover: var(--vscode-button-hoverBackground, var(--vscode-button-background));
    --gpt-btn2-bg: color-mix(in srgb, var(--vscode-foreground) 6.5%, transparent);
    --gpt-btn2-fg: var(--vscode-foreground);
    --gpt-btn2-hover: color-mix(in srgb, var(--vscode-foreground) 11.5%, transparent);
    --gpt-input-bg: color-mix(in srgb, var(--vscode-input-background, var(--vscode-editor-background)) 88%, transparent);
    --gpt-input-fg: var(--vscode-input-foreground, var(--vscode-foreground));
    --gpt-input-border: var(--vscode-input-border, var(--gpt-border-strong));

    /* Semantic statuses (aligned with VS Code Testing, Diagnostics & Charts tokens) */
    --gpt-status-passed: var(--vscode-testing-iconPassed, var(--vscode-charts-green, #2da44e));
    --gpt-status-failed: var(--vscode-testing-iconFailed, var(--vscode-errorForeground, #cf222e));
    --gpt-status-errored: var(--vscode-testing-iconErrored, var(--vscode-charts-orange, #d97706));
    --gpt-status-warning: var(--vscode-editorWarning-foreground, var(--vscode-charts-yellow, #bf8700));
    --gpt-status-info: var(--vscode-editorInfo-foreground, var(--vscode-charts-blue, #0969da));
    --gpt-status-running: var(--vscode-charts-blue, var(--vscode-textLink-foreground, #0969da));
    --gpt-status-skipped: var(--vscode-testing-iconSkipped, var(--vscode-descriptionForeground));
    --gpt-status-pending: var(--vscode-descriptionForeground, var(--vscode-foreground));
    --gpt-status-purple: var(--vscode-charts-purple, #8250df);
    --gpt-badge-on-solid: var(--vscode-button-foreground, #ffffff);
    --gpt-badge-on-warning: var(--vscode-editor-background, #111111);

    /* Typography, spacing & radii */
    --gpt-font-family: var(--vscode-font-family, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    --gpt-font-mono: var(--vscode-editor-font-family, 'SF Mono', Consolas, 'Courier New', monospace);
    --gpt-font-size: var(--vscode-font-size, 13px);
    --gpt-line-height: 1.45;
    --gpt-space-1: 4px;
    --gpt-space-2: 8px;
    --gpt-space-3: 12px;
    --gpt-space-4: 16px;
    --gpt-space-5: 24px;
    --gpt-space-6: 32px;
    --gpt-radius-sm: 7px;
    --gpt-radius-md: 12px;
    --gpt-radius-lg: 16px;
    --gpt-radius-xl: 20px;
    --gpt-ease: cubic-bezier(0.22, 1, 0.36, 1);
}

/* Light theme calibration */
body.vscode-light {
    --gpt-surface: color-mix(in srgb, var(--vscode-sideBar-background, var(--vscode-editorWidget-background, var(--vscode-editor-background))) 88%, var(--vscode-editor-background));
    --gpt-card: color-mix(in srgb, var(--vscode-foreground) 2.5%, var(--vscode-editor-background));
    --gpt-card-hover: color-mix(in srgb, var(--vscode-foreground) 5%, var(--vscode-editor-background));
    --gpt-border: color-mix(in srgb, var(--vscode-foreground) 14%, transparent);
    --gpt-border-strong: color-mix(in srgb, var(--vscode-foreground) 24%, transparent);
    --gpt-shadow-sm: 0 2px 8px color-mix(in srgb, var(--vscode-widget-shadow, #000000) 10%, transparent);
    --gpt-shadow-lg: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, #000000) 16%, transparent);
    --gpt-badge-on-warning: var(--vscode-foreground, #111111);
}

/* High-contrast themes (Dark HC & Light HC) */
body.vscode-high-contrast,
body.vscode-high-contrast-light {
    --gpt-surface: var(--vscode-editor-background);
    --gpt-card: var(--vscode-editor-background);
    --gpt-card-hover: var(--vscode-list-hoverBackground, var(--vscode-editor-background));
    --gpt-code-bg: var(--vscode-editor-background);
    --gpt-border: var(--vscode-contrastBorder, currentColor);
    --gpt-border-strong: var(--vscode-contrastBorder, currentColor);
    --gpt-input-border: var(--vscode-contrastBorder, currentColor);
    --gpt-focus: var(--vscode-contrastActiveBorder, var(--vscode-focusBorder, currentColor));
    --gpt-shadow-sm: none;
    --gpt-shadow-lg: none;
    --gpt-badge-on-solid: var(--vscode-editor-background);
    --gpt-badge-on-warning: var(--vscode-editor-background);
}

body.vscode-high-contrast *,
body.vscode-high-contrast-light * {
    backdrop-filter: none !important;
    -webkit-backdrop-filter: none !important;
}

body.vscode-high-contrast .gpt-surface-border,
body.vscode-high-contrast-light .gpt-surface-border,
body.vscode-high-contrast .gpt-status-badge,
body.vscode-high-contrast-light .gpt-status-badge {
    border: 1px solid var(--vscode-contrastBorder, currentColor);
}

/* Shared base primitives */
* { box-sizing: border-box; }
a:focus-visible,
button:focus-visible,
select:focus-visible,
input:focus-visible,
summary:focus-visible,
[tabindex]:focus-visible {
    outline: 2px solid var(--gpt-focus);
    outline-offset: 2px;
}

.gpt-status-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 10px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.2px;
    border: 1px solid var(--gpt-border);
}
.gpt-status-passed {
    background: color-mix(in srgb, var(--gpt-status-passed) 14%, transparent);
    color: var(--gpt-status-passed);
    border-color: color-mix(in srgb, var(--gpt-status-passed) 32%, transparent);
}
.gpt-status-failed {
    background: color-mix(in srgb, var(--gpt-status-failed) 14%, transparent);
    color: var(--gpt-status-failed);
    border-color: color-mix(in srgb, var(--gpt-status-failed) 32%, transparent);
}
.gpt-status-warning {
    background: color-mix(in srgb, var(--gpt-status-warning) 16%, transparent);
    color: var(--gpt-status-warning);
    border-color: color-mix(in srgb, var(--gpt-status-warning) 36%, transparent);
}
.gpt-status-info {
    background: color-mix(in srgb, var(--gpt-status-info) 14%, transparent);
    color: var(--gpt-status-info);
    border-color: color-mix(in srgb, var(--gpt-status-info) 32%, transparent);
}

@media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
        transition: none !important;
        animation: none !important;
        scroll-behavior: auto !important;
    }
}

@media (forced-colors: active) {
    :root {
        --gpt-border: CanvasText;
        --gpt-border-strong: CanvasText;
        --gpt-focus: Highlight;
        --gpt-shadow-sm: none;
        --gpt-shadow-lg: none;
    }
    .gpt-status-badge,
    button,
    input,
    select {
        border: 1px solid CanvasText;
    }
}`;
}

/**
 * Returns compact theme-native styles for lightweight loading and error fallback views
 * (CSP-compliant inside `<style nonce="...">`, zero inline style attributes).
 */
export function getSharedStatusStateStyles(): string {
    return `${getSharedWebviewThemeStyles()}
html, body {
    margin: 0;
    padding: 0;
    min-height: 100%;
    background: var(--gpt-bg);
    color: var(--gpt-fg);
    font-family: var(--gpt-font-family);
    font-size: var(--gpt-font-size);
    line-height: var(--gpt-line-height);
}
.gpt-state-shell {
    max-width: 720px;
    margin: var(--gpt-space-6) auto;
    padding: var(--gpt-space-5);
    border-radius: var(--gpt-radius-lg);
    border: 1px solid var(--gpt-border);
    background: var(--gpt-card);
}
.gpt-state-shell h1,
.gpt-state-shell h2 {
    margin: 0 0 var(--gpt-space-2) 0;
    font-size: 1.25rem;
    font-weight: 600;
    color: var(--gpt-fg);
}
.gpt-state-shell p {
    margin: 0;
    color: var(--gpt-muted);
}
.gpt-state-error-pre {
    margin: var(--gpt-space-3) 0 0 0;
    padding: var(--gpt-space-3);
    border-radius: var(--gpt-radius-sm);
    border: 1px solid color-mix(in srgb, var(--gpt-status-failed) 35%, var(--gpt-border));
    background: var(--gpt-code-bg);
    color: var(--gpt-fg);
    font-family: var(--gpt-font-mono);
    font-size: 12px;
    white-space: pre-wrap;
    word-break: break-word;
    overflow-x: auto;
}
@media (max-width: 480px) {
    .gpt-state-shell {
        margin: var(--gpt-space-3);
        padding: var(--gpt-space-4);
    }
}`;
}
