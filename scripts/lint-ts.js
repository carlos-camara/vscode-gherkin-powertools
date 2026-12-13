#!/usr/bin/env node
/**
 * Zero-dependency TypeScript static linter.
 * Works across Node.js versions, TypeScript 7+, and strict endpoint policies
 * (no unsigned native binaries). Masks comments, strings, and template literal
 * text while preserving exact line and column offsets so code rules never
 * trigger false positives on documentation or embedded templates.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');

/**
 * Recursively collects all `.ts` files under `dir`, skipping `src/test`.
 * @param {string} dir
 * @returns {string[]}
 */
function collectTsFiles(dir) {
    const results = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            const rel = path.relative(SRC_DIR, fullPath).replace(/\\/g, '/');
            if (rel === 'test' || rel.startsWith('test/')) {
                continue;
            }
            results.push(...collectTsFiles(fullPath));
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
            results.push(fullPath);
        }
    }
    return results.sort();
}

/**
 * Produces a code-only mask of TypeScript source text where comments, string
 * literals, and template literal text chunks are replaced with spaces while
 * preserving newlines and exact character indices. Template `${...}`
 * expressions remain unmasked so rules still inspect interpolated code.
 * @param {string} src
 * @returns {string}
 */
function maskNonCode(src) {
    const out = new Array(src.length);
    const len = src.length;
    let i = 0;

    // Stack of brace depths for active template literal `${...}` expressions
    const templateBraceStack = [];
    let state = 'code'; // 'code' | 'lineComment' | 'blockComment' | 'single' | 'double' | 'template' | 'regex'
    let regexInCharClass = false;
    let lastNonWsToken = '';

    const canStartRegex = () => {
        if (!lastNonWsToken) {
            return true;
        }
        if (/^[=([{,;:!?&|^+\-*%~<>]$/.test(lastNonWsToken)) {
            return true;
        }
        return ['return', 'case', 'throw', 'typeof', 'void', 'in', 'of', 'else', 'do', 'yield', 'await'].includes(lastNonWsToken);
    };

    while (i < len) {
        const ch = src[i];
        const next = i + 1 < len ? src[i + 1] : '';

        if (state === 'lineComment') {
            if (ch === '\n' || ch === '\r') {
                out[i] = ch;
                if (ch === '\n') {
                    state = 'code';
                }
            } else {
                out[i] = ' ';
            }
            i++;
            continue;
        }

        if (state === 'blockComment') {
            if (ch === '*' && next === '/') {
                out[i] = ' ';
                out[i + 1] = ' ';
                i += 2;
                state = 'code';
                continue;
            }
            out[i] = (ch === '\n' || ch === '\r') ? ch : ' ';
            i++;
            continue;
        }

        if (state === 'regex') {
            if (ch === '\\' && i + 1 < len) {
                out[i] = ' ';
                out[i + 1] = (next === '\n' || next === '\r') ? next : ' ';
                i += 2;
                continue;
            }
            if (ch === '\n' || ch === '\r') {
                // Unterminated regex fallback
                out[i] = ch;
                regexInCharClass = false;
                state = 'code';
                i++;
                continue;
            }
            if (ch === '[' && !regexInCharClass) {
                regexInCharClass = true;
                out[i] = ' ';
                i++;
                continue;
            }
            if (ch === ']' && regexInCharClass) {
                regexInCharClass = false;
                out[i] = ' ';
                i++;
                continue;
            }
            if (ch === '/' && !regexInCharClass) {
                out[i] = ' ';
                state = 'code';
                lastNonWsToken = ')';
                i++;
                continue;
            }
            out[i] = ' ';
            i++;
            continue;
        }

        if (state === 'single' || state === 'double') {
            const quote = state === 'single' ? "'" : '"';
            if (ch === '\\' && i + 1 < len) {
                out[i] = ' ';
                out[i + 1] = (next === '\n' || next === '\r') ? next : ' ';
                i += 2;
                continue;
            }
            if (ch === quote) {
                out[i] = ' ';
                state = 'code';
                lastNonWsToken = ')';
                i++;
                continue;
            }
            out[i] = (ch === '\n' || ch === '\r') ? ch : ' ';
            i++;
            continue;
        }

        if (state === 'template') {
            if (ch === '\\' && i + 1 < len) {
                out[i] = ' ';
                out[i + 1] = (next === '\n' || next === '\r') ? next : ' ';
                i += 2;
                continue;
            }
            if (ch === '`') {
                out[i] = ' ';
                state = 'code';
                lastNonWsToken = ')';
                i++;
                continue;
            }
            if (ch === '$' && next === '{') {
                out[i] = ' ';
                out[i + 1] = ' ';
                i += 2;
                templateBraceStack.push(0);
                state = 'code';
                lastNonWsToken = '{';
                continue;
            }
            out[i] = (ch === '\n' || ch === '\r') ? ch : ' ';
            i++;
            continue;
        }

        // state === 'code'
        if (ch === '/' && next === '/') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            state = 'lineComment';
            continue;
        }
        if (ch === '/' && next === '*') {
            out[i] = ' ';
            out[i + 1] = ' ';
            i += 2;
            state = 'blockComment';
            continue;
        }
        if (ch === '/' && canStartRegex()) {
            out[i] = ' ';
            state = 'regex';
            regexInCharClass = false;
            i++;
            continue;
        }
        if (ch === "'") {
            out[i] = ' ';
            state = 'single';
            i++;
            continue;
        }
        if (ch === '"') {
            out[i] = ' ';
            state = 'double';
            i++;
            continue;
        }
        if (ch === '`') {
            out[i] = ' ';
            state = 'template';
            i++;
            continue;
        }

        if (templateBraceStack.length > 0) {
            if (ch === '{') {
                templateBraceStack[templateBraceStack.length - 1]++;
            } else if (ch === '}') {
                if (templateBraceStack[templateBraceStack.length - 1] === 0) {
                    templateBraceStack.pop();
                    out[i] = ' ';
                    state = 'template';
                    i++;
                    continue;
                }
                templateBraceStack[templateBraceStack.length - 1]--;
            }
        }

        if (/[A-Za-z_$]/.test(ch)) {
            let end = i + 1;
            while (end < len && /[A-Za-z0-9_$]/.test(src[end])) {
                end++;
            }
            lastNonWsToken = src.slice(i, end);
            for (let k = i; k < end; k++) {
                out[k] = src[k];
            }
            i = end;
            continue;
        }

        if (!/\s/.test(ch)) {
            lastNonWsToken = ch;
        }

        out[i] = ch;
        i++;
    }

    return out.join('');
}

/**
 * Checks whether a violation on `lineIndex` (0-based) is explicitly allowed
 * via `// lint-allow: <rule>` on the same line or immediately preceding line.
 * @param {string[]} lines
 * @param {number} lineIndex
 * @param {string} rule
 * @returns {boolean}
 */
function isAllowed(lines, lineIndex, rule) {
    const pattern = new RegExp(`lint-allow:\\s*[^\\n]*\\b${rule}\\b`);
    const currentLine = lines[lineIndex] || '';
    const prevLine = lineIndex > 0 ? lines[lineIndex - 1] : '';
    return pattern.test(currentLine) || pattern.test(prevLine);
}

/**
 * Lints a single TypeScript source file.
 * @param {string} filePath
 * @returns {{ file: string, line: number, col: number, rule: string, message: string }[]}
 */
function lintFile(filePath) {
    const content = fs.readFileSync(filePath, 'utf8');
    const rawLines = content.split(/\r?\n/);
    const maskedLines = maskNonCode(content).split(/\r?\n/);
    const relPath = path.relative(ROOT, filePath).replace(/\\/g, '/');
    const isCliFile = relPath.startsWith('src/cli/');
    const findings = [];

    function report(lineIndex, colIndex, rule, message) {
        if (isAllowed(rawLines, lineIndex, rule)) {
            return;
        }
        findings.push({
            file: relPath,
            line: lineIndex + 1,
            col: colIndex + 1,
            rule,
            message
        });
    }

    // Raw text & comment-level checks
    rawLines.forEach((lineText, idx) => {
        const tsIgnoreMatch = /\/\/\s*@ts-(ignore|nocheck)\b/.exec(lineText);
        if (tsIgnoreMatch) {
            report(
                idx,
                tsIgnoreMatch.index,
                'no-ts-ignore',
                `Avoid "@ts-${tsIgnoreMatch[1]}"; fix the underlying type or use "@ts-expect-error" with a justification.`
            );
        }

        const cdnMatch = /https?:\/\/(cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)\b/i.exec(lineText);
        if (cdnMatch) {
            report(
                idx,
                cdnMatch.index,
                'no-external-cdn',
                `External CDN URL "${cdnMatch[0]}" is forbidden in extension code; vendor assets locally for offline compatibility.`
            );
        }

        if (
            relPath === 'src/statistics.ts' ||
            relPath === 'src/executionInspector/inspectorPanel.ts' ||
            relPath.startsWith('src/executionInspector/webview/')
        ) {
            const inlineHandlerMatch = /(\son(?:click|change|input)\s*=|javascript:void)/i.exec(lineText);
            if (inlineHandlerMatch) {
                report(
                    idx,
                    inlineHandlerMatch.index,
                    'no-webview-inline-handler',
                    `Inline Webview handler "${inlineHandlerMatch[1].trim()}" violates strict nonce CSP; use data-action delegated listeners.`
                );
            }
        }
    });

    // Code-only (comment/string-masked) checks
    maskedLines.forEach((codeLine, idx) => {
        const rules = [
            {
                id: 'no-debugger',
                regex: /\bdebugger\b/g,
                message: 'Remove debugger statement from production source.'
            },
            {
                id: 'no-var',
                regex: /\bvar\s+/g,
                message: 'Use "const" or "let" instead of "var".'
            },
            {
                id: 'no-eval',
                regex: /\b(?:eval\s*\(|new\s+Function\s*\()/g,
                message: 'Avoid eval() / new Function() unless explicitly justified with "// lint-allow: no-eval".'
            },
            {
                id: 'no-exec-sync',
                regex: /\bexecSync\s*\(/g,
                message: 'Avoid synchronous shell execution (execSync); use async spawn/execFile or filesystem APIs.'
            },
            {
                id: 'no-shell-true',
                regex: /\bshell\s*:\s*true\b/g,
                message: 'Do not pass "shell: true" to child process execution; pass explicit argument arrays instead.'
            }
        ];

        if (!isCliFile) {
            rules.push({
                id: 'no-console',
                regex: /\bconsole\.(?:log|warn|error|debug|info)\s*\(/g,
                message: 'Avoid console.*() in extension runtime code; use the extension OutputChannel/Logger instead.'
            });
        }

        for (const rule of rules) {
            let match;
            while ((match = rule.regex.exec(codeLine)) !== null) {
                report(idx, match.index, rule.id, rule.message);
            }
        }
    });

    return findings;
}

function main() {
    const files = collectTsFiles(SRC_DIR);
    const allFindings = [];

    for (const file of files) {
        allFindings.push(...lintFile(file));
    }

    if (allFindings.length > 0) {
        console.error(`\n[lint-ts] Found ${allFindings.length} issue(s) across ${files.length} TypeScript file(s):\n`);
        for (const f of allFindings) {
            console.error(`  ${f.file}:${f.line}:${f.col}  [${f.rule}]  ${f.message}`);
        }
        console.error('');
        process.exit(1);
    }

    console.log(`[lint-ts] OK: ${files.length} TypeScript file(s) passed all static checks.`);
}

main();
