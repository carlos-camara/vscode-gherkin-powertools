import * as cp from 'child_process';
import * as fs from 'fs';
import * as vscode from 'vscode';
import {
    ExecutionFingerprint,
    GitDirtyState,
    RunSelectionKind,
    buildExecutionFingerprint
} from './models';

export type GitCommandRunner = (args: readonly string[], cwd: string) => string;

export interface WorkspaceGitState {
    readonly gitCommit?: string;
    readonly gitDirty: GitDirtyState;
}

const GIT_TIMEOUT_MS = 800;

function defaultGitRunner(args: readonly string[], cwd: string): string {
    return cp.execFileSync('git', [...args], {
        cwd,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
    });
}

/**
 * Safely probes local Git commit SHA and working-tree cleanliness using
 * `execFileSync` (no shell interpolation, short timeout). Returns explicit
 * unknown state on non-Git directories, missing `git` binary, timeouts, or
 * any filesystem error without throwing.
 */
export function captureWorkspaceGitState(
    rootFsPath: string | undefined,
    gitRunner: GitCommandRunner = defaultGitRunner
): WorkspaceGitState {
    const trimmedRoot = (rootFsPath ?? '').trim();
    if (!trimmedRoot) {
        return { gitCommit: undefined, gitDirty: 'unknown' };
    }
    try {
        if (!fs.existsSync(trimmedRoot)) {
            return { gitCommit: undefined, gitDirty: 'unknown' };
        }
    } catch {
        return { gitCommit: undefined, gitDirty: 'unknown' };
    }

    let gitCommit: string | undefined;
    try {
        const revOut = gitRunner(['rev-parse', '--short=12', 'HEAD'], trimmedRoot).trim();
        if (/^[0-9a-f]{7,40}$/i.test(revOut)) {
            gitCommit = revOut.toLowerCase().slice(0, 12);
        }
    } catch {
        // Not a Git repository, unborn HEAD, or `git` unavailable — stay explicitly unknown
        return { gitCommit: undefined, gitDirty: 'unknown' };
    }

    let gitDirty: GitDirtyState = 'unknown';
    try {
        const statusOut = gitRunner(['status', '--porcelain', '--untracked-files=normal'], trimmedRoot);
        gitDirty = statusOut.trim().length > 0 ? 'dirty' : 'clean';
    } catch {
        gitDirty = 'unknown';
    }

    return { gitCommit, gitDirty };
}

export interface CaptureExecutionFingerprintOptions {
    framework: string;
    frameworkVersion?: string;
    mode: 'run' | 'debug';
    workspaceUri?: vscode.Uri;
    projectName?: string;
    profile?: string;
    selectionKind: RunSelectionKind;
    selectedCount: number;
    additionalArgs?: readonly string[];
    gitRunner?: GitCommandRunner;
}

/**
 * Captures a strictly allowlisted `ExecutionFingerprint` at run start.
 * - Skips local Git probing completely for non-`file` / remote workspace roots.
 * - Never reads `process.env`, credentials, or arbitrary CLI flags.
 * - Never throws on failure paths; unknown metadata is labeled explicitly.
 */
export function captureExecutionFingerprint(
    options: CaptureExecutionFingerprintOptions
): ExecutionFingerprint {
    const scheme = options.workspaceUri?.scheme?.trim().toLowerCase() || undefined;
    const isRemoteRoot = Boolean(scheme && scheme !== 'file');

    let gitState: WorkspaceGitState = { gitCommit: undefined, gitDirty: 'unknown' };
    if (options.workspaceUri && !isRemoteRoot) {
        gitState = captureWorkspaceGitState(options.workspaceUri.fsPath, options.gitRunner);
    }

    return buildExecutionFingerprint({
        framework: options.framework,
        frameworkVersion: options.frameworkVersion,
        project: options.projectName,
        workspaceScheme: scheme,
        isRemoteRoot,
        gitCommit: gitState.gitCommit,
        gitDirty: gitState.gitDirty,
        profile: options.profile,
        mode: options.mode,
        selectionKind: options.selectionKind,
        selectedCount: options.selectedCount,
        additionalArgs: options.additionalArgs
    });
}
