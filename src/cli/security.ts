import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as url from 'url';
import type { AntiPattern } from '../antiPatternEngine';

export type CliFailLevel = 'error' | 'warning' | 'info' | 'hint' | 'none';
export type CliOutputFormat = 'text' | 'json' | 'sarif' | 'markdown';

export const VALID_CLI_FORMATS: readonly CliOutputFormat[] = ['text', 'json', 'sarif', 'markdown'];
export const VALID_CLI_FAIL_LEVELS: readonly CliFailLevel[] = ['error', 'warning', 'info', 'hint', 'none'];

const MAX_PATH_ARG_LENGTH = 4096;

// Matches ANSI CSI and OSC escape sequences
const ANSI_ESCAPE_REGEX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;
const DISALLOWED_CONTROL_CHARS_KEEP_NL = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const DISALLOWED_CONTROL_CHARS_SINGLE_LINE = /[\x00-\x1F\x7F]/g;

export interface CliFsLike {
    lstatSync: typeof fs.lstatSync;
    realpathSync: typeof fs.realpathSync;
    accessSync: typeof fs.accessSync;
    mkdirSync: typeof fs.mkdirSync;
    writeFileSync: typeof fs.writeFileSync;
    renameSync: typeof fs.renameSync;
    unlinkSync: typeof fs.unlinkSync;
    constants: typeof fs.constants;
}

export class CliValidationError extends Error {
    public readonly exitCode: number;
    public readonly code: string;

    constructor(message: string, exitCode: number = 2, code: string = 'INVALID_INPUT') {
        super(message);
        this.name = 'CliValidationError';
        this.exitCode = exitCode;
        this.code = code;
    }
}

/**
 * Strips ANSI terminal escape codes and dangerous control characters from CLI strings.
 */
export function stripTerminalControlChars(value: string, preserveNewlines: boolean = false): string {
    const noAnsi = value.replace(ANSI_ESCAPE_REGEX, '');
    if (preserveNewlines) {
        return noAnsi.replace(DISALLOWED_CONTROL_CHARS_KEEP_NL, '');
    }
    return noAnsi
        .replace(/\r?\n/g, ' ')
        .replace(/\t/g, ' ')
        .replace(DISALLOWED_CONTROL_CHARS_SINGLE_LINE, '');
}

/**
 * Redacts common credentials, API tokens, private keys, credentialed URLs, and local
 * user home directory paths from CLI reports and error messages.
 */
export function redactSensitiveCliText(value: string): string {
    if (!value) {
        return value;
    }
    let result = value;

    // PEM private key blocks
    result = result.replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        '[REDACTED_PRIVATE_KEY]'
    );

    // Credentialed URLs (e.g. https://user:pass@host)
    result = result.replace(
        /\b(https?|ftp|ssh|postgres|postgresql|mysql|mongodb|redis):\/\/([^/\s:@]+):([^/\s@]+)@/gi,
        '$1://[REDACTED]@'
    );

    // Well-known secret token prefixes
    result = result.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]');
    result = result.replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]');
    result = result.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
    result = result.replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');
    result = result.replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]');
    result = result.replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]');

    // Authorization header tokens
    result = result.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1 [REDACTED]');

    // Key-value secret assignments (password=..., api_key: ..., token=...)
    result = result.replace(
        /\b(password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|vsce[_-]?pat|ovsx[_-]?pat)\b(\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;)'"`]+)/gi,
        '$1$2[REDACTED]'
    );

    // Local user home paths (Windows and POSIX)
    result = result.replace(/[A-Za-z]:\\Users\\[^\\\s"'<>|]+\\/gi, '[HOME]\\');
    result = result.replace(/[A-Za-z]:\/Users\/[^/\s"'<>|]+\//gi, '[HOME]/');
    result = result.replace(/\/Users\/[^/\s"'<>|]+\//g, '[HOME]/');
    result = result.replace(/\/home\/[^/\s"'<>|]+\//g, '[HOME]/');

    return result;
}

/**
 * Sanitizes untrusted text for safe CLI output by stripping control/ANSI characters
 * and redacting sensitive tokens or home directory paths.
 */
export function sanitizeCliText(value: string, preserveNewlines: boolean = false): string {
    return redactSensitiveCliText(stripTerminalControlChars(value, preserveNewlines));
}

/**
 * Validates and resolves the requested `analyze` output format, rejecting invalid
 * values and conflicting `--json` + `--format <non-json>` combinations.
 */
export function validateAnalyzeFormat(rawFormat: unknown, jsonFlag?: boolean): CliOutputFormat {
    const hasExplicitFormat = rawFormat !== undefined && rawFormat !== null;
    if (hasExplicitFormat) {
        if (typeof rawFormat !== 'string' || DISALLOWED_CONTROL_CHARS_SINGLE_LINE.test(rawFormat)) {
            throw new CliValidationError('Invalid --format value (must be a plain string without control characters).', 2, 'INVALID_FORMAT');
        }
        const normalized = rawFormat.trim().toLowerCase();
        if (!VALID_CLI_FORMATS.includes(normalized as CliOutputFormat)) {
            throw new CliValidationError(
                `Invalid --format "${sanitizeCliText(rawFormat)}". Allowed values: ${VALID_CLI_FORMATS.join(', ')}.`,
                2,
                'INVALID_FORMAT'
            );
        }
        if (jsonFlag && normalized !== 'json') {
            throw new CliValidationError(
                `Conflicting options: --json cannot be combined with --format ${normalized}.`,
                2,
                'CONFLICTING_OPTIONS'
            );
        }
        return normalized as CliOutputFormat;
    }

    return jsonFlag ? 'json' : 'text';
}

/**
 * Validates the `--fail-on` severity threshold.
 */
export function validateFailOnLevel(rawFailOn: unknown): CliFailLevel {
    if (rawFailOn === undefined || rawFailOn === null) {
        return 'error';
    }
    if (typeof rawFailOn !== 'string' || DISALLOWED_CONTROL_CHARS_SINGLE_LINE.test(rawFailOn)) {
        throw new CliValidationError('Invalid --fail-on value (must be a plain string without control characters).', 2, 'INVALID_FAIL_ON');
    }
    const normalized = rawFailOn.trim().toLowerCase();
    if (!VALID_CLI_FAIL_LEVELS.includes(normalized as CliFailLevel)) {
        throw new CliValidationError(
            `Invalid --fail-on "${sanitizeCliText(rawFailOn)}". Allowed values: ${VALID_CLI_FAIL_LEVELS.join(', ')}.`,
            2,
            'INVALID_FAIL_ON'
        );
    }
    return normalized as CliFailLevel;
}

/**
 * Validates raw path input before touching the filesystem.
 */
export function assertSafeRawPathArg(rawPath: unknown, label: string): string {
    if (typeof rawPath !== 'string') {
        throw new CliValidationError(`Invalid ${label}: path must be a string.`, 2, 'INVALID_PATH');
    }
    const trimmed = rawPath.trim();
    if (trimmed.length === 0) {
        throw new CliValidationError(`Invalid ${label}: path must not be empty.`, 2, 'INVALID_PATH');
    }
    if (trimmed.length > MAX_PATH_ARG_LENGTH) {
        throw new CliValidationError(`Invalid ${label}: path exceeds maximum length of ${MAX_PATH_ARG_LENGTH} characters.`, 2, 'INVALID_PATH');
    }
    if (DISALLOWED_CONTROL_CHARS_SINGLE_LINE.test(trimmed)) {
        throw new CliValidationError(`Invalid ${label}: path contains NUL bytes or control characters.`, 2, 'INVALID_PATH');
    }
    return trimmed;
}

/**
 * Checks whether `candidatePath` stays inside `rootPath` (case-insensitive on Windows).
 */
export function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
    const resolvedRoot = path.resolve(rootPath);
    const resolvedCandidate = path.resolve(candidatePath);
    const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    const normCandidate = process.platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;
    const rel = path.relative(normRoot, normCandidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toSafeDisplayPath(targetPath: string, workspaceRoot: string): string {
    const rel = path.relative(workspaceRoot, targetPath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return rel.replace(/\\/g, '/');
    }
    return sanitizeCliText(targetPath);
}

function classifyFsError(err: unknown): { code: string; label: string } {
    const code = String((err as NodeJS.ErrnoException | undefined)?.code || 'FS_ERROR').toUpperCase();
    if (code === 'ENOENT') {
        return { code, label: 'file or directory not found' };
    }
    if (code === 'EACCES' || code === 'EPERM') {
        return { code, label: 'permission denied' };
    }
    if (code === 'EROFS') {
        return { code, label: 'read-only filesystem' };
    }
    if (code === 'EISDIR') {
        return { code, label: 'target is a directory' };
    }
    return { code, label: sanitizeCliText(String((err as Error | undefined)?.message || 'filesystem error')) };
}

/**
 * Walks every existing path segment from `workspaceRoot` down to `resolvedTarget`
 * and rejects any symbolic link or realpath escape outside `workspaceRoot`.
 */
export function assertNoSymlinkEscape(
    resolvedTarget: string,
    workspaceRoot: string,
    label: string,
    fsImpl: CliFsLike = fs
): void {
    const resolvedRoot = path.resolve(workspaceRoot);
    if (!isPathWithinRoot(resolvedTarget, resolvedRoot)) {
        throw new CliValidationError(
            `Refusing ${label} outside workspace root: "${sanitizeCliText(toSafeDisplayPath(resolvedTarget, resolvedRoot))}".`,
            2,
            'PATH_TRAVERSAL'
        );
    }

    let realRoot: string;
    try {
        realRoot = fsImpl.realpathSync(resolvedRoot);
    } catch {
        realRoot = resolvedRoot;
    }

    const rel = path.relative(resolvedRoot, resolvedTarget);
    const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
    let current = resolvedRoot;

    for (const seg of segments) {
        current = path.join(current, seg);
        let stat: fs.Stats;
        try {
            stat = fsImpl.lstatSync(current);
        } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code === 'ENOENT') {
                // Remaining segments do not exist yet (valid for new --output files)
                break;
            }
            const info = classifyFsError(err);
            throw new CliValidationError(
                `Cannot inspect ${label} "${toSafeDisplayPath(current, resolvedRoot)}" (${info.code}: ${info.label}).`,
                1,
                info.code
            );
        }

        if (stat.isSymbolicLink()) {
            throw new CliValidationError(
                `Refusing symbolic link in ${label}: "${toSafeDisplayPath(current, resolvedRoot)}".`,
                2,
                'SYMLINK_NOT_ALLOWED'
            );
        }

        try {
            const realCurrent = fsImpl.realpathSync(current);
            if (!isPathWithinRoot(realCurrent, realRoot)) {
                throw new CliValidationError(
                    `Refusing ${label} resolving outside workspace root: "${toSafeDisplayPath(current, resolvedRoot)}".`,
                    2,
                    'SYMLINK_ESCAPE'
                );
            }
        } catch (err: unknown) {
            if (err instanceof CliValidationError) {
                throw err;
            }
            const info = classifyFsError(err);
            throw new CliValidationError(
                `Cannot resolve ${label} "${toSafeDisplayPath(current, resolvedRoot)}" (${info.code}: ${info.label}).`,
                1,
                info.code
            );
        }
    }
}

/**
 * Validates a `.feature` file argument for `gherkin-pt format` before any file is mutated.
 */
export function validateFormatTargetPath(
    rawPath: string,
    workspaceRoot: string,
    checkOnly: boolean,
    fsImpl: CliFsLike = fs
): string {
    const safeRaw = assertSafeRawPathArg(rawPath, 'file path');
    const resolvedRoot = path.resolve(workspaceRoot);
    const resolved = path.resolve(resolvedRoot, safeRaw);

    if (!isPathWithinRoot(resolved, resolvedRoot)) {
        throw new CliValidationError(
            `Refusing to format path outside workspace root: "${sanitizeCliText(safeRaw)}".`,
            2,
            'PATH_TRAVERSAL'
        );
    }

    if (path.extname(resolved).toLowerCase() !== '.feature') {
        throw new CliValidationError(
            `Refusing to format non-Gherkin file "${toSafeDisplayPath(resolved, resolvedRoot)}". Only .feature files are supported.`,
            2,
            'INVALID_FILE_EXTENSION'
        );
    }

    assertNoSymlinkEscape(resolved, resolvedRoot, 'format target', fsImpl);

    let stat: fs.Stats;
    try {
        stat = fsImpl.lstatSync(resolved);
    } catch (err: unknown) {
        const info = classifyFsError(err);
        throw new CliValidationError(
            `Format failed (${info.code}: ${info.label}): "${toSafeDisplayPath(resolved, resolvedRoot)}".`,
            1,
            info.code
        );
    }

    if (stat.isSymbolicLink()) {
        throw new CliValidationError(
            `Refusing to format symbolic link: "${toSafeDisplayPath(resolved, resolvedRoot)}".`,
            2,
            'SYMLINK_NOT_ALLOWED'
        );
    }

    if (!stat.isFile()) {
        throw new CliValidationError(
            `Format target is not a regular file: "${toSafeDisplayPath(resolved, resolvedRoot)}".`,
            2,
            'NOT_A_FILE'
        );
    }

    const requiredMode = checkOnly
        ? fsImpl.constants.R_OK
        : fsImpl.constants.R_OK | fsImpl.constants.W_OK;

    try {
        fsImpl.accessSync(resolved, requiredMode);
    } catch (err: unknown) {
        const info = classifyFsError(err);
        throw new CliValidationError(
            `Format failed (${info.code}: ${info.label}): "${toSafeDisplayPath(resolved, resolvedRoot)}".`,
            1,
            info.code
        );
    }

    return resolved;
}

/**
 * Validates an `--output <file>` destination path for `analyze` and `stats`, preventing
 * path traversal, symlink overwrites, directory overwrites, and unintended overwrites
 * unless `--force` is explicitly provided.
 */
export function validateOutputFilePath(
    rawOutput: string,
    workspaceRoot: string,
    options: { force?: boolean } = {},
    fsImpl: CliFsLike = fs
): string {
    const safeRaw = assertSafeRawPathArg(rawOutput, '--output path');
    const resolvedRoot = path.resolve(workspaceRoot);
    const resolved = path.resolve(resolvedRoot, safeRaw);

    if (!isPathWithinRoot(resolved, resolvedRoot)) {
        throw new CliValidationError(
            `Refusing to write --output outside workspace root: "${sanitizeCliText(safeRaw)}".`,
            2,
            'PATH_TRAVERSAL'
        );
    }

    if (
        (process.platform === 'win32' ? resolved.toLowerCase() : resolved) ===
        (process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot)
    ) {
        throw new CliValidationError('Invalid --output path: cannot overwrite the workspace root directory.', 2, 'IS_DIRECTORY');
    }

    assertNoSymlinkEscape(resolved, resolvedRoot, '--output path', fsImpl);

    let targetExists = false;
    try {
        const stat = fsImpl.lstatSync(resolved);
        targetExists = true;
        if (stat.isSymbolicLink()) {
            throw new CliValidationError(
                `Refusing to write --output through symbolic link: "${toSafeDisplayPath(resolved, resolvedRoot)}".`,
                2,
                'SYMLINK_NOT_ALLOWED'
            );
        }
        if (stat.isDirectory()) {
            throw new CliValidationError(
                `Invalid --output path: "${toSafeDisplayPath(resolved, resolvedRoot)}" is a directory.`,
                2,
                'IS_DIRECTORY'
            );
        }
        if (!options.force) {
            throw new CliValidationError(
                `Refusing to overwrite existing file "${toSafeDisplayPath(resolved, resolvedRoot)}". Pass --force to overwrite intentionally.`,
                2,
                'OUTPUT_EXISTS'
            );
        }
        try {
            fsImpl.accessSync(resolved, fsImpl.constants.W_OK);
        } catch (accessErr: unknown) {
            const info = classifyFsError(accessErr);
            throw new CliValidationError(
                `Cannot write --output "${toSafeDisplayPath(resolved, resolvedRoot)}" (${info.code}: ${info.label}).`,
                1,
                info.code
            );
        }
    } catch (err: unknown) {
        if (err instanceof CliValidationError) {
            throw err;
        }
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'ENOENT') {
            const info = classifyFsError(err);
            throw new CliValidationError(
                `Cannot inspect --output "${toSafeDisplayPath(resolved, resolvedRoot)}" (${info.code}: ${info.label}).`,
                1,
                info.code
            );
        }
    }

    // Verify nearest existing parent directory is a writable directory
    let ancestor = path.dirname(resolved);
    while (isPathWithinRoot(ancestor, resolvedRoot)) {
        try {
            const parentStat = fsImpl.lstatSync(ancestor);
            if (!parentStat.isDirectory()) {
                throw new CliValidationError(
                    `Invalid --output parent "${toSafeDisplayPath(ancestor, resolvedRoot)}": not a directory.`,
                    2,
                    'NOT_A_DIRECTORY'
                );
            }
            if (!targetExists) {
                try {
                    fsImpl.accessSync(ancestor, fsImpl.constants.W_OK);
                } catch (accessErr: unknown) {
                    const info = classifyFsError(accessErr);
                    throw new CliValidationError(
                        `Cannot write inside directory "${toSafeDisplayPath(ancestor, resolvedRoot)}" (${info.code}: ${info.label}).`,
                        1,
                        info.code
                    );
                }
            }
            break;
        } catch (err: unknown) {
            if (err instanceof CliValidationError) {
                throw err;
            }
            const code = (err as NodeJS.ErrnoException | undefined)?.code;
            if (code === 'ENOENT') {
                const next = path.dirname(ancestor);
                if (next === ancestor) {
                    break;
                }
                ancestor = next;
                continue;
            }
            const info = classifyFsError(err);
            throw new CliValidationError(
                `Cannot access --output parent "${toSafeDisplayPath(ancestor, resolvedRoot)}" (${info.code}: ${info.label}).`,
                1,
                info.code
            );
        }
    }

    return resolved;
}

/**
 * Writes UTF-8 content atomically using an exclusive sibling temp file and rename.
 * If writing or renaming fails, the temp file is removed and any pre-existing target
 * file remains completely untouched.
 */
export function writeFileAtomically(
    targetPath: string,
    content: string,
    fsImpl: CliFsLike = fs
): void {
    const dir = path.dirname(targetPath);
    fsImpl.mkdirSync(dir, { recursive: true });
    const tempPath = path.join(dir, `.gherkin-pt-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);

    try {
        fsImpl.writeFileSync(tempPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        fsImpl.renameSync(tempPath, targetPath);
    } catch (err: unknown) {
        try {
            fsImpl.unlinkSync(tempPath);
        } catch {
            // Best-effort temp cleanup
        }
        const info = classifyFsError(err);
        throw new CliValidationError(
            `Failed to write file (${info.code}: ${info.label}): "${sanitizeCliText(path.basename(targetPath))}".`,
            1,
            info.code
        );
    }
}

function tryRelativeWithinRoot(
    rootPath: string,
    targetPath: string,
    caseInsensitive: boolean
): string | undefined {
    const normRoot = path.posix.normalize(rootPath.replace(/\\/g, '/')).replace(/\/+$/, '');
    const normTarget = path.posix.normalize(targetPath.replace(/\\/g, '/')).replace(/\/+$/, '');
    if (normRoot.startsWith('/') !== normTarget.startsWith('/')) {
        return undefined;
    }
    const rootSegs = normRoot.split('/').filter(Boolean);
    const targetSegs = normTarget.split('/').filter(Boolean);
    if (rootSegs.length === 0 || targetSegs.length <= rootSegs.length) {
        return undefined;
    }
    for (let i = 0; i < rootSegs.length; i++) {
        const a = caseInsensitive ? rootSegs[i].toLowerCase() : rootSegs[i];
        const b = caseInsensitive ? targetSegs[i].toLowerCase() : targetSegs[i];
        if (a !== b) {
            return undefined;
        }
    }
    return targetSegs.slice(rootSegs.length).join('/');
}

/**
 * Converts a file URI or absolute path into a safe relative path (within `workspaceRoot`)
 * or a redacted display path so reports never expose raw local home directories.
 */
export function toSafeReportArtifactPath(
    rawUri: string,
    workspaceRoot: string,
    caseInsensitive: boolean = process.platform === 'win32' || process.platform === 'darwin'
): string {
    let fsPath = rawUri;
    if (rawUri.startsWith('file://')) {
        try {
            fsPath = url.fileURLToPath(rawUri);
        } catch {
            try {
                fsPath = decodeURIComponent(rawUri.replace(/^file:\/\/\/?/, process.platform === 'win32' ? '' : '/'));
            } catch {
                fsPath = rawUri.replace(/^file:\/\//, '');
            }
        }
    }
    const isPosixOrNativeAbsolute = path.isAbsolute(fsPath) || fsPath.startsWith('/');
    if (isPosixOrNativeAbsolute) {
        const directRel = tryRelativeWithinRoot(workspaceRoot, fsPath, caseInsensitive);
        if (directRel) {
            return sanitizeCliText(directRel);
        }
        // Handle OS-level symlink aliases such as macOS /var -> /private/var or /tmp -> /private/tmp
        try {
            const realRoot = fs.realpathSync(workspaceRoot);
            const relFromRealRoot = tryRelativeWithinRoot(realRoot, fsPath, caseInsensitive);
            if (relFromRealRoot) {
                return sanitizeCliText(relFromRealRoot);
            }
            const realTarget = fs.realpathSync(fsPath);
            const realRel = tryRelativeWithinRoot(realRoot, realTarget, caseInsensitive);
            if (realRel) {
                return sanitizeCliText(realRel);
            }
        } catch {
            // Fall through when either path does not exist on disk
        }
    }
    return sanitizeCliText(fsPath.replace(/\\/g, '/'));
}

/**
 * Returns a sanitized copy of anti-pattern findings safe for JSON, SARIF, Markdown,
 * and terminal reports (redacting secrets/home paths and stripping ANSI/control chars).
 */
export function sanitizeAntiPatternsForReport(
    antiPatterns: AntiPattern[],
    workspaceRoot: string
): AntiPattern[] {
    return antiPatterns.map(ap => ({
        ...ap,
        id: sanitizeCliText(ap.id),
        title: sanitizeCliText(ap.title),
        explanation: sanitizeCliText(ap.explanation),
        rationale: sanitizeCliText(ap.rationale),
        suggestedFix: sanitizeCliText(ap.suggestedFix),
        affectedFiles: ap.affectedFiles
            ? ap.affectedFiles.map(f => toSafeReportArtifactPath(f, workspaceRoot))
            : ap.affectedFiles,
        affectedItems: ap.affectedItems
            ? ap.affectedItems.map(item => ({
                ...item,
                label: sanitizeCliText(item.label),
                description: item.description ? sanitizeCliText(item.description) : item.description,
                scopeValue: item.scopeValue ? sanitizeCliText(item.scopeValue) : item.scopeValue,
                uri: toSafeReportArtifactPath(item.uri, workspaceRoot)
            }))
            : ap.affectedItems
    }));
}

/**
 * Formats an error for CLI stderr with sanitized paths and redacted secrets.
 */
export function formatCliError(prefix: string, err: unknown): string {
    if (err instanceof CliValidationError) {
        return `[Error] ${sanitizeCliText(err.message)}`;
    }
    const info = classifyFsError(err);
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (info.code !== 'FS_ERROR') {
        return `[Error] ${prefix} (${info.code}: ${info.label}): ${sanitizeCliText(rawMsg)}`;
    }
    return `[Error] ${prefix}: ${sanitizeCliText(rawMsg)}`;
}
