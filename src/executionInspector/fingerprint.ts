import {
    ExecutionFingerprint,
    RunSelectionKind,
    buildExecutionFingerprint
} from './models';

export interface CaptureExecutionFingerprintOptions {
    framework: string;
    frameworkVersion?: string;
    mode: 'run' | 'debug';
    projectName?: string;
    profile?: string;
    selectionKind: RunSelectionKind;
    selectedCount: number;
    additionalArgs?: readonly string[];
}

/**
 * Captures a strictly allowlisted `ExecutionFingerprint` at run start.
 * Never reads raw environment variables, credentials, user paths, or arbitrary CLI flags.
 */
export function captureExecutionFingerprint(
    options: CaptureExecutionFingerprintOptions
): ExecutionFingerprint {
    return buildExecutionFingerprint({
        framework: options.framework,
        frameworkVersion: options.frameworkVersion,
        project: options.projectName,
        profile: options.profile,
        mode: options.mode,
        selectionKind: options.selectionKind,
        selectedCount: options.selectedCount,
        additionalArgs: options.additionalArgs
    });
}
