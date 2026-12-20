import * as vscode from 'vscode';

export type WorkspaceTrustAction =
    | 'execution'
    | 'debug'
    | 'step_generation'
    | 'refactoring'
    | 'suppression'
    | 'workspace_config';

const ACTION_MESSAGES: Record<WorkspaceTrustAction, string> = {
    execution: 'Test execution disabled in untrusted workspace.',
    debug: 'Debugging disabled in untrusted workspace.',
    step_generation: 'Workspace Trust is required to create or modify Python step definition files.',
    refactoring: 'Workspace Trust is required to refactor or modify Python step definitions.',
    suppression: 'Workspace Trust is required to modify workspace suppression files.',
    workspace_config: 'Workspace Trust is required to modify workspace configuration files.'
};

/**
 * Typed error raised by backend services when a workspace mutation or execution
 * operation is invoked programmatically in an untrusted workspace.
 */
export class WorkspaceTrustRequiredError extends Error {
    public readonly code = 'ERR_WORKSPACE_UNTRUSTED';
    public readonly action: WorkspaceTrustAction;

    constructor(action: WorkspaceTrustAction, message?: string) {
        super(message ?? ACTION_MESSAGES[action]);
        this.name = 'WorkspaceTrustRequiredError';
        this.action = action;
    }
}

/**
 * Returns `false` only when running inside a VS Code Restricted Mode workspace
 * (`vscode.workspace.isTrusted === false`). Standalone CLI execution remains allowed.
 */
export function isWorkspaceTrusted(): boolean {
    return vscode.workspace?.isTrusted !== false;
}

export function getWorkspaceTrustMessage(action: WorkspaceTrustAction): string {
    return ACTION_MESSAGES[action];
}

/**
 * Displays a consistent Workspace Trust warning offering a direct shortcut to
 * VS Code's Workspace Trust manager without failing when tests return void stubs.
 */
export function promptWorkspaceTrustWarning(message: string): void {
    const result = vscode.window?.showWarningMessage?.(message, 'Manage Workspace Trust');
    if (result && typeof (result as Thenable<string | undefined>).then === 'function') {
        void Promise.resolve(result).then(selection => {
            if (selection === 'Manage Workspace Trust') {
                void vscode.commands?.executeCommand?.('workbench.trust.manage');
            }
        });
    }
}

/**
 * Enforces Workspace Trust consistently across command, webview, and backend boundaries.
 * Returns `true` when trusted, or surfaces a warning and returns `false` when untrusted.
 */
export function requireWorkspaceTrust(
    action: WorkspaceTrustAction,
    options?: { notify?: boolean; customMessage?: string }
): boolean {
    if (isWorkspaceTrusted()) {
        return true;
    }
    if (options?.notify !== false) {
        promptWorkspaceTrustWarning(options?.customMessage ?? ACTION_MESSAGES[action]);
    }
    return false;
}
