import * as nodeCrypto from 'crypto';
import type { GherkinDocument } from '@cucumber/messages';

import { metricsLogger } from './metrics';
import { performance } from 'perf_hooks';

import { logger } from './logger';

export interface GherkinParseError {
    code: string;
    message: string;
    source: 'parser' | 'ast-builder' | 'module-loader' | 'runtime' | 'unknown';
    severity: 'error' | 'warning';
    recoverable: boolean;
    line?: number;
    column?: number;
    endLine?: number;
    endColumn?: number;
}

export interface ParseResult {
    document: GherkinDocument | null;
    errors: GherkinParseError[];
    isPartial: boolean;
}

export interface ParseGherkinOptions {
    readonly idGenerator?: () => string;
}

/**
 * Raised when parsing fails due to a host runtime or infrastructure defect
 * (such as a missing runtime primitive or broken ID generator) rather than
 * invalid Gherkin syntax authored by the user.
 */
export class ParserInfrastructureError extends Error {
    public readonly code = 'PARSER_INFRASTRUCTURE_ERROR';
    public readonly source = 'runtime' as const;
    public readonly cause?: unknown;

    constructor(message: string, cause?: unknown) {
        super(message);
        this.name = 'ParserInfrastructureError';
        this.cause = cause;
    }
}

/**
 * Creates a Node.js >=18.0.0 compatible UUID generator backed by `node:crypto`
 * without relying on `globalThis.crypto` (which is unavailable by default in
 * Node 18) and without mutating any global runtime objects.
 */
export function createAstIdGenerator(): () => string {
    return () => nodeCrypto.randomUUID();
}

export function isParserInfrastructureError(err: unknown): boolean {
    if (!err || typeof err !== 'object') {
        return false;
    }
    if (err instanceof ParserInfrastructureError) {
        return true;
    }
    const rec = err as {
        errors?: unknown;
        location?: unknown;
        code?: unknown;
        name?: unknown;
    };
    // Composite or located Gherkin parser exceptions belong to user Gherkin syntax
    if (Array.isArray(rec.errors) || (rec.location && typeof rec.location === 'object')) {
        return false;
    }
    if (
        err instanceof ReferenceError ||
        err instanceof TypeError ||
        err instanceof RangeError ||
        err instanceof EvalError ||
        err instanceof URIError
    ) {
        return true;
    }
    if (typeof rec.code === 'string' && (rec.code.startsWith('ERR_') || rec.code === 'MODULE_NOT_FOUND')) {
        return true;
    }
    return false;
}

type CucumberModules = {
    gherkin: typeof import('@cucumber/gherkin');
};

let cucumberModulesPromise: Promise<CucumberModules> | null = null;
let loadAttempts = 0;
const MAX_RETRIES = 3;

async function getCucumberModules(): Promise<CucumberModules> {
    if (!cucumberModulesPromise) {
        cucumberModulesPromise = (async () => {
            loadAttempts++;
            try {
                // When bundled for production, esbuild correctly resolves require() and converts ESM to CJS
                const gherkin = require('@cucumber/gherkin');
                return { gherkin };
            } catch (e: any) {
                // During local tests (tsc output), require() throws ERR_REQUIRE_ESM for these packages.
                // Fallback to native Node.js dynamic import.
                if (e.code === 'ERR_REQUIRE_ESM') {
                    try {
                        // lint-allow: no-eval (preserve native ESM import() under CommonJS tsc output)
                        const dynamicImport = new Function('specifier', 'return import(specifier)');
                        const gherkin = await dynamicImport('@cucumber/gherkin');
                        return { gherkin };
                    } catch (esmError: any) {
                        throw esmError;
                    }
                }
                throw e;
            }
        })().catch(err => {
            // Clear the cache so future calls can retry
            cucumberModulesPromise = null;

            const errMsg = err instanceof Error ? err.message : String(err);
            logger.error(`[Parser] Failed to load Cucumber modules (Attempt ${loadAttempts}/${MAX_RETRIES}): ${errMsg}`);

            if (loadAttempts >= MAX_RETRIES) {
                logger.error('[Parser] Exhausted all retries for loading Cucumber modules. Parsing will fail.');
            }

            throw err;
        });
    }
    return cucumberModulesPromise;
}

function normalizeGherkinError(e: any): GherkinParseError[] {
    if (!e) return [];
    
    // Handle module loading errors explicitly
    if (e.code === 'ERR_REQUIRE_ESM' || e.code === 'MODULE_NOT_FOUND') {
        return [{
            code: 'MODULE_LOAD_ERROR',
            message: e.message || 'Failed to load Gherkin parsing modules',
            source: 'module-loader',
            severity: 'error',
            recoverable: false
        }];
    }

    if (isParserInfrastructureError(e)) {
        const name = e.name || e.constructor?.name || 'Error';
        const rawMsg = typeof e.message === 'string' && e.message.trim() ? e.message.trim() : 'Unexpected parser runtime failure';
        return [{
            code: 'PARSER_INFRASTRUCTURE_ERROR',
            message: `Parser runtime error (${name}): ${rawMsg}`,
            source: 'runtime',
            severity: 'error',
            recoverable: false
        }];
    }

    const name =
        (typeof e.name === 'string' && e.name && e.name !== 'Error' ? e.name : '') ||
        e.constructor?.name ||
        e.name ||
        'UnknownError';
    
    // Check for e.errors directly instead of class name, since esbuild minification
    // mangles class names (e.g. CompositeParserException -> a).
    if (e.errors && Array.isArray(e.errors)) {
        return e.errors.flatMap((err: any) => normalizeGherkinError(err));
    }

    const message = e.message || 'Unknown parsing error';
    let source: GherkinParseError['source'] = 'unknown';
    if (name.includes('AstBuilder')) {
        source = 'ast-builder';
    } else if (
        name.includes('Parser') ||
        name.includes('Token') ||
        name.includes('EOF') ||
        name.includes('Language') ||
        (e.location && typeof e.location === 'object') ||
        (typeof message === 'string' && /^\(\d+:\d+\):/.test(message))
    ) {
        source = 'parser';
    }

    let code = 'PARSE_ERROR';
    if (name === 'UnexpectedTokenException') code = 'UNEXPECTED_TOKEN';
    else if (name === 'UnexpectedEOFException') code = 'UNEXPECTED_EOF';
    else if (name === 'NoSuchLanguageException') code = 'NO_SUCH_LANGUAGE';
    else if (name === 'AstBuilderException') code = 'AST_BUILDER_ERROR';

    let line = e.location?.line || e.line;
    let column = e.location?.column || e.column;

    // Fallback: extract line/column from the message if missing
    if (typeof line !== 'number' && typeof message === 'string') {
        const match = message.match(/\((\d+):(\d+)\):/);
        if (match) {
            line = parseInt(match[1], 10);
            column = parseInt(match[2], 10);
        }
    }

    return [{
        code,
        message,
        source,
        severity: 'error',
        recoverable: false, // will be updated by caller if partial AST exists
        line,
        column
    }];
}

export async function parseGherkin(text: string, options?: ParseGherkinOptions): Promise<ParseResult> {
    const { gherkin } = await getCucumberModules();
    
    // Create fresh instances to prevent sharing mutable state across concurrent requests
    const uuidFn = options?.idGenerator ?? createAstIdGenerator();
    const builder = new gherkin.AstBuilder(uuidFn);
    const matcher = new gherkin.GherkinClassicTokenMatcher();
    const parser = new gherkin.Parser(builder, matcher);

    let document: GherkinDocument | null = null;
    let errors: GherkinParseError[] = [];
    let isPartial = false;
    
    // Performance metrics
    const totalStart = performance.now();
    let astStart = 0;
    let astEnd = 0;

    try {
        astStart = performance.now();
        document = parser.parse(text) as GherkinDocument;
        astEnd = performance.now();
    } catch (e: unknown) {
        astEnd = performance.now();

        if (isParserInfrastructureError(e)) {
            const infraErr =
                e instanceof ParserInfrastructureError
                    ? e
                    : new ParserInfrastructureError(
                          `Gherkin parser runtime failure (${e instanceof Error ? e.name : 'Error'}): ${e instanceof Error ? e.message : String(e)}`,
                          e
                      );
            logger.error(`[Parser] Infrastructure failure while parsing Gherkin: ${infraErr.message}`, e);
            throw infraErr;
        }

        errors = normalizeGherkinError(e);

        // Ensure we retrieve the partial AST if it was built
        try {
            const partial = builder.getResult();
            if (partial) {
                document = partial as GherkinDocument;
                isPartial = true;
                // Mark errors as recoverable since we got a partial document
                errors.forEach(err => err.recoverable = true);
            }
        } catch (builderError) {
            // Partial tree might not be available for severe syntax errors
        }
    }

    const totalEnd = performance.now();

    if (metricsLogger.isEnabled()) {
        let features = 0;
        let scenarios = 0;
        let steps = 0;

        if (document && document.feature) {
            features = 1;
            for (const child of document.feature.children) {
                if (child.scenario) {
                    scenarios++;
                    steps += child.scenario.steps?.length || 0;
                } else if (child.background) {
                    steps += child.background.steps?.length || 0;
                } else if (child.rule) {
                    for (const ruleChild of child.rule.children) {
                        if (ruleChild.scenario) {
                            scenarios++;
                            steps += ruleChild.scenario.steps?.length || 0;
                        } else if (ruleChild.background) {
                            steps += ruleChild.background.steps?.length || 0;
                        }
                    }
                }
            }
        }

        metricsLogger.recordParse(
            totalEnd - totalStart,
            astEnd - astStart,
            features,
            scenarios,
            steps,
            errors.length
        );
    }

    return { document, errors, isPartial };
}
