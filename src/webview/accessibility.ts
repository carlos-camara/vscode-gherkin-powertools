/**
 * Pure accessibility and keyboard-navigation helpers shared across extension
 * webviews and tested directly without DOM/VS Code runtime coupling.
 */

export type ScrollMotionBehavior = 'auto' | 'smooth';

export interface RestrainedAnnouncerOptions {
    /** Minimum interval in milliseconds between live announcements (default 250 ms). */
    readonly minIntervalMs?: number;
    /** Optional clock function for deterministic testing. */
    readonly now?: () => number;
}

export interface RestrainedAnnouncer {
    /**
     * Returns a normalized announcement string when it should be emitted to an
     * `aria-live="polite"` region, or `null` when suppressed (empty, identical
     * duplicate within cooldown, or throttled).
     */
    announce(rawMessage: string | null | undefined): string | null;
    /** Resets internal deduplication and throttle state. */
    reset(): void;
}

/**
 * Normalizes whitespace and control characters in an accessible label so
 * screen readers never announce empty strings or broken whitespace.
 */
export function normalizeAccessibleName(raw: string | null | undefined, fallback = ''): string {
    if (typeof raw !== 'string') {
        return fallback;
    }
    const cleaned = raw.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Resolves the safe `scrollIntoView` behavior honoring `prefers-reduced-motion`.
 */
export function resolveScrollBehavior(prefersReducedMotion: boolean): ScrollMotionBehavior {
    return prefersReducedMotion ? 'auto' : 'smooth';
}

/**
 * Creates a restrained live-region announcer that collapses whitespace, ignores
 * empty/duplicate messages, and enforces a minimum interval so rapid streaming
 * updates never flood assistive technologies.
 */
export function createRestrainedAnnouncer(options: RestrainedAnnouncerOptions = {}): RestrainedAnnouncer {
    const minIntervalMs = typeof options.minIntervalMs === 'number' && Number.isFinite(options.minIntervalMs) && options.minIntervalMs >= 0
        ? options.minIntervalMs
        : 250;
    const now = options.now ?? (() => Date.now());
    let lastMessage = '';
    let lastTimestamp = -Infinity;

    return {
        announce(rawMessage: string | null | undefined): string | null {
            const normalized = normalizeAccessibleName(rawMessage);
            if (!normalized) {
                return null;
            }
            const currentTs = now();
            if (normalized === lastMessage && (currentTs - lastTimestamp) < Math.max(minIntervalMs, 1000)) {
                return null;
            }
            if ((currentTs - lastTimestamp) < minIntervalMs) {
                return null;
            }
            lastMessage = normalized;
            lastTimestamp = currentTs;
            return normalized;
        },
        reset(): void {
            lastMessage = '';
            lastTimestamp = -Infinity;
        }
    };
}

/**
 * Computes the next focusable index for horizontal/vertical roving widgets
 * (tablist, listbox, grid rows) without throwing on out-of-range inputs.
 */
export function computeRovingIndex(
    currentIndex: number,
    length: number,
    key: string,
    options: { readonly wrap?: boolean; readonly pageSize?: number } = {}
): number {
    if (!Number.isFinite(length) || length <= 0) {
        return -1;
    }
    const safeLen = Math.floor(length);
    const safeCurrent = Number.isFinite(currentIndex)
        ? Math.max(0, Math.min(safeLen - 1, Math.floor(currentIndex)))
        : 0;
    const wrap = Boolean(options.wrap);
    const pageSize = typeof options.pageSize === 'number' && Number.isFinite(options.pageSize) && options.pageSize > 0
        ? Math.floor(options.pageSize)
        : 10;

    switch (key) {
        case 'ArrowDown':
        case 'ArrowRight':
            return wrap ? (safeCurrent + 1) % safeLen : Math.min(safeLen - 1, safeCurrent + 1);
        case 'ArrowUp':
        case 'ArrowLeft':
            return wrap ? (safeCurrent - 1 + safeLen) % safeLen : Math.max(0, safeCurrent - 1);
        case 'PageDown':
            return Math.min(safeLen - 1, safeCurrent + pageSize);
        case 'PageUp':
            return Math.max(0, safeCurrent - pageSize);
        case 'Home':
            return 0;
        case 'End':
            return safeLen - 1;
        default:
            return safeCurrent;
    }
}

export type ResponsiveViewportTier = 'compact' | 'medium' | 'wide';

/**
 * Classifies an effective viewport width (accounting for split-editor width or
 * VS Code zoom levels) into a responsive tier. Preserves `fallbackTier` when
 * `width` is missing, zero (hidden tab), negative, or non-finite.
 */
export function computeResponsiveViewportTier(
    width: number | null | undefined,
    fallbackTier: ResponsiveViewportTier = 'wide'
): ResponsiveViewportTier {
    if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) {
        return fallbackTier;
    }
    if (width < 640) {
        return 'compact';
    }
    if (width < 960) {
        return 'medium';
    }
    return 'wide';
}

/**
 * Returns the bounded visible character budget for Scenario Outline table cells
 * at the given responsive tier so wide tables remain scannable and scrollable.
 */
export function getOutlineCellCharBudget(tier: ResponsiveViewportTier): number {
    if (tier === 'compact') {
        return 56;
    }
    if (tier === 'medium') {
        return 96;
    }
    return 160;
}
