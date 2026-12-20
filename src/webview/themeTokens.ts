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
    '--gpt-disabled-fg',
    '--gpt-disabled-border',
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
    --gpt-disabled-fg: var(--vscode-disabledForeground, var(--vscode-descriptionForeground, var(--vscode-foreground)));
    --gpt-disabled-border: color-mix(in srgb, var(--gpt-disabled-fg) 42%, transparent);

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
    --gpt-disabled-fg: var(--vscode-disabledForeground, GrayText);
    --gpt-disabled-border: var(--vscode-contrastBorder, GrayText);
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
.gpt-sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    padding: 0;
    margin: -1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
    white-space: nowrap;
    border: 0;
}
.gpt-skip-link {
    position: fixed;
    top: 8px;
    left: 8px;
    z-index: 10000;
    padding: 8px 14px;
    border-radius: var(--gpt-radius-sm);
    background: var(--gpt-btn-bg);
    color: var(--gpt-btn-fg);
    border: 2px solid var(--gpt-focus);
    font-weight: 600;
    font-size: 12.5px;
    text-decoration: none;
    transform: translateY(-200%);
}
.gpt-skip-link:focus,
.gpt-skip-link:focus-visible {
    transform: translateY(0);
    outline: 2px solid var(--gpt-focus);
    outline-offset: 2px;
}
a:focus-visible,
button:focus-visible,
select:focus-visible,
input:focus-visible,
summary:focus-visible,
[tabindex]:focus-visible {
    outline: 2px solid var(--gpt-focus);
    outline-offset: 2px;
}

button:disabled,
select:disabled,
input:disabled,
[aria-disabled="true"] {
    cursor: not-allowed;
    color: var(--gpt-disabled-fg);
    border-color: var(--gpt-disabled-border);
    border-style: dashed;
    opacity: 0.68;
}

body.vscode-high-contrast button:disabled,
body.vscode-high-contrast select:disabled,
body.vscode-high-contrast input:disabled,
body.vscode-high-contrast [aria-disabled="true"],
body.vscode-high-contrast-light button:disabled,
body.vscode-high-contrast-light select:disabled,
body.vscode-high-contrast-light input:disabled,
body.vscode-high-contrast-light [aria-disabled="true"] {
    opacity: 1;
    color: var(--gpt-disabled-fg);
    border: 1px dashed var(--gpt-disabled-border);
    background: var(--vscode-editor-background);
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
        --gpt-disabled-fg: GrayText;
        --gpt-disabled-border: GrayText;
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
    button:disabled,
    input:disabled,
    select:disabled,
    [aria-disabled="true"] {
        opacity: 1;
        color: GrayText;
        border: 1px dashed GrayText;
    }
}`;
}

export type WebviewThemeKind = 'dark' | 'light' | 'high-contrast-dark' | 'high-contrast-light';

export interface RgbColor {
    readonly r: number;
    readonly g: number;
    readonly b: number;
}

export interface ThemeContrastPalette {
    readonly kind: WebviewThemeKind;
    readonly bg: string;
    readonly card: string;
    readonly fg: string;
    readonly muted: string;
    readonly border: string;
    readonly focus: string;
    readonly link: string;
    readonly disabledFg: string;
    readonly statusPassed: string;
    readonly statusFailed: string;
    readonly statusErrored: string;
    readonly statusWarning: string;
    readonly statusInfo: string;
}

/**
 * Representative reference palettes matching VS Code Dark+, Light+, High Contrast Dark,
 * and High Contrast Light themes for automated WCAG contrast verification.
 */
export const THEME_FALLBACK_PALETTES: Readonly<Record<WebviewThemeKind, ThemeContrastPalette>> = {
    dark: {
        kind: 'dark',
        bg: '#1e1e1e',
        card: '#252526',
        fg: '#d4d4d4',
        muted: '#a0a0a0',
        border: '#707070',
        focus: '#3794ff',
        link: '#4daafc',
        disabledFg: '#8e8e8e',
        statusPassed: '#4ec9b0',
        statusFailed: '#f48771',
        statusErrored: '#f0a254',
        statusWarning: '#cca700',
        statusInfo: '#75beff'
    },
    light: {
        kind: 'light',
        bg: '#ffffff',
        card: '#f3f3f3',
        fg: '#1f1f1f',
        muted: '#595959',
        border: '#767676',
        focus: '#005fb8',
        link: '#005fb8',
        disabledFg: '#666666',
        statusPassed: '#1a7f37',
        statusFailed: '#cf222e',
        statusErrored: '#9a4d00',
        statusWarning: '#8a5a00',
        statusInfo: '#0969da'
    },
    'high-contrast-dark': {
        kind: 'high-contrast-dark',
        bg: '#000000',
        card: '#000000',
        fg: '#ffffff',
        muted: '#e0e0e0',
        border: '#6fc3df',
        focus: '#f38518',
        link: '#6fc3df',
        disabledFg: '#b3b3b3',
        statusPassed: '#89d185',
        statusFailed: '#f48771',
        statusErrored: '#ffb454',
        statusWarning: '#ffd33d',
        statusInfo: '#75beff'
    },
    'high-contrast-light': {
        kind: 'high-contrast-light',
        bg: '#ffffff',
        card: '#ffffff',
        fg: '#000000',
        muted: '#292929',
        border: '#0f4a85',
        focus: '#004f9e',
        link: '#004f9e',
        disabledFg: '#595959',
        statusPassed: '#006428',
        statusFailed: '#b50000',
        statusErrored: '#8a3c00',
        statusWarning: '#7a4700',
        statusInfo: '#004f9e'
    }
};

/**
 * Resolves the active VS Code webview theme kind from `document.body.className`
 * or a `data-vscode-theme-kind` attribute. Defaults safely to `'dark'` when
 * input is missing or unrecognized.
 */
export function resolveThemeKindFromBodyClass(rawClassList: string | null | undefined): WebviewThemeKind {
    if (typeof rawClassList !== 'string') {
        return 'dark';
    }
    const tokens = new Set(
        rawClassList
            .trim()
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean)
    );
    if (tokens.has('vscode-high-contrast-light')) {
        return 'high-contrast-light';
    }
    if (tokens.has('vscode-high-contrast')) {
        return 'high-contrast-dark';
    }
    if (tokens.has('vscode-light')) {
        return 'light';
    }
    if (tokens.has('vscode-dark')) {
        return 'dark';
    }
    return 'dark';
}

/**
 * Parses a `#RGB` or `#RRGGBB` hex color into RGB channels (0-255).
 * Returns `undefined` for malformed inputs without throwing.
 */
export function parseHexColor(raw: string | null | undefined): RgbColor | undefined {
    if (typeof raw !== 'string') {
        return undefined;
    }
    const trimmed = raw.trim();
    const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed);
    if (!match) {
        return undefined;
    }
    const hex = match[1];
    if (hex.length === 3) {
        return {
            r: parseInt(hex[0] + hex[0], 16),
            g: parseInt(hex[1] + hex[1], 16),
            b: parseInt(hex[2] + hex[2], 16)
        };
    }
    return {
        r: parseInt(hex.slice(0, 2), 16),
        g: parseInt(hex.slice(2, 4), 16),
        b: parseInt(hex.slice(4, 6), 16)
    };
}

/**
 * Computes WCAG 2.1 relative luminance for an sRGB color (0 to 1).
 */
export function computeRelativeLuminance(rgb: RgbColor): number {
    const channel = (v: number): number => {
        const clamped = Math.max(0, Math.min(255, v)) / 255;
        return clamped <= 0.03928 ? clamped / 12.92 : Math.pow((clamped + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

/**
 * Computes the WCAG 2.1 contrast ratio (1 to 21) between two hex colors.
 * Returns `undefined` when either color cannot be parsed.
 */
export function computeContrastRatio(foregroundHex: string, backgroundHex: string): number | undefined {
    const fg = parseHexColor(foregroundHex);
    const bg = parseHexColor(backgroundHex);
    if (!fg || !bg) {
        return undefined;
    }
    const l1 = computeRelativeLuminance(fg);
    const l2 = computeRelativeLuminance(bg);
    const lighter = Math.max(l1, l2);
    const darker = Math.min(l1, l2);
    return (lighter + 0.05) / (darker + 0.05);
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
