import { safeJsonForInlineScript } from '../../webview/security';
import { InspectorSnapshot } from './types';
import { getExecutionInspectorStyles } from './styles';
import { getSharedHelpersScript } from './renderers/sharedHelpers';
import { getOverviewViewScript } from './renderers/overviewView';
import { getTimelineViewScript } from './renderers/timelineView';
import { getFailuresViewScript } from './renderers/failuresView';
import { getOutputAndEventsScript } from './renderers/outputAndEvents';

/**
 * Builds the strict nonce-locked Content Security Policy header for the
 * Execution Inspector webview. Forbids remote scripts/assets and inline handlers.
 */
export function buildInspectorCsp(nonce: string, cspSource: string): string {
    return `default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
}

/**
 * Assembles the modular client-side inspector script in deterministic order
 * with zero external UI framework dependencies.
 */
export function getExecutionInspectorScript(initialSnapshot: InspectorSnapshot): string {
    const serializedSnapshot = safeJsonForInlineScript(initialSnapshot);
    return [
        getSharedHelpersScript(serializedSnapshot),
        getOverviewViewScript(),
        getTimelineViewScript(),
        getFailuresViewScript(),
        getOutputAndEventsScript()
    ].join('\n\n');
}

/**
 * Generates the static, nonce-protected HTML shell for the shared Gherkin
 * Execution Inspector webview, composing modular styles and view renderers.
 */
export function getExecutionInspectorHtml(options: {
    nonce: string;
    cspSource: string;
    initialSnapshot: InspectorSnapshot;
}): string {
    const { nonce, cspSource, initialSnapshot } = options;
    const csp = buildInspectorCsp(nonce, cspSource);
    const styles = getExecutionInspectorStyles();
    const script = getExecutionInspectorScript(initialSnapshot);

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<title>Gherkin Execution Inspector</title>
<style nonce="${nonce}">
${styles}
</style>
</head>
<body>
<div id="app" class="app-shell" role="application" aria-label="Gherkin Execution Inspector"></div>
<div id="map-popover" class="map-popover" role="tooltip" aria-hidden="true"></div>
<script nonce="${nonce}">
${script}
</script>
</body>
</html>`;
}
