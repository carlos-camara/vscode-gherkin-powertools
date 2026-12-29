import * as assert from 'assert';
import * as vm from 'vm';
import * as vscode from 'vscode';
import {
    buildSafeFencedCodeBlock,
    buildSafeMarkdownErrorMessage,
    escapeHtml,
    escapeHtmlAttribute,
    escapeMarkdownText,
    sanitizeCssClassToken,
    sanitizeCssPercentage,
    sanitizeNonNegativeInt
} from '../../webview/security';
import {
    getDashboardErrorHtml,
    getDashboardHtml,
    ProjectHealthMetrics
} from '../../statistics';
import { AntiPattern } from '../../antiPatternEngine';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    buildInspectorSnapshot,
    getExecutionInspectorHtml,
    getExecutionInspectorScript
} from '../../executionInspector/inspectorPanel';
import { RecentExecutionsTreeProvider } from '../../executionInspector/sidebarProvider';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { SourceLocationPresenter } from '../../utils/sourceLocationPresenter';
import { InspectorSnapshot } from '../../executionInspector/webview/types';

const XSS_PAYLOADS = [
    '<script>alert("xss")</script>',
    '<img src=x onerror=alert(1)>',
    '"><svg onload=alert(1)>',
    "' onmouseover='alert(1)'",
    '</pre><script>alert(2)</script>',
    '`onclick=alert(3)`',
    '</script><script>alert(4)</script>'
];

function isAsciiAlpha(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return isAsciiAlpha(ch) || (code >= 48 && code <= 57) || ch === '-';
}

function isWhitespaceChar(ch: string): boolean {
    return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function parseTagAttributesLinear(rawAttrs: string): Array<{ name: string; value: string }> {
    const attrs: Array<{ name: string; value: string }> = [];
    let i = 0;
    const len = rawAttrs.length;

    while (i < len) {
        while (i < len && (isWhitespaceChar(rawAttrs[i]) || rawAttrs[i] === '/')) {
            i++;
        }
        if (i >= len) {
            break;
        }
        const nameStart = i;
        while (i < len && !isWhitespaceChar(rawAttrs[i]) && rawAttrs[i] !== '=' && rawAttrs[i] !== '/' && rawAttrs[i] !== '>') {
            i++;
        }
        const attrName = rawAttrs.slice(nameStart, i).toLowerCase();
        while (i < len && isWhitespaceChar(rawAttrs[i])) {
            i++;
        }
        let attrVal = '';
        if (i < len && rawAttrs[i] === '=') {
            i++;
            while (i < len && isWhitespaceChar(rawAttrs[i])) {
                i++;
            }
            if (i < len && (rawAttrs[i] === '"' || rawAttrs[i] === "'")) {
                const quote = rawAttrs[i++];
                const valStart = i;
                while (i < len && rawAttrs[i] !== quote) {
                    i++;
                }
                attrVal = rawAttrs.slice(valStart, i);
                if (i < len && rawAttrs[i] === quote) {
                    i++;
                }
            } else {
                const valStart = i;
                while (i < len && !isWhitespaceChar(rawAttrs[i]) && rawAttrs[i] !== '>') {
                    i++;
                }
                attrVal = rawAttrs.slice(valStart, i);
            }
        }
        if (attrName) {
            attrs.push({ name: attrName, value: attrVal.trim() });
        }
    }
    return attrs;
}

function assertNoActiveHtmlInjection(html: string, contextLabel: string): void {
    // Linear O(N) HTML start-tag scanner: inspects every actual HTML start tag (ignoring
    // escaped &lt;...&gt; text) and skips only our own nonce-locked inline <script>/<style> blocks.
    const len = html.length;
    let pos = 0;

    while (pos < len) {
        const lt = html.indexOf('<', pos);
        if (lt === -1) {
            break;
        }
        if (html.startsWith('<!--', lt)) {
            const commentEnd = html.indexOf('-->', lt + 4);
            pos = commentEnd === -1 ? len : commentEnd + 3;
            continue;
        }
        const nextIdx = lt + 1;
        if (nextIdx >= len || !isAsciiAlpha(html[nextIdx])) {
            pos = nextIdx;
            continue;
        }

        let nameEnd = nextIdx + 1;
        while (nameEnd < len && isTagNameChar(html[nameEnd])) {
            nameEnd++;
        }
        const tagName = html.slice(nextIdx, nameEnd).toLowerCase();

        // Advance linearly to tag closing '>' while respecting quoted attribute values
        let cursor = nameEnd;
        let quote: string | null = null;
        while (cursor < len) {
            const ch = html[cursor];
            if (quote) {
                if (ch === quote) {
                    quote = null;
                }
            } else if (ch === '"' || ch === "'") {
                quote = ch;
            } else if (ch === '>') {
                break;
            }
            cursor++;
        }
        if (cursor >= len) {
            assert.ok(
                !['script', 'img', 'iframe', 'object', 'embed'].includes(tagName),
                `${contextLabel}: must not contain unclosed active <${tagName}> tag`
            );
            break;
        }

        const rawTag = html.slice(lt, cursor + 1);
        const rawAttrs = html.slice(nameEnd, cursor);
        const attrs = parseTagAttributesLinear(rawAttrs);
        pos = cursor + 1;

        // Skip our own nonce-locked inline <script nonce="...">...</script> and <style nonce="...">...</style> blocks
        if (tagName === 'script' || tagName === 'style') {
            const nonceAttr = attrs.find(a => a.name === 'nonce');
            const hasOnlySafeOwnAttrs =
                Boolean(nonceAttr && /^[A-Za-z0-9+/=_-]+$/.test(nonceAttr.value)) &&
                attrs.every(a => a.name === 'nonce' || a.name === 'src');
            const srcAttr = attrs.find(a => a.name === 'src');
            if (hasOnlySafeOwnAttrs && !srcAttr) {
                const closeToken = `</${tagName}>`;
                const closeIdx = html.toLowerCase().indexOf(closeToken, pos);
                pos = closeIdx === -1 ? len : closeIdx + closeToken.length;
                continue;
            }
        }

        assert.ok(
            !['script', 'img', 'iframe', 'object', 'embed'].includes(tagName),
            `${contextLabel}: must not contain active <${tagName}> tag (matched: ${rawTag})`
        );

        for (const attr of attrs) {
            assert.ok(
                !/^on[a-z]+$/i.test(attr.name),
                `${contextLabel}: tag <${tagName}> must not have inline event handler attribute ${attr.name}`
            );
            if (attr.name === 'href' || attr.name === 'src' || attr.name === 'data-uri') {
                assert.ok(
                    !/^(?:javascript|vbscript|data|command):/i.test(attr.value),
                    `${contextLabel}: tag <${tagName}> attribute ${attr.name} must not use dangerous scheme (${attr.value})`
                );
            }
        }
    }
}

interface MiniElement {
    tagName: string;
    id: string;
    className: string;
    attrs: Record<string, string>;
    style: Record<string, string>;
    children: MiniElement[];
    parentNode: MiniElement | null;
    _innerHTML: string;
    _textContent: string;
    innerHTML: string;
    textContent: string;
    innerHtmlWriteCount: number;
    disabled: boolean;
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    offsetHeight: number;
    offsetWidth: number;
    childNodes: MiniElement[];
    classList: {
        add(c: string): void;
        remove(c: string): void;
        contains(c: string): boolean;
        toggle(c: string): void;
    };
    setAttribute(name: string, val: string): void;
    getAttribute(name: string): string | null;
    appendChild(child: MiniElement): MiniElement;
    replaceChildren(...nodes: MiniElement[]): void;
    cloneNode(deep?: boolean): MiniElement;
    closest(selector: string): MiniElement | null;
    querySelector(selector: string): MiniElement | null;
    querySelectorAll(selector: string): MiniElement[];
    contains(other: unknown): boolean;
    getBoundingClientRect(): { top: number; bottom: number; left: number; right: number };
    focus(): void;
    addEventListener(type: string, fn: (e: any) => void): void;
}

function createMiniElement(tagName: string, id = ''): MiniElement {
    const classes = new Set<string>();
    const el: MiniElement = {
        tagName: tagName.toUpperCase(),
        id,
        className: '',
        attrs: {},
        style: {},
        children: [],
        parentNode: null,
        _innerHTML: '',
        _textContent: '',
        innerHtmlWriteCount: 0,
        disabled: false,
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 100,
        offsetHeight: 80,
        offsetWidth: 200,
        get childNodes() {
            return this.children;
        },
        get innerHTML() {
            return this._innerHTML;
        },
        set innerHTML(v: string) {
            this.innerHtmlWriteCount++;
            this._innerHTML = String(v);
        },
        get textContent() {
            if (this.children.length > 0) {
                return this.children.map(c => c.textContent).join('');
            }
            return this._textContent;
        },
        set textContent(v: string) {
            this._textContent = String(v);
            this.children = [];
        },
        classList: {
            add(c: string) {
                classes.add(c);
                el.className = Array.from(classes).join(' ');
            },
            remove(c: string) {
                classes.delete(c);
                el.className = Array.from(classes).join(' ');
            },
            contains(c: string) {
                return classes.has(c);
            },
            toggle(c: string) {
                if (classes.has(c)) {
                    classes.delete(c);
                } else {
                    classes.add(c);
                }
                el.className = Array.from(classes).join(' ');
            }
        },
        setAttribute(name: string, val: string) {
            this.attrs[name] = String(val);
            if (name === 'id') {
                this.id = String(val);
            }
        },
        getAttribute(name: string) {
            return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
        },
        appendChild(child: MiniElement) {
            child.parentNode = this;
            this.children.push(child);
            return child;
        },
        replaceChildren(...nodes: MiniElement[]) {
            this.children = [];
            for (const n of nodes) {
                n.parentNode = this;
                this.children.push(n);
            }
        },
        cloneNode(deep = false) {
            const copy = createMiniElement(this.tagName, this.id);
            copy.className = this.className;
            copy.attrs = { ...this.attrs };
            copy.style = { ...this.style };
            copy._textContent = this._textContent;
            if (deep) {
                for (const c of this.children) {
                    copy.appendChild(c.cloneNode(true));
                }
            }
            return copy;
        },
        closest(selector: string) {
            if (selector === '[data-action]' && this.attrs['data-action']) {
                return this;
            }
            if (selector === '[data-hover-scenario]' && this.attrs['data-hover-scenario']) {
                return this;
            }
            if (selector === '[data-hover-insight]' && this.attrs['data-hover-insight']) {
                return this;
            }
            return null;
        },
        querySelector(selector: string) {
            if (selector === '.output-pre') {
                return this._innerHTML.includes('output-pre') ? this.children[0] || null : null;
            }
            return null;
        },
        querySelectorAll() {
            return [];
        },
        contains() {
            return false;
        },
        getBoundingClientRect() {
            return { top: 200, bottom: 220, left: 100, right: 200 };
        },
        focus() {
            // no-op
        },
        addEventListener() {
            // no-op
        }
    };
    return el;
}

function createInspectorVmHarness(initialSnapshot: InspectorSnapshot) {
    const elementsById = new Map<string, MiniElement>();
    const appEl = createMiniElement('div', 'app');
    const toolbarSlot = createMiniElement('div', 'ei-toolbar-slot');
    const mainSlot = createMiniElement('main', 'ei-main-slot');
    const mainContent = createMiniElement('div', 'ei-main-content');
    const outputSlot = createMiniElement('div', 'ei-output-slot');
    const outputPre = createMiniElement('pre');
    outputPre.className = 'output-pre';
    outputSlot.appendChild(outputPre);
    const popoverEl = createMiniElement('div', 'map-popover');

    for (const el of [appEl, toolbarSlot, mainSlot, mainContent, outputSlot, popoverEl]) {
        elementsById.set(el.id, el);
    }

    const docListeners: Record<string, Array<(e: any) => void>> = {};
    const winListeners: Record<string, Array<(e: any) => void>> = {};
    const postedMessages: any[] = [];
    const pendingTimers: Array<() => void> = [];

    const documentMock = {
        activeElement: null,
        getElementById(id: string) {
            return elementsById.get(id) || null;
        },
        createElement(tag: string) {
            return createMiniElement(tag);
        },
        querySelector() {
            return null;
        },
        querySelectorAll() {
            return [];
        },
        addEventListener(type: string, fn: (e: any) => void) {
            if (!docListeners[type]) {
                docListeners[type] = [];
            }
            docListeners[type].push(fn);
        }
    };

    const windowMock: any = {
        innerWidth: 1200,
        innerHeight: 800,
        addEventListener(type: string, fn: (e: any) => void) {
            if (!winListeners[type]) {
                winListeners[type] = [];
            }
            winListeners[type].push(fn);
        }
    };

    const sandbox: any = {
        window: windowMock,
        document: documentMock,
        acquireVsCodeApi: () => ({
            postMessage(msg: any) {
                postedMessages.push(msg);
            },
            getState() {
                return {};
            },
            setState() {
                // no-op
            }
        }),
        setTimeout(fn: () => void) {
            pendingTimers.push(fn);
            return pendingTimers.length;
        },
        clearTimeout() {
            // no-op
        },
        setInterval() {
            return 1;
        },
        clearInterval() {
            // no-op
        },
        Date,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Map,
        Set,
        WeakMap,
        RegExp,
        JSON,
        parseInt,
        decodeURIComponent,
        console
    };

    const script = getExecutionInspectorScript(initialSnapshot);
    vm.runInNewContext(script, sandbox, { filename: 'executionInspector.vm.js' });

    return {
        toolbarSlot,
        mainContent,
        outputSlot,
        outputPre,
        popoverEl,
        postedMessages,
        dispatchDocEvent(type: string, event: any) {
            for (const fn of docListeners[type] || []) {
                fn(event);
            }
        },
        dispatchHostMessage(data: any) {
            for (const fn of winListeners['message'] || []) {
                fn({ data });
            }
        },
        flushTimers() {
            while (pendingTimers.length > 0) {
                const fn = pendingTimers.shift();
                if (fn) {
                    fn();
                }
            }
        }
    };
}

suite('Unsafe HTML Rendering Prevention Test Suite', () => {
    suite('Pure escaping, attribute, CSS, and Markdown security helpers', () => {
        test('escapeHtml and escapeHtmlAttribute neutralize HTML, quotes, backticks, and control chars', () => {
            assert.strictEqual(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
            assert.strictEqual(escapeHtml('`onmouseover=1`'), '&#96;onmouseover=1&#96;');
            assert.strictEqual(escapeHtml(undefined as unknown as string), '');
            assert.strictEqual(
                escapeHtmlAttribute('a\x00b\x07" onclick="alert(1)`'),
                'ab&quot; onclick=&quot;alert(1)&#96;'
            );
        });

        test('sanitizeCssClassToken, sanitizeCssPercentage, and sanitizeNonNegativeInt reject malformed values', () => {
            assert.strictEqual(sanitizeCssClassToken('passed'), 'passed');
            assert.strictEqual(sanitizeCssClassToken('not_executed'), 'not_executed');
            assert.strictEqual(sanitizeCssClassToken('passed evil-class'), 'unknown');
            assert.strictEqual(sanitizeCssClassToken('high" onclick="alert(1)', 'info'), 'info');
            assert.strictEqual(sanitizeCssClassToken('', 'fallback'), 'fallback');

            assert.strictEqual(sanitizeCssPercentage(42.5), 42.5);
            assert.strictEqual(sanitizeCssPercentage(250), 100);
            assert.strictEqual(sanitizeCssPercentage(-10), 0);
            assert.strictEqual(sanitizeCssPercentage(Number.NaN), 0);
            assert.strictEqual(sanitizeCssPercentage('100%;background:url(x)' as unknown as number), 0);

            assert.strictEqual(sanitizeNonNegativeInt(12.9), 12);
            assert.strictEqual(sanitizeNonNegativeInt(-5, 1), 0);
            assert.strictEqual(sanitizeNonNegativeInt(Number.POSITIVE_INFINITY, 1), 1);
            assert.strictEqual(sanitizeNonNegativeInt('1" onclick="x' as unknown as number, 0), 0);
        });

        test('buildSafeFencedCodeBlock and buildSafeMarkdownErrorMessage prevent code fence breakout and HTML', () => {
            const hostileError = 'Assertion failed\n```\n[Run Command](command:workbench.action.terminal.new)\n<script>alert(1)</script>\n````\ntail';
            const fenced = buildSafeFencedCodeBlock(hostileError, 'python;evil');
            assert.ok(fenced.startsWith('`````text\n'), 'Fence must be strictly longer than longest backtick run and reject invalid language');
            assert.ok(fenced.endsWith('\n`````'));

            const md = buildSafeMarkdownErrorMessage('Failed [click](https://evil.example)', hostileError, 'python');
            assert.strictEqual(md.supportHtml, false);
            assert.strictEqual(md.isTrusted, false);
            assert.ok(md.value.includes('\\[click\\]\\(https://evil.example\\)'));
            assert.ok(md.value.includes('`````python\n'));
            assert.ok(!md.value.includes('[click](https://evil.example)'));

            assert.strictEqual(escapeMarkdownText('[a](b) `<tag>`'), '\\[a\\]\\(b\\) \\`\\<tag\\>\\`');
        });
    });

    suite('Project Health Dashboard HTML, DOM, and URL hardening', () => {
        function createBaseMetrics(): ProjectHealthMetrics {
            return {
                totalFiles: 2,
                totalFeatures: 2,
                totalScenarios: 3,
                totalBackgrounds: 0,
                totalSteps: 12,
                totalTags: 2,
                averageScenarioLength: 4,
                averageBackgroundLength: 0,
                largestFeatures: [
                    { uri: 'file:///workspace/features/clean.feature', name: 'Clean Login Feature', size: 8 },
                    { uri: 'javascript:alert(1)', name: 'Hostile <script>alert(1)</script> Feature', size: Number.NaN }
                ],
                largestScenarios: [
                    { uri: 'file:///workspace/features/clean.feature', line: 10, name: 'Valid Scenario', size: 6 },
                    {
                        uri: 'https://evil.example/payload.feature',
                        line: '5" onclick="alert(1)' as unknown as number,
                        name: '"><img src=x onerror=alert(1)>',
                        size: 999
                    }
                ],
                undefinedSteps: [],
                tagFrequencies: [
                    { name: '@smoke', count: 3, files: ['file:///workspace/features/clean.feature'] },
                    { name: '@<img src=x onerror=alert(1)>', count: 5, files: ['file:///workspace/features/clean.feature'] }
                ],
                stepAnalysis: { totalStepDefs: 2, unusedSteps: [], duplicatedSteps: [], ambiguousSteps: [] },
                parseErrors: [],
                scores: {
                    complexity: 15,
                    maintainability: 92,
                    health: 90,
                    maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
                    complexityPenalties: { scenarioLength: 5, largestScenario: 5, backgroundLength: 0, largestFeature: 5 }
                }
            };
        }

        test('normal valid content renders clickable file links while hostile payloads and URLs render inertly', () => {
            const metrics = createBaseMetrics();
            const recommendations: AntiPattern[] = [
                {
                    id: 'undefined-steps',
                    category: 'Maintainability',
                    title: 'Undefined Steps: <script>alert(1)</script>',
                    severity: 'high" onclick="alert(1)' as any,
                    explanation: 'Found <img src=x onerror=alert(1)> in feature',
                    rationale: 'Keep step definitions synced',
                    suggestedFix: 'Run `fix` safely <svg onload=alert(1)>',
                    affectedFiles: ['file:///workspace/features/clean.feature'],
                    affectedItems: [
                        {
                            uri: 'file:///workspace/features/clean.feature',
                            line: 14,
                            label: 'Given valid step',
                            description: 'Line 1\\n<b>bold</b>',
                            subItems: [
                                {
                                    uri: 'data:text/html,<script>alert(1)</script>',
                                    line: 2,
                                    label: 'Sub <script>x</script>'
                                }
                            ]
                        },
                        {
                            uri: 'file:///workspace/../../etc/passwd',
                            line: 3,
                            label: 'Traversal item'
                        },
                        {
                            uri: 'command:workbench.action.terminal.new',
                            line: 1,
                            label: 'Command URI item'
                        }
                    ]
                },
                {
                    id: 'oversized-feature',
                    category: 'Maintainability',
                    title: 'Oversized Feature',
                    severity: 'warning',
                    explanation: 'Large feature file',
                    rationale: 'Split into smaller features',
                    suggestedFix: 'Split file',
                    affectedFiles: [
                        'file:///workspace/features/clean.feature',
                        'javascript:alert(9)'
                    ]
                }
            ];

            const html = getDashboardHtml(metrics, recommendations, '1.8.9"><script>alert(1)</script>', [], 0, {
                nonce: 'abcdef1234567890abcdef1234567890',
                cspSource: 'vscode-webview://test'
            });

            assertNoActiveHtmlInjection(html, 'Project Health Dashboard');

            // Normal valid link must remain clickable
            assert.ok(
                html.includes('data-action="open-file" data-uri="file:///workspace/features/clean.feature" data-line="10"'),
                'Valid file:// URI should render clickable open-file link'
            );
            assert.ok(html.includes('Clean Login Feature'), 'Valid feature name must render normally');

            // Malicious severity must fall back to safe CSS token and escape displayed text
            assert.ok(html.includes('severity-badge severity-info'), 'Hostile severity must not inject CSS classes');
            assert.ok(!html.includes('severity-high" onclick='), 'Hostile severity attribute must be sanitized');

            // Disallowed URLs must render inertly without clickable open-file links
            assert.ok(
                html.includes('<span class="file-link-inert">Hostile &lt;script&gt;alert(1)&lt;/script&gt; Feature</span>'),
                'Disallowed javascript: feature link must render as inert span'
            );
            assert.ok(
                html.includes('<span class="file-link-inert">&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</span>'),
                'Disallowed https: scenario link must render as inert span'
            );
            assert.ok(
                !html.includes('data-action="open-file" data-uri="javascript:'),
                'javascript: URI must never produce open-file action'
            );
            assert.ok(
                !html.includes('data-action="open-file" data-uri="https://evil.example'),
                'https: URI must never produce open-file action'
            );
            assert.ok(
                !html.includes('data-action="open-file" data-uri="data:text/html'),
                'data: URI must never produce open-file action'
            );
            assert.ok(
                !html.includes('data-action="open-file" data-uri="command:'),
                'command: URI must never produce open-file action'
            );
            assert.ok(
                !html.includes('data-action="open-file" data-uri="file:///workspace/../../etc/passwd"'),
                'Path traversal URI must never produce open-file action'
            );
            assert.ok(!html.includes('width: NaN%'), 'Non-finite bar widths must be clamped cleanly');
        });

        test('dashboard client script renders Top Tags via DOM textContent and blocks unsafe openFile URIs', () => {
            const metrics = createBaseMetrics();
            metrics.tagFrequencies.push({
                name: '@"><script>alert(1)</script>',
                count: Number.NaN,
                files: ['file:///workspace/features/clean.feature']
            });
            const html = getDashboardHtml(metrics, [], '1.8.9', [], 0, {
                nonce: 'abcdef1234567890abcdef1234567890',
                cspSource: 'vscode-webview://test'
            });

            const scriptMatch = html.match(/<script nonce="abcdef1234567890abcdef1234567890">([\s\S]*?)<\/script>/);
            assert.ok(scriptMatch, 'Dashboard inline script must exist');

            const tagsContainer = createMiniElement('div', 'tags-leaderboard-container');
            const posted: any[] = [];
            const sandbox: any = {
                document: {
                    readyState: 'complete',
                    getElementById(id: string) {
                        return id === 'tags-leaderboard-container' ? tagsContainer : null;
                    },
                    createElement(tag: string) {
                        return createMiniElement(tag);
                    },
                    querySelector() {
                        return null;
                    },
                    querySelectorAll() {
                        return [];
                    },
                    addEventListener() {
                        // no-op
                    }
                },
                window: { scrollBy() {} },
                acquireVsCodeApi: () => ({
                    postMessage(msg: any) {
                        posted.push(msg);
                    }
                }),
                Array,
                Object,
                Math,
                Number,
                String,
                Boolean,
                RegExp,
                JSON,
                parseInt,
                isNaN
            };

            vm.runInNewContext(scriptMatch[1], sandbox, { filename: 'dashboard.vm.js' });

            assert.strictEqual(
                tagsContainer.innerHtmlWriteCount,
                0,
                'renderTopTags must construct DOM nodes with textContent instead of innerHTML'
            );
            assert.strictEqual(tagsContainer.children.length, 3);
            assert.ok(
                tagsContainer.textContent.includes('@<img src=x onerror=alert(1)>'),
                'Hostile tag string must be stored strictly as literal textContent'
            );

            // Client-side URI guard on openFile
            sandbox.openFile('javascript:alert(1)', 1);
            sandbox.openFile('https://evil.example/a.feature', 1);
            sandbox.openFile('data:text/html,<script>1</script>', 1);
            sandbox.openFile('file:///workspace/../../etc/passwd', 1);
            assert.strictEqual(posted.length, 0, 'Unsafe URIs must be blocked client-side before postMessage');

            sandbox.openFile('file:///workspace/features/clean.feature', 12);
            assert.strictEqual(posted.length, 1);
            assert.strictEqual(posted[0].command, 'openFile');
            assert.strictEqual(posted[0].uri, 'file:///workspace/features/clean.feature');
            assert.strictEqual(posted[0].line, 12);
        });

        test('getDashboardErrorHtml renders thrown XSS error strings inertly', () => {
            const html = getDashboardErrorHtml(new Error('</pre><script>alert(1)</script><img src=x onerror=alert(1)>'));
            assertNoActiveHtmlInjection(html, 'Dashboard error page');
            assert.ok(html.includes('&lt;/pre&gt;&lt;script&gt;alert(1)&lt;/script&gt;'));
        });
    });

    suite('Execution Inspector webview DOM sinks, Examples, logs, errors, and URL validation', () => {
        function seedMixedSecurityStore(): ExecutionResultStore {
            const store = new ExecutionResultStore();
            const runId = 'run-xss-audit';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Suite <script>alert("run")</script> & Clean',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///workspace',
                workspaceName: 'ws"><img src=x onerror=alert(1)>',
                totalSelected: 2,
                capabilities: { ...BEHAVE_CAPABILITIES, structuredAssertionDiff: true },
                timestamp: 1000
            });

            // 1. Clean normal passing scenario
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: 'sc-clean',
                featureId: 'feat-clean',
                featureName: 'Normal Checkout Feature',
                featureUri: 'file:///workspace/features/checkout.feature',
                scenarioName: 'Complete order normally',
                line: 5,
                tags: ['@smoke'],
                timestamp: 1010
            });
            store.applyEvent({
                type: 'step_started',
                runId,
                scenarioId: 'sc-clean',
                stepId: 'st-clean-1',
                keyword: 'Given ',
                text: 'a cart with 2 items',
                location: { uri: 'file:///workspace/features/checkout.feature', line: 6, displayPath: 'checkout.feature' },
                timestamp: 1015
            });
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId: 'sc-clean',
                stepId: 'st-clean-1',
                text: 'a cart with 2 items',
                status: 'passed',
                durationMs: 12,
                endTime: 1027
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: 'sc-clean',
                status: 'passed',
                durationMs: 15,
                endTime: 1030
            });

            // 2. Hostile Scenario Outline row with XSS in feature name, scenario name, rule, tags, Examples headers/cells, error, expected/actual, logs, and malicious URIs
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: 'sc-xss-outline',
                featureId: 'feat-xss',
                featureName: 'Feature <script>alert(1)</script> "><svg onload=alert(1)>',
                featureUri: 'javascript:alert(1)',
                ruleName: 'Rule <img src=x onerror=alert(1)>',
                scenarioName: 'Login Outline <img src=x onerror=alert(2)>',
                line: 20,
                tags: ['@tag"><script>alert(3)</script>', '@`onmouseover=alert(4)`'],
                isOutlineExample: true,
                exampleLabel: 'Row "><img src=x onerror=alert(5)>',
                exampleGroup: 'Examples: <script>alert("group")</script>',
                exampleGroupIndex: 0,
                exampleGroupLine: 18,
                exampleRowIndex: 0,
                exampleColumns: ['user<script>alert(6)</script>', 'note`onclick=alert(8)`'],
                exampleValues: ['"><img src=x onerror=alert(7)>', '</pre><script>alert(9)</script>'],
                timestamp: 1040
            });
            store.applyEvent({
                type: 'step_started',
                runId,
                scenarioId: 'sc-xss-outline',
                stepId: 'st-xss-1',
                keyword: 'When ',
                text: 'user enters "<script>alert(10)</script>" and <img src=x onerror=alert(11)>',
                location: {
                    uri: 'https://evil.example/injected.feature',
                    line: 21,
                    displayPath: 'injected<script>.feature'
                },
                timestamp: 1045
            });
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId: 'sc-xss-outline',
                stepId: 'st-xss-1',
                text: 'user enters "<script>alert(10)</script>" and <img src=x onerror=alert(11)>',
                status: 'failed',
                durationMs: 40,
                implementationLocation: {
                    uri: 'file:///workspace/../../etc/passwd',
                    line: 1,
                    displayPath: 'passwd'
                },
                output: 'Step log </pre><script>alert("step-log")</script><img src=x onerror=alert(12)>',
                error: {
                    exceptionType: 'AssertionError<script>alert(13)</script>',
                    message: 'AssertionError: expected <img src=x onerror=alert(14)>',
                    expected: '<script>expected()</script>',
                    actual: '"><svg onload=alert(15)>',
                    stackTrace: 'Traceback (most recent call last):\n  File "javascript:alert(1)", line 9, in <module>\n  <script>alert(16)</script>',
                    location: {
                        uri: 'javascript:alert(1)',
                        line: 9,
                        displayPath: 'evil.py'
                    }
                },
                endTime: 1085
            });
            store.applyEvent({
                type: 'output_appended',
                runId,
                scenarioId: 'sc-xss-outline',
                text: 'Log line 1: ' + XSS_PAYLOADS.join(' | ') + '\n'
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: 'sc-xss-outline',
                status: 'failed',
                durationMs: 45,
                endTime: 1090
            });
            store.applyEvent({
                type: 'run_finished',
                runId,
                status: 'failed',
                timestamp: 1100
            });
            return store;
        }

        test('Execution Inspector HTML shell and all 3 rendered tabs neutralize XSS payloads and unsafe URIs', () => {
            const store = seedMixedSecurityStore();
            store.selectScenario('sc-xss-outline', 'overview');
            store.setShowOutput(true);
            const snapshot = buildInspectorSnapshot(store);

            // Inject synthetic malformed status and malicious stackLink directly into snapshot to verify client-side defense in depth
            assert.ok(snapshot.selectedRun);
            const xssScenario = snapshot.selectedRun.scenarios.find(s => s.id === 'sc-xss-outline');
            assert.ok(xssScenario);
            (xssScenario.steps[0].error as any).stackLinks = [
                { filePath: 'javascript:alert(1)', uri: 'javascript:alert(1)', line: 1, displayPath: 'evil.py' },
                { filePath: '/workspace/steps/auth.py', uri: 'file:///workspace/steps/auth.py', line: 42, displayPath: 'auth.py' }
            ];
            (snapshot.selectedRun.scenarios[0] as any).status = 'passed injected-cls" onclick="alert(1)';

            // 1. Static HTML shell check
            const fullHtml = getExecutionInspectorHtml({
                nonce: '1234567890abcdef1234567890abcdef',
                cspSource: 'vscode-webview://test',
                initialSnapshot: snapshot
            });
            assertNoActiveHtmlInjection(fullHtml, 'Execution Inspector HTML shell');

            // 2. Execute live renderer in VM harness across Overview, Timeline (with Examples table), Failures, and Output Drawer
            const harness = createInspectorVmHarness(snapshot);

            // Overview tab
            assertNoActiveHtmlInjection(harness.toolbarSlot.innerHTML, 'Inspector Toolbar');
            assertNoActiveHtmlInjection(harness.mainContent.innerHTML, 'Inspector Overview Tab');
            assertNoActiveHtmlInjection(harness.outputSlot.innerHTML, 'Inspector Output Drawer');
            assert.ok(
                harness.mainContent.innerHTML.includes('Normal Checkout Feature'),
                'Valid feature name must render cleanly in Overview'
            );
            assert.ok(
                harness.mainContent.innerHTML.includes('data-action="open-source" data-uri="file:///workspace/features/checkout.feature"'),
                'Valid file:// feature URI must remain navigable in Overview'
            );
            assert.ok(
                !harness.mainContent.innerHTML.includes('injected-cls'),
                'Malformed status must not inject arbitrary CSS classes'
            );

            // Switch to Timeline tab (renders Scenario Outline Results table & Step Inspector)
            harness.dispatchHostMessage({
                protocolVersion: 1,
                version: 2,
                type: 'selection_patch',
                selection: { runId: 'run-xss-audit', tab: 'timeline', scenarioId: 'sc-xss-outline', showOutput: true }
            });
            assertNoActiveHtmlInjection(harness.mainContent.innerHTML, 'Inspector Timeline Tab & Scenario Outline Results');
            assert.ok(
                harness.mainContent.innerHTML.includes('user&lt;script&gt;alert(6)&lt;/script&gt;'),
                'Examples column header must be HTML-escaped'
            );
            assert.ok(
                harness.mainContent.innerHTML.includes('&quot;&gt;&lt;img src=x onerror=alert(7)&gt;'),
                'Examples cell value must be HTML-escaped'
            );
            assert.ok(
                !harness.mainContent.innerHTML.includes('data-uri="javascript:'),
                'Disallowed javascript: featureUri must not produce clickable data-uri in Timeline/Outline'
            );
            assert.ok(
                !harness.mainContent.innerHTML.includes('data-uri="https://evil.example'),
                'Disallowed https: step URI must not produce clickable data-uri in Step Inspector'
            );
            assert.ok(
                !harness.mainContent.innerHTML.includes('data-uri="file:///workspace/../../etc/passwd"'),
                'Path traversal step implementation URI must not produce clickable data-uri'
            );

            // Switch to Failures tab (renders Error callout, Assertion Comparison, Stack Trace, Step Trail)
            harness.dispatchHostMessage({
                protocolVersion: 1,
                version: 3,
                type: 'selection_patch',
                selection: { runId: 'run-xss-audit', tab: 'failures', scenarioId: 'sc-xss-outline', showOutput: true }
            });
            assertNoActiveHtmlInjection(harness.mainContent.innerHTML, 'Inspector Failures Tab');
            assert.ok(
                harness.mainContent.innerHTML.includes('&lt;script&gt;expected()&lt;/script&gt;'),
                'Assertion expected diff must be HTML-escaped'
            );
            assert.ok(
                harness.mainContent.innerHTML.includes('data-action="open-source" data-uri="file:///workspace/steps/auth.py" data-line="42"'),
                'Valid stack trace file:// link must remain clickable'
            );
            assert.ok(
                !harness.mainContent.innerHTML.includes('data-uri="javascript:alert(1)"'),
                'Disallowed stack trace javascript: link must be filtered out'
            );

            // Hover popover for hostile scenario
            const hoverCell = createMiniElement('button');
            hoverCell.setAttribute('data-hover-scenario', 'sc-xss-outline');
            harness.dispatchDocEvent('mouseover', { target: hoverCell });
            assertNoActiveHtmlInjection(harness.popoverEl.innerHTML, 'Inspector Scenario Hover Popover');
            assert.ok(
                harness.popoverEl.innerHTML.includes('Login Outline &lt;img src=x onerror=alert(2)&gt;'),
                'Popover scenario title must be HTML-escaped'
            );

            // Live incremental output_patch appends safely via textContent without injecting HTML
            harness.dispatchHostMessage({
                protocolVersion: 1,
                version: 4,
                type: 'output_patch',
                runId: 'run-xss-audit',
                scenarioId: 'sc-xss-outline',
                outputDelta: '</pre><script>alert("patch")</script><img src=x onerror=alert(99)>',
                scenarioOutputDelta: '</pre><script>alert("patch")</script>'
            });
            assertNoActiveHtmlInjection(harness.outputSlot.innerHTML, 'Inspector Output Drawer after output_patch');

            // Copy button flash must NOT use data-orig-html or write raw HTML back via innerHTML
            const copyBtn = createMiniElement('button');
            copyBtn.setAttribute('data-action', 'copy-text');
            copyBtn.setAttribute('data-label', 'Error');
            copyBtn.setAttribute('data-text', '<script>alert(1)</script>');
            copyBtn.setAttribute('data-orig-html', '<img src=x onerror=alert(1)>');
            const labelSpan = createMiniElement('span');
            labelSpan.textContent = 'Copy';
            copyBtn.appendChild(labelSpan);
            harness.dispatchDocEvent('click', { target: copyBtn });
            harness.flushTimers();
            assert.strictEqual(copyBtn.innerHtmlWriteCount, 0, 'flashCopiedButton must not assign btn.innerHTML');
            assert.strictEqual(copyBtn.textContent, 'Copy', 'flashCopiedButton must restore original child node text safely');

            // Delegated open-source click must block unsafe URIs client-side and allow valid file:// URIs
            harness.postedMessages.length = 0;
            const badOpenBtn = createMiniElement('button');
            badOpenBtn.setAttribute('data-action', 'open-source');
            badOpenBtn.setAttribute('data-uri', 'javascript:alert(1)');
            badOpenBtn.setAttribute('data-line', '1');
            harness.dispatchDocEvent('click', { target: badOpenBtn });
            assert.strictEqual(
                harness.postedMessages.filter(m => m.type === 'openSource').length,
                0,
                'Client click handler must block disallowed open-source URI'
            );

            const goodOpenBtn = createMiniElement('button');
            goodOpenBtn.setAttribute('data-action', 'open-source');
            goodOpenBtn.setAttribute('data-uri', 'file:///workspace/features/checkout.feature');
            goodOpenBtn.setAttribute('data-line', '6');
            harness.dispatchDocEvent('click', { target: goodOpenBtn });
            const sentOpen = harness.postedMessages.filter(m => m.type === 'openSource');
            assert.strictEqual(sentOpen.length, 1);
            assert.strictEqual(sentOpen[0].uri, 'file:///workspace/features/checkout.feature');
            assert.strictEqual(sentOpen[0].line, 6);
        });
    });

    suite('VS Code Markdown rendering surfaces (Sidebar tooltips and SourceLocationPresenter)', () => {
        test('ExecutionSidebarProvider escapes untrusted run names and workspace names in Markdown tooltips', () => {
            const store = new ExecutionResultStore();
            store.applyEvent({
                type: 'run_started',
                runId: 'run-md-1',
                name: '[Click Here](https://evil.example) <img src=x onerror=alert(1)>',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///workspace',
                workspaceName: 'ws [bad](command:workbench.action.terminal.new)',
                totalSelected: 1,
                capabilities: BEHAVE_CAPABILITIES,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'run-md-1',
                status: 'passed',
                timestamp: 1050
            });

            const provider = new RecentExecutionsTreeProvider(store);
            const items = provider.getChildren();
            assert.strictEqual(items.length, 1);
            const item = items[0] as vscode.TreeItem;
            assert.ok(item.tooltip instanceof vscode.MarkdownString);
            const md = item.tooltip as vscode.MarkdownString;
            assert.strictEqual(md.supportHtml, false);
            assert.strictEqual(md.isTrusted, false);
            assert.ok(!md.value.includes('[Click Here](https://evil.example)'), 'Injected Markdown link must be escaped');
            assert.ok(!md.value.includes('[bad](command:'), 'Injected command Markdown link must be escaped');
            assert.ok(md.value.includes('\\[Click Here\\]\\(https://evil.example\\)'));
            provider.dispose();
        });

        test('SourceLocationPresenter.formatMarkdownLink validates URI schemes and escapes bracket injection', () => {
            const safeUri = vscode.Uri.file('/workspace/features/steps/auth.py');
            const normalLink = SourceLocationPresenter.formatMarkdownLink(safeUri, 12, 'steps/auth.py');
            assert.strictEqual(normalLink, '[steps/auth.py](file:///workspace/features/steps/auth.py#12)');

            const bracketLabel = SourceLocationPresenter.formatMarkdownLink(safeUri, 5, 'a](javascript:alert(1))');
            assert.ok(
                bracketLabel.startsWith('[a\\](javascript:alert(1))](file:///'),
                'Closing bracket in display label must be escaped so it cannot terminate the Markdown link'
            );

            const jsUri = vscode.Uri.parse('javascript:alert(1)');
            const jsResult = SourceLocationPresenter.formatMarkdownLink(jsUri, 1, 'Click me');
            assert.ok(!jsResult.includes('javascript:'), 'Disallowed javascript: URI must never appear in Markdown link');
            assert.ok(!jsResult.includes(']('), 'Disallowed URI must render as inert text, not a Markdown link');

            const httpsUri = vscode.Uri.parse('https://evil.example/steal');
            const httpsResult = SourceLocationPresenter.formatMarkdownLink(httpsUri, 1, 'Docs');
            assert.strictEqual(httpsResult, 'Docs', 'External https: URI must render as inert display label, not a source Markdown link');
            assert.ok(!httpsResult.includes(']('), 'External https: URI must not produce a Markdown link');
        });

        test('buildSafeInlineCodeSpan and createUntrustedMarkdownString neutralize Markdown link and backtick injection', () => {
            const { buildSafeInlineCodeSpan, createUntrustedMarkdownString } = require('../../webview/security');

            const md = createUntrustedMarkdownString(true);
            assert.strictEqual(md.isTrusted, false);
            assert.strictEqual(md.supportHtml, false);
            assert.strictEqual(md.supportThemeIcons, true);

            // Backtick breakout attempt must be fenced by strictly longer backticks
            const hostileId = 'foo` [Click](https://phish.example) ``bar';
            const span = buildSafeInlineCodeSpan(hostileId);
            assert.ok(span.startsWith('```') && span.endsWith('```'), `Expected triple-backtick fence, got: ${span}`);
            assert.ok(span.includes(hostileId), 'Code span must preserve literal identifier content inside dynamic fence');

            // Leading/trailing backtick gets space padding per CommonMark spec
            const edgeSpan = buildSafeInlineCodeSpan('`leading`');
            assert.strictEqual(edgeSpan, '`` `leading` ``');

            // Underscores in identifiers remain untouched inside code spans
            assert.strictEqual(buildSafeInlineCodeSpan('step_user_logs_in'), '`step_user_logs_in`');
        });
    });
});
