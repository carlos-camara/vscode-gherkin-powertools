import * as vm from 'vm';

/**
 * Limits enforced by the static regex analyzer and bounded matcher to protect
 * the VS Code Extension Host from catastrophic backtracking (ReDoS).
 */
export const SAFE_REGEX_LIMITS = {
    maxPatternLength: 2048,
    maxNestingDepth: 20,
    maxQuantifierCount: 64,
    maxFiniteQuantifierBound: 1000,
    maxReWildcardCount: 3,
    maxInputLength: 65_536,
    isolationInputThreshold: 512,
    multiWildcardIsolationThreshold: 128,
    defaultTimeoutMs: 25,
    maxGlobLength: 1024
} as const;

export type RegexSafetyIssueCode =
    | 'syntax_error'
    | 'pattern_too_long'
    | 'excessive_nesting'
    | 'excessive_quantifiers'
    | 'excessive_repetition_bound'
    | 'nested_quantifier'
    | 'nullable_quantifier'
    | 'overlapping_alternation'
    | 'quantified_backreference'
    | 'adjacent_overlapping_quantifiers'
    | 'excessive_wildcards'
    | 'runtime_timeout'
    | 'input_too_long';

export interface RegexSafetyIssue {
    code: RegexSafetyIssueCode;
    message: string;
}

export interface SafeRegexAnalysis {
    safe: boolean;
    issue?: RegexSafetyIssue;
    unboundedWildcardCount: number;
    requiredLiterals: string[];
}

export interface SafeRegexCompileOptions {
    flags?: string;
    /** When true (user-authored `re` matcher), enforces stricter multi-wildcard limits. */
    strictWildcards?: boolean;
    /** When true, wraps the pattern in `^...$` before compilation. */
    anchorFullMatch?: boolean;
}

export interface SafeRegexCompileResult {
    ok: boolean;
    regex?: RegExp;
    issue?: RegexSafetyIssue;
    unboundedWildcardCount: number;
    requiredLiterals: string[];
}

export interface SafeRegexMatchResult<T> {
    matched: boolean;
    value: T | null;
    timedOut: boolean;
    abortedReason?: 'runtime_timeout' | 'input_too_long';
}

export interface SafeRegexExecOptions {
    timeoutMs?: number;
    maxInputLength?: number;
    requiredLiterals?: readonly string[];
    caseInsensitive?: boolean;
    unboundedWildcardCount?: number;
    forceIsolation?: boolean;
}

// ---------------------------------------------------------------------------
// Compact ASCII + non-ASCII Character Set (128-bit bitset + 4-bit disjoint non-ASCII partition)
// ---------------------------------------------------------------------------

const NON_ASCII_DIGIT = 1 << 0; // non-ASCII \p{Nd}
const NON_ASCII_WORD_NON_DIGIT = 1 << 1; // non-ASCII [\p{L}\p{N}] minus \p{Nd}
const NON_ASCII_SPACE = 1 << 2; // non-ASCII \s
const NON_ASCII_OTHER = 1 << 3; // non-ASCII punctuation, symbols, marks, etc.
const NON_ASCII_ALL = NON_ASCII_DIGIT | NON_ASCII_WORD_NON_DIGIT | NON_ASCII_SPACE | NON_ASCII_OTHER;

interface CharSet {
    w0: number; // 0..31
    w1: number; // 32..63
    w2: number; // 64..95
    w3: number; // 96..127
    nonAsciiMask: number;
}

function emptySet(): CharSet {
    return { w0: 0, w1: 0, w2: 0, w3: 0, nonAsciiMask: 0 };
}

function fullSet(): CharSet {
    return {
        w0: 0xffffffff >>> 0,
        w1: 0xffffffff >>> 0,
        w2: 0xffffffff >>> 0,
        w3: 0xffffffff >>> 0,
        nonAsciiMask: NON_ASCII_ALL
    };
}

function cloneSet(s: CharSet): CharSet {
    return { w0: s.w0, w1: s.w1, w2: s.w2, w3: s.w3, nonAsciiMask: s.nonAsciiMask };
}

function addCode(s: CharSet, code: number, ignoreCase: boolean): void {
    if (code < 0) {
        return;
    }
    if (code >= 128) {
        s.nonAsciiMask = NON_ASCII_ALL;
        return;
    }
    setBit(s, code);
    if (ignoreCase) {
        if (code >= 65 && code <= 90) {
            setBit(s, code + 32);
        } else if (code >= 97 && code <= 122) {
            setBit(s, code - 32);
        }
    }
}

function setBit(s: CharSet, code: number): void {
    if (code < 32) {
        s.w0 = (s.w0 | (1 << code)) >>> 0;
    } else if (code < 64) {
        s.w1 = (s.w1 | (1 << (code - 32))) >>> 0;
    } else if (code < 96) {
        s.w2 = (s.w2 | (1 << (code - 64))) >>> 0;
    } else {
        s.w3 = (s.w3 | (1 << (code - 96))) >>> 0;
    }
}

function addRange(s: CharSet, start: number, end: number, ignoreCase: boolean): void {
    const lo = Math.min(start, end);
    const hi = Math.max(start, end);
    const asciiHi = Math.min(hi, 127);
    for (let c = Math.max(lo, 0); c <= asciiHi; c++) {
        addCode(s, c, ignoreCase);
    }
    if (hi >= 128) {
        s.nonAsciiMask = NON_ASCII_ALL;
    }
}

function unionInto(target: CharSet, source: CharSet): void {
    target.w0 = (target.w0 | source.w0) >>> 0;
    target.w1 = (target.w1 | source.w1) >>> 0;
    target.w2 = (target.w2 | source.w2) >>> 0;
    target.w3 = (target.w3 | source.w3) >>> 0;
    target.nonAsciiMask = (target.nonAsciiMask | source.nonAsciiMask) & NON_ASCII_ALL;
}

function invertSet(s: CharSet): CharSet {
    return {
        w0: (~s.w0) >>> 0,
        w1: (~s.w1) >>> 0,
        w2: (~s.w2) >>> 0,
        w3: (~s.w3) >>> 0,
        nonAsciiMask: (~s.nonAsciiMask) & NON_ASCII_ALL
    };
}

function setsOverlap(a: CharSet, b: CharSet): boolean {
    if ((a.nonAsciiMask & b.nonAsciiMask) !== 0) {
        return true;
    }
    return ((a.w0 & b.w0) | (a.w1 & b.w1) | (a.w2 & b.w2) | (a.w3 & b.w3)) !== 0;
}

function popcount32(x: number): number {
    let v = x >>> 0;
    v = v - ((v >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function setSizeAscii(s: CharSet): number {
    return popcount32(s.w0) + popcount32(s.w1) + popcount32(s.w2) + popcount32(s.w3);
}

function isEmptySet(s: CharSet): boolean {
    return s.w0 === 0 && s.w1 === 0 && s.w2 === 0 && s.w3 === 0 && s.nonAsciiMask === 0;
}

function digitSet(): CharSet {
    const s = emptySet();
    addRange(s, 48, 57, false);
    return s;
}

function wordSet(): CharSet {
    const s = emptySet();
    addRange(s, 48, 57, false);
    addRange(s, 65, 90, false);
    addRange(s, 97, 122, false);
    addCode(s, 95, false); // _
    return s;
}

function spaceSet(): CharSet {
    const s = emptySet();
    for (const c of [9, 10, 11, 12, 13, 32]) {
        addCode(s, c, false);
    }
    s.nonAsciiMask = NON_ASCII_SPACE; // Unicode whitespace
    return s;
}

function unicodePropertyClassSet(propName: string, negated: boolean): CharSet {
    let base: CharSet;
    switch (propName) {
        case 'L':
        case 'Letter': {
            base = emptySet();
            addRange(base, 65, 90, false);
            addRange(base, 97, 122, false);
            base.nonAsciiMask = NON_ASCII_WORD_NON_DIGIT;
            break;
        }
        case 'N':
        case 'Number': {
            base = emptySet();
            addRange(base, 48, 57, false);
            base.nonAsciiMask = NON_ASCII_DIGIT | NON_ASCII_WORD_NON_DIGIT;
            break;
        }
        case 'Nd':
        case 'Decimal_Number': {
            base = emptySet();
            addRange(base, 48, 57, false);
            base.nonAsciiMask = NON_ASCII_DIGIT;
            break;
        }
        default:
            return fullSet();
    }
    return negated ? invertSet(base) : base;
}

function dotSet(): CharSet {
    const s = fullSet();
    // `.` without `s` flag excludes \n (10) and \r (13)
    s.w0 = (s.w0 & ~((1 << 10) | (1 << 13))) >>> 0;
    return s;
}

function escapeClassSet(ch: string, ignoreCase: boolean): CharSet | null {
    switch (ch) {
        case 'd': return digitSet();
        case 'D': return invertSet(digitSet());
        case 'w': return wordSet();
        case 'W': return invertSet(wordSet());
        case 's': return spaceSet();
        case 'S': return invertSet(spaceSet());
        case 't': { const s = emptySet(); addCode(s, 9, false); return s; }
        case 'n': { const s = emptySet(); addCode(s, 10, false); return s; }
        case 'v': { const s = emptySet(); addCode(s, 11, false); return s; }
        case 'f': { const s = emptySet(); addCode(s, 12, false); return s; }
        case 'r': { const s = emptySet(); addCode(s, 13, false); return s; }
        case '0': { const s = emptySet(); addCode(s, 0, false); return s; }
        default: {
            const s = emptySet();
            addCode(s, ch.charCodeAt(0), ignoreCase);
            return s;
        }
    }
}

// ---------------------------------------------------------------------------
// Recursive-Descent RegExp AST
// ---------------------------------------------------------------------------

type AstNode =
    | { kind: 'empty' }
    | { kind: 'anchor' }
    | { kind: 'literal'; char: string; chars: CharSet }
    | { kind: 'charClass'; chars: CharSet; isDot: boolean }
    | { kind: 'backref' }
    | { kind: 'sequence'; items: AstNode[] }
    | { kind: 'alternation'; branches: AstNode[] }
    | { kind: 'group'; body: AstNode; isAssertion: boolean }
    | { kind: 'quantifier'; body: AstNode; min: number; max: number };

interface NodeSummary {
    firstSet: CharSet;
    lastSet: CharSet;
    allChars: CharSet;
    canMatchEmpty: boolean;
    hasQuantifier: boolean;
    hasUnboundedQuantifier: boolean;
    hasVariableQuantifier: boolean;
    hasBackref: boolean;
    pureLiteral: string | null;
    isSelfDelimited: boolean;
}

class RegexParser {
    private pos = 0;
    private depth = 0;
    public quantifierCount = 0;
    public maxFiniteBound = 0;
    public maxDepthSeen = 0;

    constructor(private readonly src: string, private readonly ignoreCase: boolean) {}

    public parse(): AstNode {
        return this.parseAlternation(false);
    }

    private parseAlternation(inGroup: boolean): AstNode {
        const branches: AstNode[] = [this.parseSequence(inGroup)];
        while (this.pos < this.src.length && this.src[this.pos] === '|') {
            this.pos++;
            branches.push(this.parseSequence(inGroup));
        }
        return branches.length === 1 ? branches[0] : { kind: 'alternation', branches };
    }

    private parseSequence(inGroup: boolean): AstNode {
        const items: AstNode[] = [];
        while (this.pos < this.src.length) {
            const ch = this.src[this.pos];
            if (ch === '|') {
                break;
            }
            if (ch === ')' && inGroup) {
                break;
            }
            const atom = this.parseAtom();
            const quantified = this.parseQuantifierSuffix(atom);
            items.push(quantified);
        }
        if (items.length === 0) {
            return { kind: 'empty' };
        }
        return items.length === 1 ? items[0] : { kind: 'sequence', items };
    }

    private parseAtom(): AstNode {
        const ch = this.src[this.pos];

        if (ch === '^' || ch === '$') {
            this.pos++;
            return { kind: 'anchor' };
        }

        if (ch === '.') {
            this.pos++;
            return { kind: 'charClass', chars: dotSet(), isDot: true };
        }

        if (ch === '[') {
            return this.parseCharClass();
        }

        if (ch === '(') {
            return this.parseGroup();
        }

        if (ch === '\\') {
            return this.parseEscape();
        }

        this.pos++;
        const chars = emptySet();
        addCode(chars, ch.charCodeAt(0), this.ignoreCase);
        return { kind: 'literal', char: ch, chars };
    }

    private parseGroup(): AstNode {
        this.pos++; // consume '('
        this.depth++;
        if (this.depth > this.maxDepthSeen) {
            this.maxDepthSeen = this.depth;
        }

        let isAssertion = false;
        if (this.pos < this.src.length && this.src[this.pos] === '?') {
            const rest = this.src.slice(this.pos + 1);
            if (rest.startsWith(':')) {
                this.pos += 2;
            } else if (rest.startsWith('=') || rest.startsWith('!')) {
                this.pos += 2;
                isAssertion = true;
            } else if (rest.startsWith('<=') || rest.startsWith('<!')) {
                this.pos += 3;
                isAssertion = true;
            } else if (rest.startsWith('<')) {
                // JS named capture `(?<name>...)`
                const closeIdx = this.src.indexOf('>', this.pos + 2);
                if (closeIdx !== -1) {
                    this.pos = closeIdx + 1;
                } else {
                    this.pos += 2;
                }
            } else if (rest.startsWith('P<')) {
                // Python named capture `(?P<name>...)`
                const closeIdx = this.src.indexOf('>', this.pos + 3);
                if (closeIdx !== -1) {
                    this.pos = closeIdx + 1;
                } else {
                    this.pos += 3;
                }
            } else {
                // Inline modifier flags like `(?i:...)` or `(?i)`
                const modMatch = /^\?([a-zA-Z-]+)(:|\))/.exec(this.src.slice(this.pos));
                if (modMatch) {
                    this.pos += 1 + modMatch[1].length + (modMatch[2] === ':' ? 1 : 0);
                } else {
                    this.pos++;
                }
            }
        }

        const body = this.depth <= SAFE_REGEX_LIMITS.maxNestingDepth + 2
            ? this.parseAlternation(true)
            : { kind: 'empty' as const };

        if (this.pos < this.src.length && this.src[this.pos] === ')') {
            this.pos++;
        }
        this.depth--;
        return { kind: 'group', body, isAssertion };
    }

    private parseCharClass(): AstNode {
        this.pos++; // consume '['
        let negated = false;
        if (this.pos < this.src.length && this.src[this.pos] === '^') {
            negated = true;
            this.pos++;
        }

        const set = emptySet();
        let first = true;
        let prevCode: number | null = null;

        while (this.pos < this.src.length) {
            const ch = this.src[this.pos];
            if (ch === ']' && !first) {
                this.pos++;
                break;
            }
            first = false;

            if (ch === '-' && prevCode !== null && this.pos + 1 < this.src.length && this.src[this.pos + 1] !== ']') {
                this.pos++; // consume '-'
                const endCode = this.readCharClassSingleCode();
                if (endCode !== null) {
                    addRange(set, prevCode, endCode, this.ignoreCase);
                } else {
                    addCode(set, 45, false); // '-'
                }
                prevCode = null;
                continue;
            }

            if (ch === '\\' && this.pos + 1 < this.src.length) {
                const next = this.src[this.pos + 1];
                if ('dDwWsS'.includes(next)) {
                    this.pos += 2;
                    const esc = escapeClassSet(next, this.ignoreCase);
                    if (esc) {
                        unionInto(set, esc);
                    }
                    prevCode = null;
                    continue;
                }
                if ((next === 'p' || next === 'P') && this.src[this.pos + 2] === '{') {
                    const close = this.src.indexOf('}', this.pos + 3);
                    if (close !== -1) {
                        const propName = this.src.slice(this.pos + 3, close);
                        this.pos = close + 1;
                        unionInto(set, unicodePropertyClassSet(propName, next === 'P'));
                        prevCode = null;
                        continue;
                    }
                }
                const code = this.readCharClassSingleCode();
                if (code !== null) {
                    addCode(set, code, this.ignoreCase);
                    prevCode = code;
                }
                continue;
            }

            const code = ch.charCodeAt(0);
            this.pos++;
            addCode(set, code, this.ignoreCase);
            prevCode = code;
        }

        return { kind: 'charClass', chars: negated ? invertSet(set) : set, isDot: false };
    }

    private readCharClassSingleCode(): number | null {
        if (this.pos >= this.src.length) {
            return null;
        }
        const ch = this.src[this.pos];
        if (ch !== '\\') {
            this.pos++;
            return ch.charCodeAt(0);
        }
        this.pos++; // consume '\'
        if (this.pos >= this.src.length) {
            return 92;
        }
        const esc = this.src[this.pos];
        this.pos++;
        switch (esc) {
            case 't': return 9;
            case 'n': return 10;
            case 'v': return 11;
            case 'f': return 12;
            case 'r': return 13;
            case '0': return 0;
            case 'x': {
                const hex = this.src.slice(this.pos, this.pos + 2);
                if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                    this.pos += 2;
                    return parseInt(hex, 16);
                }
                return 120;
            }
            case 'u': {
                if (this.src[this.pos] === '{') {
                    const close = this.src.indexOf('}', this.pos + 1);
                    if (close !== -1) {
                        const hex = this.src.slice(this.pos + 1, close);
                        if (/^[0-9a-fA-F]+$/.test(hex)) {
                            this.pos = close + 1;
                            return parseInt(hex, 16);
                        }
                    }
                }
                const hex = this.src.slice(this.pos, this.pos + 4);
                if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                    this.pos += 4;
                    return parseInt(hex, 16);
                }
                return 117;
            }
            default:
                return esc.charCodeAt(0);
        }
    }

    private parseEscape(): AstNode {
        this.pos++; // consume '\'
        if (this.pos >= this.src.length) {
            const chars = emptySet();
            addCode(chars, 92, false);
            return { kind: 'literal', char: '\\', chars };
        }
        const esc = this.src[this.pos];
        this.pos++;

        if (esc === 'b' || esc === 'B') {
            return { kind: 'anchor' };
        }
        if (esc >= '1' && esc <= '9') {
            while (this.pos < this.src.length && this.src[this.pos] >= '0' && this.src[this.pos] <= '9') {
                this.pos++;
            }
            return { kind: 'backref' };
        }
        if (esc === 'k' && this.src[this.pos] === '<') {
            const close = this.src.indexOf('>', this.pos + 1);
            if (close !== -1) {
                this.pos = close + 1;
                return { kind: 'backref' };
            }
        }
        if (esc === 'p' || esc === 'P') {
            let propName = '';
            if (this.src[this.pos] === '{') {
                const close = this.src.indexOf('}', this.pos + 1);
                if (close !== -1) {
                    propName = this.src.slice(this.pos + 1, close);
                    this.pos = close + 1;
                }
            }
            return {
                kind: 'charClass',
                chars: propName ? unicodePropertyClassSet(propName, esc === 'P') : fullSet(),
                isDot: false
            };
        }
        if ('dDwWsS'.includes(esc)) {
            return { kind: 'charClass', chars: escapeClassSet(esc, this.ignoreCase) || fullSet(), isDot: false };
        }
        if (esc === 'x') {
            const hex = this.src.slice(this.pos, this.pos + 2);
            if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                this.pos += 2;
                const code = parseInt(hex, 16);
                const chars = emptySet();
                addCode(chars, code, this.ignoreCase);
                return { kind: 'literal', char: String.fromCharCode(code), chars };
            }
        }
        if (esc === 'u') {
            const hex = this.src.slice(this.pos, this.pos + 4);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                this.pos += 4;
                const code = parseInt(hex, 16);
                const chars = emptySet();
                addCode(chars, code, this.ignoreCase);
                return { kind: 'literal', char: String.fromCharCode(code), chars };
            }
        }

        const chars = escapeClassSet(esc, this.ignoreCase) || emptySet();
        const litChar = esc === 't' ? '\t' : esc === 'n' ? '\n' : esc === 'r' ? '\r' : esc;
        return { kind: 'literal', char: litChar, chars };
    }

    private parseQuantifierSuffix(atom: AstNode): AstNode {
        if (this.pos >= this.src.length) {
            return atom;
        }
        const ch = this.src[this.pos];
        let min = 1;
        let max = 1;
        let matched = false;

        if (ch === '*') {
            min = 0;
            max = Infinity;
            this.pos++;
            matched = true;
        } else if (ch === '+') {
            min = 1;
            max = Infinity;
            this.pos++;
            matched = true;
        } else if (ch === '?') {
            min = 0;
            max = 1;
            this.pos++;
            matched = true;
        } else if (ch === '{') {
            const braceMatch = /^\{(\d+)(?:,(\d*))?\}/.exec(this.src.slice(this.pos));
            if (braceMatch) {
                min = parseInt(braceMatch[1], 10);
                if (braceMatch[2] === undefined) {
                    max = min;
                } else if (braceMatch[2] === '') {
                    max = Infinity;
                } else {
                    max = parseInt(braceMatch[2], 10);
                }
                this.pos += braceMatch[0].length;
                matched = true;
                if (Number.isFinite(max) && max > this.maxFiniteBound) {
                    this.maxFiniteBound = max;
                }
                if (min > this.maxFiniteBound) {
                    this.maxFiniteBound = min;
                }
            }
        }

        if (!matched) {
            return atom;
        }

        // Consume optional lazy modifier `?`
        if (this.pos < this.src.length && this.src[this.pos] === '?') {
            this.pos++;
        }

        this.quantifierCount++;
        return { kind: 'quantifier', body: atom, min, max };
    }
}

// ---------------------------------------------------------------------------
// AST Analysis & Static Backtracking Risk Detection
// ---------------------------------------------------------------------------

function summarizeNode(node: AstNode): NodeSummary {
    switch (node.kind) {
        case 'empty':
        case 'anchor':
            return {
                firstSet: emptySet(),
                lastSet: emptySet(),
                allChars: emptySet(),
                canMatchEmpty: true,
                hasQuantifier: false,
                hasUnboundedQuantifier: false,
                hasVariableQuantifier: false,
                hasBackref: false,
                pureLiteral: '',
                isSelfDelimited: false
            };

        case 'literal':
            return {
                firstSet: cloneSet(node.chars),
                lastSet: cloneSet(node.chars),
                allChars: cloneSet(node.chars),
                canMatchEmpty: false,
                hasQuantifier: false,
                hasUnboundedQuantifier: false,
                hasVariableQuantifier: false,
                hasBackref: false,
                pureLiteral: node.char,
                isSelfDelimited: false
            };

        case 'charClass':
            return {
                firstSet: cloneSet(node.chars),
                lastSet: cloneSet(node.chars),
                allChars: cloneSet(node.chars),
                canMatchEmpty: false,
                hasQuantifier: false,
                hasUnboundedQuantifier: false,
                hasVariableQuantifier: false,
                hasBackref: false,
                pureLiteral: null,
                isSelfDelimited: false
            };

        case 'backref':
            return {
                firstSet: fullSet(),
                lastSet: fullSet(),
                allChars: fullSet(),
                canMatchEmpty: true,
                hasQuantifier: false,
                hasUnboundedQuantifier: false,
                hasVariableQuantifier: false,
                hasBackref: true,
                pureLiteral: null,
                isSelfDelimited: false
            };

        case 'group': {
            if (node.isAssertion) {
                const inner = summarizeNode(node.body);
                return {
                    firstSet: emptySet(),
                    lastSet: emptySet(),
                    allChars: emptySet(),
                    canMatchEmpty: true,
                    hasQuantifier: inner.hasQuantifier,
                    hasUnboundedQuantifier: inner.hasUnboundedQuantifier,
                    hasVariableQuantifier: inner.hasVariableQuantifier,
                    hasBackref: inner.hasBackref,
                    pureLiteral: null,
                    isSelfDelimited: false
                };
            }
            return summarizeNode(node.body);
        }

        case 'sequence': {
            const firstSet = emptySet();
            const lastSet = emptySet();
            const allChars = emptySet();
            let canMatchEmpty = true;
            let hasQuantifier = false;
            let hasUnboundedQuantifier = false;
            let hasVariableQuantifier = false;
            let hasBackref = false;
            let pureLiteral: string | null = '';

            const subSummaries = node.items.map(item => summarizeNode(item));
            for (const sub of subSummaries) {
                if (canMatchEmpty) {
                    unionInto(firstSet, sub.firstSet);
                }
                unionInto(allChars, sub.allChars);
                canMatchEmpty = canMatchEmpty && sub.canMatchEmpty;
                hasQuantifier = hasQuantifier || sub.hasQuantifier;
                hasUnboundedQuantifier = hasUnboundedQuantifier || sub.hasUnboundedQuantifier;
                hasVariableQuantifier = hasVariableQuantifier || sub.hasVariableQuantifier;
                hasBackref = hasBackref || sub.hasBackref;
                if (pureLiteral !== null && sub.pureLiteral !== null) {
                    pureLiteral += sub.pureLiteral;
                } else {
                    pureLiteral = null;
                }
            }
            for (let i = subSummaries.length - 1; i >= 0; i--) {
                unionInto(lastSet, subSummaries[i].lastSet);
                if (!subSummaries[i].canMatchEmpty) {
                    break;
                }
            }

            // Detect self-delimited bracketed token like `<[^<>]+>` or `"[^"]+"`
            let isSelfDelimited = false;
            if (node.items.length === 3) {
                const open = node.items[0];
                const mid = node.items[1];
                const close = node.items[2];
                if (
                    open.kind === 'literal' &&
                    close.kind === 'literal' &&
                    mid.kind === 'quantifier' &&
                    mid.body.kind === 'charClass' &&
                    !setsOverlap(mid.body.chars, open.chars) &&
                    !setsOverlap(mid.body.chars, close.chars)
                ) {
                    isSelfDelimited = true;
                }
            }

            return {
                firstSet,
                lastSet,
                allChars,
                canMatchEmpty,
                hasQuantifier,
                hasUnboundedQuantifier,
                hasVariableQuantifier,
                hasBackref,
                pureLiteral,
                isSelfDelimited
            };
        }

        case 'alternation': {
            const firstSet = emptySet();
            const lastSet = emptySet();
            const allChars = emptySet();
            let canMatchEmpty = false;
            let hasQuantifier = false;
            let hasUnboundedQuantifier = false;
            let hasVariableQuantifier = false;
            let hasBackref = false;

            for (const branch of node.branches) {
                const sub = summarizeNode(branch);
                unionInto(firstSet, sub.firstSet);
                unionInto(lastSet, sub.lastSet);
                unionInto(allChars, sub.allChars);
                canMatchEmpty = canMatchEmpty || sub.canMatchEmpty;
                hasQuantifier = hasQuantifier || sub.hasQuantifier;
                hasUnboundedQuantifier = hasUnboundedQuantifier || sub.hasUnboundedQuantifier;
                hasVariableQuantifier = hasVariableQuantifier || sub.hasVariableQuantifier;
                hasBackref = hasBackref || sub.hasBackref;
            }

            return {
                firstSet,
                lastSet,
                allChars,
                canMatchEmpty,
                hasQuantifier,
                hasUnboundedQuantifier,
                hasVariableQuantifier,
                hasBackref,
                pureLiteral: null,
                isSelfDelimited: false
            };
        }

        case 'quantifier': {
            const sub = summarizeNode(node.body);
            const isUnbounded = node.max === Infinity;
            const isVariable = node.max > node.min && node.max > 1;
            return {
                firstSet: sub.firstSet,
                lastSet: sub.lastSet,
                allChars: sub.allChars,
                canMatchEmpty: node.min === 0 || sub.canMatchEmpty,
                hasQuantifier: true,
                hasUnboundedQuantifier: sub.hasUnboundedQuantifier || isUnbounded,
                hasVariableQuantifier: sub.hasVariableQuantifier || isVariable,
                hasBackref: sub.hasBackref,
                pureLiteral: null,
                isSelfDelimited: false
            };
        }
    }
}

function unwrapGroup(node: AstNode): AstNode {
    let cur = node;
    while (cur.kind === 'group' && !cur.isAssertion) {
        cur = cur.body;
    }
    return cur;
}

function isBroadWildcardQuantifier(node: AstNode): boolean {
    const unwrapped = unwrapGroup(node);
    if (unwrapped.kind !== 'quantifier' || unwrapped.max !== Infinity) {
        return false;
    }
    const inner = unwrapGroup(unwrapped.body);
    if (inner.kind !== 'charClass') {
        return false;
    }
    // Broad wildcards: `.` or large character classes like `[^/]*`, `\S+`, `\W+` (>= 64 ASCII chars)
    return inner.isDot || setSizeAscii(inner.chars) >= 64;
}

/**
 * Checks whether a sequence repeated by an outer quantifier has a mandatory
 * delimiter that prevents two iterations from ambiguity-splitting input characters.
 * Examples that return true (linear O(N)):
 * - `(?:[a-z]+\.)+` -> `.` is mandatory and disjoint from `[a-z]`
 * - `(?:\s*,\s*(?:<[^<>]+>|\w+))*` -> `,` is mandatory and disjoint from `\s`, `\w`, and `<`
 * - `(?:a+b+)+` -> both `a` and `b` are mandatory and mutually disjoint
 */
function hasDisjointMandatoryBarrier(body: AstNode): boolean {
    const unwrapped = unwrapGroup(body);
    if (unwrapped.kind !== 'sequence' || unwrapped.items.length < 2) {
        return false;
    }

    const itemSummaries = unwrapped.items.map(item => ({
        node: unwrapGroup(item),
        summary: summarizeNode(item)
    }));

    // Collect mandatory non-empty non-quantified separator tokens (or mandatory disjoint runs)
    const mandatoryTokens = itemSummaries.filter(
        entry => !entry.summary.canMatchEmpty && !isEmptySet(entry.summary.allChars)
    );
    if (mandatoryTokens.length === 0) {
        return false;
    }

    // Check if there exists at least one mandatory fixed token (non-variable) disjoint from
    // every variable-length element in the sequence (accounting for self-delimited atoms like `<[^<>]+>`).
    for (const candidate of mandatoryTokens) {
        if (candidate.summary.hasVariableQuantifier || candidate.summary.hasUnboundedQuantifier) {
            continue;
        }
        const barrierChars = candidate.summary.allChars;
        let blocksAllAmbiguity = true;

        for (const entry of itemSummaries) {
            if (entry === candidate) {
                continue;
            }
            if (!entry.summary.hasVariableQuantifier && !entry.summary.hasUnboundedQuantifier) {
                continue;
            }
            if (overlapsBarrier(entry.node, entry.summary, barrierChars)) {
                blocksAllAmbiguity = false;
                break;
            }
        }

        if (blocksAllAmbiguity) {
            // Also verify the wrap-around boundary (last item -> first item across iterations)
            // cannot ambiguity-split a variable run (e.g. `(\w+,\w+)+` has `\w+` on both ends).
            const candidateIdx = itemSummaries.indexOf(candidate);
            const headItems = itemSummaries.slice(0, candidateIdx);
            const tailItems = itemSummaries.slice(candidateIdx + 1);
            const headHasVar = headItems.some(e => e.summary.hasVariableQuantifier || e.summary.hasUnboundedQuantifier);
            const tailHasVar = tailItems.some(e => e.summary.hasVariableQuantifier || e.summary.hasUnboundedQuantifier);
            if (!headHasVar || !tailHasVar) {
                return true;
            }
            const headFirst = emptySet();
            for (const h of headItems) {
                unionInto(headFirst, h.summary.firstSet);
                if (!h.summary.canMatchEmpty) {
                    break;
                }
            }
            const tailLast = emptySet();
            for (let t = tailItems.length - 1; t >= 0; t--) {
                unionInto(tailLast, tailItems[t].summary.lastSet);
                if (!tailItems[t].summary.canMatchEmpty) {
                    break;
                }
            }
            if (!setsOverlap(headFirst, tailLast)) {
                return true;
            }
        }
    }

    // Also allow sequences of two or more mandatory mutually-disjoint variable runs like `(?:a+b+)+`
    const variableMandatory = itemSummaries.filter(
        entry => !entry.summary.canMatchEmpty && (entry.summary.hasVariableQuantifier || entry.summary.hasUnboundedQuantifier)
    );
    if (variableMandatory.length === itemSummaries.length && variableMandatory.length >= 2) {
        for (let i = 0; i < variableMandatory.length; i++) {
            const next = variableMandatory[(i + 1) % variableMandatory.length];
            if (setsOverlap(variableMandatory[i].summary.allChars, next.summary.allChars)) {
                return false;
            }
        }
        return true;
    }

    return false;
}

function overlapsBarrier(node: AstNode, summary: NodeSummary, barrierChars: CharSet): boolean {
    const unwrapped = unwrapGroup(node);
    if (summary.isSelfDelimited) {
        // Self-delimited atoms like `<[^<>]+>` only start at their opening delimiter
        return setsOverlap(summary.firstSet, barrierChars);
    }
    if (unwrapped.kind === 'alternation') {
        return unwrapped.branches.some(branch => {
            const bs = summarizeNode(branch);
            return overlapsBarrier(branch, bs, barrierChars);
        });
    }
    if (unwrapped.kind === 'quantifier' && unwrapped.max === 1 && unwrapped.min === 0) {
        return overlapsBarrier(unwrapped.body, summarizeNode(unwrapped.body), barrierChars);
    }
    return setsOverlap(summary.allChars, barrierChars);
}

function alternationHasOverlap(branches: AstNode[], ignoreCase: boolean): boolean {
    const summaries = branches.map(b => summarizeNode(b));
    for (let i = 0; i < branches.length; i++) {
        for (let j = i + 1; j < branches.length; j++) {
            const a = summaries[i];
            const b = summaries[j];
            if (a.canMatchEmpty || b.canMatchEmpty) {
                return true;
            }
            if (!setsOverlap(a.firstSet, b.firstSet)) {
                continue;
            }
            // If both branches are pure literal strings (e.g. `create|cancel`), they only
            // cause exponential repetition if one is a prefix of the other (e.g. `a|aa`, `foo|foobar`).
            if (a.pureLiteral !== null && b.pureLiteral !== null) {
                const la = ignoreCase ? a.pureLiteral.toLowerCase() : a.pureLiteral;
                const lb = ignoreCase ? b.pureLiteral.toLowerCase() : b.pureLiteral;
                if (la.startsWith(lb) || lb.startsWith(la)) {
                    return true;
                }
                continue;
            }
            return true;
        }
    }
    return false;
}

function checkAstSafety(
    node: AstNode,
    ignoreCase: boolean,
    strictWildcards: boolean
): RegexSafetyIssue | undefined {
    switch (node.kind) {
        case 'empty':
        case 'anchor':
        case 'literal':
        case 'charClass':
        case 'backref':
            return undefined;

        case 'group':
            return checkAstSafety(node.body, ignoreCase, strictWildcards);

        case 'alternation':
            for (const branch of node.branches) {
                const issue = checkAstSafety(branch, ignoreCase, strictWildcards);
                if (issue) {
                    return issue;
                }
            }
            return undefined;

        case 'sequence': {
            // Check each child recursively first
            for (const item of node.items) {
                const issue = checkAstSafety(item, ignoreCase, strictWildcards);
                if (issue) {
                    return issue;
                }
            }

            // Check adjacent (or optionally-separated) overlapping unbounded quantifiers (e.g. `a+a+`, `\w+\s*\w+`, `.*.*`)
            for (let i = 0; i < node.items.length; i++) {
                const cur = unwrapGroup(node.items[i]);
                if (cur.kind !== 'quantifier' || cur.max !== Infinity) {
                    continue;
                }
                const curSummary = summarizeNode(cur.body);
                if (isEmptySet(curSummary.allChars)) {
                    continue;
                }

                for (let j = i + 1; j < node.items.length; j++) {
                    const nextNode = unwrapGroup(node.items[j]);
                    const nextSummary = summarizeNode(nextNode);
                    if (nextNode.kind === 'quantifier' && nextNode.max === Infinity) {
                        const nextBodySummary = summarizeNode(nextNode.body);
                        if (nextBodySummary.canMatchEmpty || setsOverlap(curSummary.lastSet, nextBodySummary.firstSet)) {
                            return {
                                code: 'adjacent_overlapping_quantifiers',
                                message: 'Adjacent overlapping unbounded quantifiers can cause polynomial backtracking on non-matching input.'
                            };
                        }
                    }
                    if (!nextSummary.canMatchEmpty) {
                        break;
                    }
                }
            }

            // In user-authored `re` and glob patterns, flag excessive separated broad wildcards (`> 3`)
            if (strictWildcards) {
                let wildcardsInSeq = 0;
                for (const item of node.items) {
                    if (isBroadWildcardQuantifier(item)) {
                        wildcardsInSeq++;
                    }
                }
                if (wildcardsInSeq > SAFE_REGEX_LIMITS.maxReWildcardCount) {
                    return {
                        code: 'excessive_wildcards',
                        message: `Pattern contains ${wildcardsInSeq} unbounded wildcards (limit: ${SAFE_REGEX_LIMITS.maxReWildcardCount}), which can backtrack severely on long non-matching text.`
                    };
                }
            }

            return undefined;
        }

        case 'quantifier': {
            const bodyIssue = checkAstSafety(node.body, ignoreCase, strictWildcards);
            if (bodyIssue) {
                return bodyIssue;
            }

            const isHighRiskOuter = node.max === Infinity || (node.max >= 10 && node.max > node.min);
            if (!isHighRiskOuter) {
                return undefined;
            }

            const bodySummary = summarizeNode(node.body);

            if (bodySummary.hasBackref) {
                return {
                    code: 'quantified_backreference',
                    message: 'Quantified backreferences are rejected because they can trigger exponential backtracking.'
                };
            }

            if (
                node.max === Infinity &&
                bodySummary.canMatchEmpty &&
                (bodySummary.hasQuantifier || unwrapGroup(node.body).kind === 'alternation' || node.body.kind === 'group')
            ) {
                return {
                    code: 'nullable_quantifier',
                    message: 'Unbounded quantifier wraps a sub-expression that can match empty text (e.g. `(a*)+` or `(a?)+`).'
                };
            }

            if (bodySummary.hasUnboundedQuantifier || bodySummary.hasVariableQuantifier) {
                if (!hasDisjointMandatoryBarrier(node.body)) {
                    return {
                        code: 'nested_quantifier',
                        message: 'Nested quantifiers without a disjoint mandatory delimiter can cause catastrophic exponential backtracking.'
                    };
                }
            }

            const unwrappedBody = unwrapGroup(node.body);
            if (
                node.max === Infinity &&
                unwrappedBody.kind === 'alternation' &&
                alternationHasOverlap(unwrappedBody.branches, ignoreCase)
            ) {
                return {
                    code: 'overlapping_alternation',
                    message: 'Overlapping alternation branches inside an unbounded quantifier (e.g. `(a|aa)+`) can cause exponential backtracking.'
                };
            }

            return undefined;
        }
    }
}

function countUnboundedWildcards(node: AstNode): number {
    if (isBroadWildcardQuantifier(node)) {
        return 1;
    }
    switch (node.kind) {
        case 'group':
        case 'quantifier':
            return countUnboundedWildcards(node.body);
        case 'sequence':
            return node.items.reduce((sum, item) => sum + countUnboundedWildcards(item), 0);
        case 'alternation':
            return node.branches.reduce((max, b) => Math.max(max, countUnboundedWildcards(b)), 0);
        default:
            return 0;
    }
}

/**
 * Extracts ordered mandatory literal substrings from the top-level sequence of an AST.
 * Used as an O(N) pre-filter before running regex matching on long non-matching text.
 */
function extractRequiredLiterals(node: AstNode, ignoreCase: boolean): string[] {
    const unwrapped = unwrapGroup(node);
    if (unwrapped.kind === 'literal') {
        const val = ignoreCase ? unwrapped.char.toLowerCase() : unwrapped.char;
        return val.length >= 2 ? [val] : [];
    }
    if (unwrapped.kind !== 'sequence') {
        return [];
    }

    const literals: string[] = [];
    let buf = '';
    const flush = () => {
        if (buf.length >= 2) {
            literals.push(ignoreCase ? buf.toLowerCase() : buf);
        }
        buf = '';
    };

    for (const item of unwrapped.items) {
        const u = unwrapGroup(item);
        if (u.kind === 'literal') {
            buf += u.char;
        } else if (u.kind === 'anchor' || u.kind === 'empty') {
            // Anchors do not break literal contiguity
            continue;
        } else {
            flush();
        }
    }
    flush();
    return literals;
}

/**
 * Performs static safety analysis on a RegExp pattern source string without executing it.
 */
export function analyzeRegexSafety(
    patternSource: string,
    options: { ignoreCase?: boolean; strictWildcards?: boolean } = {}
): SafeRegexAnalysis {
    const ignoreCase = options.ignoreCase ?? true;
    const strictWildcards = options.strictWildcards ?? true;

    if (patternSource.length > SAFE_REGEX_LIMITS.maxPatternLength) {
        return {
            safe: false,
            issue: {
                code: 'pattern_too_long',
                message: `Pattern length (${patternSource.length}) exceeds safe limit (${SAFE_REGEX_LIMITS.maxPatternLength} characters).`
            },
            unboundedWildcardCount: 0,
            requiredLiterals: []
        };
    }

    const parser = new RegexParser(patternSource, ignoreCase);
    const ast = parser.parse();

    if (parser.maxDepthSeen > SAFE_REGEX_LIMITS.maxNestingDepth) {
        return {
            safe: false,
            issue: {
                code: 'excessive_nesting',
                message: `Pattern group nesting depth (${parser.maxDepthSeen}) exceeds safe limit (${SAFE_REGEX_LIMITS.maxNestingDepth}).`
            },
            unboundedWildcardCount: 0,
            requiredLiterals: []
        };
    }

    if (parser.quantifierCount > SAFE_REGEX_LIMITS.maxQuantifierCount) {
        return {
            safe: false,
            issue: {
                code: 'excessive_quantifiers',
                message: `Pattern quantifier count (${parser.quantifierCount}) exceeds safe limit (${SAFE_REGEX_LIMITS.maxQuantifierCount}).`
            },
            unboundedWildcardCount: 0,
            requiredLiterals: []
        };
    }

    if (parser.maxFiniteBound > SAFE_REGEX_LIMITS.maxFiniteQuantifierBound) {
        return {
            safe: false,
            issue: {
                code: 'excessive_repetition_bound',
                message: `Pattern finite repetition bound ({,${parser.maxFiniteBound}}) exceeds safe limit (${SAFE_REGEX_LIMITS.maxFiniteQuantifierBound}).`
            },
            unboundedWildcardCount: 0,
            requiredLiterals: []
        };
    }

    const issue = checkAstSafety(ast, ignoreCase, strictWildcards);
    const unboundedWildcardCount = countUnboundedWildcards(ast);
    const requiredLiterals = extractRequiredLiterals(ast, ignoreCase);

    if (issue) {
        return {
            safe: false,
            issue,
            unboundedWildcardCount,
            requiredLiterals
        };
    }

    return {
        safe: true,
        unboundedWildcardCount,
        requiredLiterals
    };
}

/**
 * Validates and compiles a RegExp safely. Rejects syntactically invalid or
 * ReDoS-vulnerable patterns before returning a RegExp instance.
 */
export function compileSafeRegex(
    patternSource: string,
    options: SafeRegexCompileOptions = {}
): SafeRegexCompileResult {
    const flags = options.flags ?? 'i';
    const ignoreCase = flags.includes('i');
    const strictWildcards = options.strictWildcards ?? true;
    const analysis = analyzeRegexSafety(patternSource, { ignoreCase, strictWildcards });

    if (!analysis.safe) {
        return {
            ok: false,
            issue: analysis.issue,
            unboundedWildcardCount: analysis.unboundedWildcardCount,
            requiredLiterals: analysis.requiredLiterals
        };
    }

    const finalSource = options.anchorFullMatch ? `^${patternSource}$` : patternSource;
    try {
        const regex = new RegExp(finalSource, flags);
        return {
            ok: true,
            regex,
            unboundedWildcardCount: analysis.unboundedWildcardCount,
            requiredLiterals: analysis.requiredLiterals
        };
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
            ok: false,
            issue: {
                code: 'syntax_error',
                message: msg
            },
            unboundedWildcardCount: analysis.unboundedWildcardCount,
            requiredLiterals: analysis.requiredLiterals
        };
    }
}

// ---------------------------------------------------------------------------
// Reusable V8 VM Timeout Isolation for Long or Multi-Wildcard Inputs
// ---------------------------------------------------------------------------

let sharedVmContext: vm.Context | undefined;
let testScript: vm.Script | undefined;
let execScript: vm.Script | undefined;

function getVmRunner(): { ctx: vm.Context; testScript: vm.Script; execScript: vm.Script } {
    if (!sharedVmContext) {
        sharedVmContext = vm.createContext(Object.create(null));
        testScript = new vm.Script('re.test(s)');
        execScript = new vm.Script('re.exec(s)');
    }
    return { ctx: sharedVmContext, testScript: testScript!, execScript: execScript! };
}

function matchesRequiredLiterals(
    input: string,
    requiredLiterals: readonly string[] | undefined,
    caseInsensitive: boolean
): boolean {
    if (!requiredLiterals || requiredLiterals.length === 0) {
        return true;
    }
    const haystack = caseInsensitive ? input.toLowerCase() : input;
    let cursor = 0;
    for (const lit of requiredLiterals) {
        const idx = haystack.indexOf(lit, cursor);
        if (idx === -1) {
            return false;
        }
        cursor = idx + lit.length;
    }
    return true;
}

function shouldIsolateExecution(input: string, options: SafeRegexExecOptions): boolean {
    if (options.forceIsolation) {
        return true;
    }
    if (input.length >= SAFE_REGEX_LIMITS.isolationInputThreshold) {
        return true;
    }
    const wildcards = options.unboundedWildcardCount ?? 0;
    if (wildcards >= 3 && input.length >= 64) {
        return true;
    }
    if (wildcards >= 2 && input.length >= SAFE_REGEX_LIMITS.multiWildcardIsolationThreshold) {
        return true;
    }
    return false;
}

/**
 * Executes `regex.test(input)` with O(N) literal pre-filtering, input length bounds,
 * and V8 VM timeout isolation for long or multi-wildcard inputs.
 * Never returns a silent false match (`matched: true`) on timeout or oversize input.
 */
export function safeRegexTest(
    regex: RegExp,
    input: string,
    options: SafeRegexExecOptions = {}
): SafeRegexMatchResult<boolean> {
    const maxLen = options.maxInputLength ?? SAFE_REGEX_LIMITS.maxInputLength;
    if (input.length > maxLen) {
        return { matched: false, value: false, timedOut: false, abortedReason: 'input_too_long' };
    }

    const caseInsensitive = options.caseInsensitive ?? regex.ignoreCase;
    if (!matchesRequiredLiterals(input, options.requiredLiterals, caseInsensitive)) {
        return { matched: false, value: false, timedOut: false };
    }

    if (regex.global || regex.sticky) {
        regex.lastIndex = 0;
    }

    if (!shouldIsolateExecution(input, options)) {
        const matched = regex.test(input);
        return { matched, value: matched, timedOut: false };
    }

    const timeoutMs = options.timeoutMs ?? SAFE_REGEX_LIMITS.defaultTimeoutMs;
    const { ctx, testScript: script } = getVmRunner();
    ctx.re = regex;
    ctx.s = input;
    try {
        const matched = Boolean(script.runInContext(ctx, { timeout: timeoutMs }));
        return { matched, value: matched, timedOut: false };
    } catch (err: unknown) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            return { matched: false, value: false, timedOut: true, abortedReason: 'runtime_timeout' };
        }
        return { matched: false, value: false, timedOut: false };
    } finally {
        ctx.re = undefined;
        ctx.s = undefined;
    }
}

/**
 * Executes `regex.exec(input)` with O(N) literal pre-filtering, input length bounds,
 * and V8 VM timeout isolation for long or multi-wildcard inputs.
 */
export function safeRegexExec(
    regex: RegExp,
    input: string,
    options: SafeRegexExecOptions = {}
): SafeRegexMatchResult<RegExpExecArray> {
    const maxLen = options.maxInputLength ?? SAFE_REGEX_LIMITS.maxInputLength;
    if (input.length > maxLen) {
        return { matched: false, value: null, timedOut: false, abortedReason: 'input_too_long' };
    }

    const caseInsensitive = options.caseInsensitive ?? regex.ignoreCase;
    if (!matchesRequiredLiterals(input, options.requiredLiterals, caseInsensitive)) {
        return { matched: false, value: null, timedOut: false };
    }

    if (regex.global || regex.sticky) {
        regex.lastIndex = 0;
    }

    if (!shouldIsolateExecution(input, options)) {
        const match = regex.exec(input);
        return { matched: match !== null, value: match, timedOut: false };
    }

    const timeoutMs = options.timeoutMs ?? SAFE_REGEX_LIMITS.defaultTimeoutMs;
    const { ctx, execScript: script } = getVmRunner();
    ctx.re = regex;
    ctx.s = input;
    try {
        const match = script.runInContext(ctx, { timeout: timeoutMs }) as RegExpExecArray | null;
        return { matched: match !== null, value: match, timedOut: false };
    } catch (err: unknown) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
            return { matched: false, value: null, timedOut: true, abortedReason: 'runtime_timeout' };
        }
        return { matched: false, value: null, timedOut: false };
    } finally {
        ctx.re = undefined;
        ctx.s = undefined;
    }
}

/**
 * Normalizes a glob pattern by collapsing redundant consecutive `*` / `**` wildcards
 * before regex compilation so malformed user globs cannot cause ReDoS backtracking.
 */
export function normalizeGlobForSafeRegex(glob: string): string {
    const trimmed = glob.replace(/\\/g, '/').trim();
    if (trimmed.length > SAFE_REGEX_LIMITS.maxGlobLength) {
        return trimmed.slice(0, SAFE_REGEX_LIMITS.maxGlobLength);
    }
    return trimmed
        .replace(/\*{3,}/g, '**')
        .replace(/(?:\*\*\/){2,}/g, '**/');
}
