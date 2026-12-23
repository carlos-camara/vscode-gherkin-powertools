import * as vscode from 'vscode';

import type { Dialect } from '@cucumber/gherkin';

const dialects = require('@cucumber/gherkin/dist/gherkin-languages.json');

type SemanticStepType = 'given' | 'when' | 'then' | 'step';
type BlockKeywordKind = 'feature' | 'background' | 'rule' | 'scenario' | 'scenarioOutline' | 'examples';

export interface LanguageDirectiveInfo {
    readonly rawCode?: string;
    readonly resolvedCode: string;
    readonly isKnown: boolean;
    readonly line?: number;
}

const DIALECT_ENTRIES: ReadonlyArray<readonly [string, Dialect]> = Object.entries(dialects as Record<string, Dialect>);
const DIALECT_BY_LOWER_CODE = new Map<string, { readonly code: string; readonly dialect: Dialect }>(
    DIALECT_ENTRIES.map(([code, dialect]) => [code.toLowerCase(), { code, dialect }])
);

export class DialectService {
    private cache = new Map<string, { version: number, dialect: Dialect }>();
    private anyDialectStepTypeMap: Map<string, 'given' | 'when' | 'then'> | undefined;
    private anyDialectContinuationSet: Set<string> | undefined;

    public getDialect(documentOrText: vscode.TextDocument | string): Dialect {
        if (typeof documentOrText === 'string') {
            return this.detectDialect(documentOrText);
        }
        if (!documentOrText || typeof documentOrText.getText !== 'function') {
            return dialects['en'] as Dialect;
        }
        const key = documentOrText.uri?.toString() ?? '';
        const cached = key ? this.cache.get(key) : undefined;
        if (cached && cached.version === documentOrText.version) {
            return cached.dialect;
        }

        const dialect = this.detectDialect(documentOrText.getText());
        if (key) {
            this.cache.set(key, { version: documentOrText.version, dialect });
        }
        return dialect;
    }

    /**
     * Parses a leading Gherkin `# language: <code>` directive following the official
     * Cucumber Gherkin specification: directives are only recognized in leading blank
     * or comment lines before the first non-comment token (tolerating UTF-8 BOM).
     */
    public detectLanguageDirective(text: string): LanguageDirectiveInfo {
        if (!text) {
            return { resolvedCode: 'en', isKnown: true };
        }
        const normalizedText = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
        const lines = normalizedText.split(/\r?\n/);

        for (let i = 0; i < lines.length; i++) {
            const trimmed = lines[i].trim();
            if (trimmed.length === 0) {
                continue;
            }
            if (!trimmed.startsWith('#')) {
                // Per Gherkin spec, # language: directives cannot appear after feature content begins
                break;
            }
            const match = trimmed.match(/^#\s*language:\s*([a-zA-Z0-9_\-]+)\s*$/);
            if (match && match[1]) {
                const rawCode = match[1];
                const entry = DIALECT_BY_LOWER_CODE.get(rawCode.toLowerCase());
                if (entry) {
                    return {
                        rawCode,
                        resolvedCode: entry.code,
                        isKnown: true,
                        line: i
                    };
                }
                return {
                    rawCode,
                    resolvedCode: 'en',
                    isKnown: false,
                    line: i
                };
            }
        }
        return { resolvedCode: 'en', isKnown: true };
    }

    public detectDialect(text: string): Dialect {
        const info = this.detectLanguageDirective(text);
        return (DIALECT_BY_LOWER_CODE.get(info.resolvedCode.toLowerCase())?.dialect ?? dialects['en']) as Dialect;
    }

    public isSupportedLanguage(code: string): boolean {
        return DIALECT_BY_LOWER_CODE.has(code.trim().toLowerCase());
    }

    public getSupportedLanguageCodes(): string[] {
        return DIALECT_ENTRIES.map(([code]) => code);
    }

    public getDialectByLanguageCode(code?: string): Dialect {
        if (!code) {
            return dialects['en'] as Dialect;
        }
        return (DIALECT_BY_LOWER_CODE.get(code.trim().toLowerCase())?.dialect ?? dialects['en']) as Dialect;
    }

    /**
     * Returns true when `keyword` is a Scenario Outline / Template keyword in the
     * given dialect (or language code), supporting all 70+ official Gherkin dialects.
     */
    public isScenarioOutlineKeyword(keyword?: string, dialectOrLanguage?: Dialect | string): boolean {
        const kw = (keyword || '').trim().toLowerCase();
        if (!kw) {
            return false;
        }
        const dialect = typeof dialectOrLanguage === 'string' || !dialectOrLanguage
            ? this.getDialectByLanguageCode(dialectOrLanguage)
            : dialectOrLanguage;
        return (dialect.scenarioOutline || []).some(k => k.trim().toLowerCase() === kw);
    }

    public getPrimaryBlockKeyword(dialect: Dialect, kind: BlockKeywordKind): string {
        const list = dialect[kind] || [];
        if (kind === 'scenarioOutline') {
            const preferredEn = list.find(k => k.trim() === 'Scenario Outline');
            if (preferredEn) {
                return preferredEn.trim();
            }
        }
        const first = list.find(k => k.trim().length > 0);
        if (first) {
            return first.trim();
        }
        const fallbacks: Record<BlockKeywordKind, string> = {
            feature: 'Feature',
            background: 'Background',
            rule: 'Rule',
            scenario: 'Scenario',
            scenarioOutline: 'Scenario Outline',
            examples: 'Examples'
        };
        return fallbacks[kind];
    }

    /**
     * Resolves a step keyword across all 70+ official Cucumber Gherkin dialects when
     * no source document dialect context is available (e.g. historical execution events).
     * Returns `'step'` for continuation keywords (`And`, `But`, `*`) and `undefined`
     * for unrecognized text.
     */
    public resolveAnyDialectKeywordSemanticType(keyword?: string): SemanticStepType | undefined {
        const kw = (keyword || '').trim().toLowerCase();
        if (!kw) {
            return undefined;
        }
        if (!this.anyDialectStepTypeMap || !this.anyDialectContinuationSet) {
            const stepMap = new Map<string, 'given' | 'when' | 'then'>();
            const contSet = new Set<string>(['*']);
            for (const [, d] of DIALECT_ENTRIES) {
                for (const k of d.and || []) {
                    const n = k.trim().toLowerCase();
                    if (n) contSet.add(n);
                }
                for (const k of d.but || []) {
                    const n = k.trim().toLowerCase();
                    if (n) contSet.add(n);
                }
                for (const kind of ['given', 'when', 'then'] as const) {
                    for (const k of d[kind] || []) {
                        const n = k.trim().toLowerCase();
                        if (n && n !== '*' && !stepMap.has(n)) {
                            stepMap.set(n, kind);
                        }
                    }
                }
            }
            this.anyDialectStepTypeMap = stepMap;
            this.anyDialectContinuationSet = contSet;
        }

        if (this.anyDialectContinuationSet.has(kw)) {
            return 'step';
        }
        return this.anyDialectStepTypeMap.get(kw);
    }

    public getStepKeywords(dialect: Dialect): string[] {
        return [
            ...dialect.given,
            ...dialect.when,
            ...dialect.then,
            ...dialect.and,
            ...dialect.but
        ].filter(k => k.length > 0);
    }

    public getPrimaryKeyword(dialect: Dialect, semanticType: 'given' | 'when' | 'then'): string {
        const list = dialect[semanticType] || [];
        const match = list.find(k => k.trim() !== '*' && k.trim().length > 0);
        if (match) {
            return match.trim();
        }
        return semanticType.charAt(0).toUpperCase() + semanticType.slice(1);
    }

    public getBlockKeywords(dialect: Dialect): string[] {
        return [
            ...dialect.feature,
            ...dialect.background,
            ...dialect.rule,
            ...dialect.scenario,
            ...dialect.scenarioOutline,
            ...dialect.examples
        ].filter(k => k.length > 0);
    }

    public getStepRegex(dialect: Dialect): RegExp {
        const keywords = this.getStepKeywords(dialect);
        if (!keywords.includes('* ')) keywords.push('* ');

        // Sort descending by length so longer keywords match first
        keywords.sort((a, b) => b.length - a.length);
        const escaped = keywords.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        return new RegExp(`^\\s*(${escaped.join('|')})(.*)$`);
    }

    public getStructureRegex(dialect: Dialect): RegExp {
        const keywords = this.getBlockKeywords(dialect);
        keywords.sort((a, b) => b.length - a.length);
        const escaped = keywords.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        return new RegExp(`^\\s*(${escaped.join('|')}):?`, 'im');
    }


    /**
     * Resolves the semantic type of a keyword.
     * - Continuation keywords (And, But, *) inherit the previousContext.
     * - Malformed keywords explicitly return 'step'.
     * - Ideal for forward-scanning AST walkers (Linter, Outline) to avoid O(N^2) backward document scanning.
     */
    public resolveKeywordSemanticType(keyword: string, dialect: Dialect, previousContext: SemanticStepType = 'step'): SemanticStepType {
        const kw = keyword.trim().toLowerCase();

        // Continuation keywords inherit context. Must be checked first because '*' is also present in given/when/then arrays.
        if (kw === '*' ||
            dialect.and.some(k => k.trim().toLowerCase() === kw) ||
            dialect.but.some(k => k.trim().toLowerCase() === kw)) {
            return previousContext;
        }

        if (dialect.given.some(k => k.trim().toLowerCase() === kw)) return 'given';
        if (dialect.when.some(k => k.trim().toLowerCase() === kw)) return 'when';
        if (dialect.then.some(k => k.trim().toLowerCase() === kw)) return 'then';

        // Malformed input (e.g. "Garbage I do something")
        return 'step';
    }

    /**
     * Resolves the semantic type of a step at a specific document line.
     * - Efficiently scans backwards if a continuation keyword is found.
     * - Strictly stops at Scenario/Background block boundaries.
     * - Replaces resolveAndBut.
     */
    public resolveDocumentLineSemanticType(document: vscode.TextDocument, lineIndex: number): SemanticStepType {
        const dialect = this.getDialect(document);
        const stepRegex = this.getStepRegex(dialect);
        const boundaryRegex = this.getStructureRegex(dialect);

        for (let i = lineIndex; i >= 0; i--) {
            const text = document.lineAt(i).text;

            // Stop if we hit a scenario or feature block since steps cannot cross boundaries
            if (boundaryRegex.test(text)) {
                break;
            }

            const match = text.match(stepRegex);
            if (match) {
                const kw = match[1];
                const resolved = this.resolveKeywordSemanticType(kw, dialect, 'step');
                if (resolved !== 'step') {
                    return resolved; // Found given/when/then
                }
                // If it's a continuation (and/but/*), we just continue scanning backwards
            }
        }
        return 'step';
    }

    public clearCache(uri: vscode.Uri) {
        this.cache.delete(uri.toString());
    }
}

export const dialectService = new DialectService();
