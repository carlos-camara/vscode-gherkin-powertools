/**
 * Public entry point for the Gherkin Execution Inspector webview.
 *
 * Modularized into dedicated single-responsibility modules under `./webview/`:
 * - `./webview/types`: Typed snapshot, error, runner, and message contracts
 * - `./webview/messageValidation`: Strict boundary validation for webview messages
 * - `./webview/viewModels`: Pure store-to-snapshot view-model projections
 * - `./webview/styles`: Theme-native VS Code CSS stylesheet
 * - `./webview/renderers/*`: Modular client-side view renderers (zero external framework)
 * - `./webview/htmlTemplate`: Strict nonce-locked CSP and HTML/script assembly
 * - `./webview/controller`: Single shared `WebviewPanel` controller and host actions
 */
export {
    ExecutionSidebarVisibilitySource,
    ExecutionTargetRunner,
    InspectorErrorView,
    InspectorHostMessage,
    InspectorRunDetail,
    InspectorRunSummary,
    InspectorScenarioView,
    InspectorSnapshot,
    InspectorStackLink,
    InspectorStepView,
    InspectorUpdateMetrics,
    InspectorWebviewMessage
} from './webview/types';
export {
    ALLOWED_INSPECTOR_HOST_COMMANDS,
    ALLOWED_INSPECTOR_MESSAGE_TYPES,
    INSPECTOR_PROTOCOL_VERSION,
    validateInspectorHostMessage,
    validateInspectorMessage
} from './webview/messageValidation';
export {
    LAZY_SCENARIO_DETAIL_THRESHOLD,
    buildInspectorSnapshot,
    buildScenarioDetailView
} from './webview/viewModels';
export { getExecutionInspectorStyles } from './webview/styles';
export {
    buildInspectorCsp,
    getExecutionInspectorHtml,
    getExecutionInspectorScript
} from './webview/htmlTemplate';
export { ExecutionInspectorController } from './webview/controller';
