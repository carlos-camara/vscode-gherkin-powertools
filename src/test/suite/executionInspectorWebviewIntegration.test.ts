import * as assert from 'assert';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    ExecutionInspectorController,
    InspectorHostMessage,
    validateInspectorHostMessage
} from '../../executionInspector/inspectorPanel';
import {
    CurrentExecutionTreeProvider,
    ExecutionAnalysisTreeProvider,
    RecentExecutionsTreeProvider
} from '../../executionInspector/sidebarProvider';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES, BehaveEventNormalizer } from '../../executionInspector/behaveAdapter';
import {
    INSPECTOR_PERSISTED_STATE_KEY,
    PersistedInspectorViewState
} from '../../webview/statePersistence';

interface ParsedInteractiveNode {
    tagName: string;
    id: string;
    attrs: Map<string, string>;
    disabled: boolean;
    value: string;
    textContent: string;
    parent: ParsedInteractiveNode | null;
    children: ParsedInteractiveNode[];
    classList: {
        add(cls: string): void;
        remove(cls: string): void;
        contains(cls: string): boolean;
    };
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    closest(selector: string): ParsedInteractiveNode | null;
    querySelector(selector: string): ParsedInteractiveNode | null;
    querySelectorAll(selector: string): ParsedInteractiveNode[];
    contains(other: unknown): boolean;
    focus(): void;
    setSelectionRange(start: number, end: number): void;
    getBoundingClientRect(): { top: number; bottom: number; left: number; right: number; width: number; height: number };
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    offsetHeight: number;
    offsetWidth: number;
    style: Record<string, string>;
}

function decodeBasicHtmlEntities(raw: string): string {
    return raw
        .replace(/&quot;/g, '"')
        .replace(/&#039;/g, "'")
        .replace(/&#39;/g, "'")
        .replace(/&#96;/g, '`')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function matchesSimpleSelector(node: ParsedInteractiveNode, selector: string): boolean {
    const trimmed = selector.trim();
    if (!trimmed) {
        return false;
    }
    if (trimmed.includes(',')) {
        return trimmed.split(',').some(part => matchesSimpleSelector(node, part));
    }
    // Support descendant combinator (e.g., "#ei-toolbar-slot [data-action=\"toggle-output\"]")
    const parts = trimmed.split(/\s+/).filter(Boolean);
    if (parts.length > 1) {
        const last = parts[parts.length - 1];
        if (!matchesSimpleSelector(node, last)) {
            return false;
        }
        let cursor = node.parent;
        let partIdx = parts.length - 2;
        while (cursor && partIdx >= 0) {
            if (matchesSimpleSelector(cursor, parts[partIdx])) {
                partIdx--;
            }
            cursor = cursor.parent;
        }
        return partIdx < 0;
    }

    let remaining = trimmed;
    const isNotDisabled = remaining.includes(':not(:disabled)');
    if (isNotDisabled) {
        remaining = remaining.replace(':not(:disabled)', '');
        if (node.disabled) {
            return false;
        }
    }

    // Match attribute selectors [name] or [name="val"]
    const attrRegex = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRegex.exec(remaining)) !== null) {
        const attrName = attrMatch[1].trim();
        const expectedVal = attrMatch[2];
        const actual = node.getAttribute(attrName);
        if (actual === null) {
            return false;
        }
        if (expectedVal !== undefined && actual !== expectedVal) {
            return false;
        }
    }
    remaining = remaining.replace(attrRegex, '');

    // Match #id
    const idMatch = remaining.match(/#([A-Za-z0-9_-]+)/);
    if (idMatch) {
        if (node.id !== idMatch[1]) {
            return false;
        }
        remaining = remaining.replace(idMatch[0], '');
    }

    // Match .class
    const classRegex = /\.([A-Za-z0-9_-]+)/g;
    let clsMatch: RegExpExecArray | null;
    while ((clsMatch = classRegex.exec(remaining)) !== null) {
        if (!node.classList.contains(clsMatch[1])) {
            return false;
        }
    }
    remaining = remaining.replace(classRegex, '').trim();

    if (remaining && node.tagName.toLowerCase() !== remaining.toLowerCase()) {
        return false;
    }
    return true;
}

function createInteractiveNode(
    tagName: string,
    attrsObj: Record<string, string>,
    parent: ParsedInteractiveNode | null,
    onFocus?: (n: ParsedInteractiveNode) => void
): ParsedInteractiveNode {
    const attrs = new Map<string, string>();
    for (const [k, v] of Object.entries(attrsObj)) {
        attrs.set(k, v);
    }
    const classes = new Set<string>(
        (attrs.get('class') || '')
            .split(/\s+/)
            .map(s => s.trim())
            .filter(Boolean)
    );
    const node: ParsedInteractiveNode = {
        tagName: tagName.toUpperCase(),
        id: attrs.get('id') || '',
        attrs,
        disabled: attrs.has('disabled'),
        value: attrs.get('value') || '',
        textContent: '',
        parent,
        children: [],
        scrollTop: 0,
        scrollHeight: 120,
        clientHeight: 120,
        offsetHeight: 80,
        offsetWidth: 260,
        style: {},
        classList: {
            add(cls: string) {
                classes.add(cls);
                attrs.set('class', Array.from(classes).join(' '));
            },
            remove(cls: string) {
                classes.delete(cls);
                attrs.set('class', Array.from(classes).join(' '));
            },
            contains(cls: string) {
                return classes.has(cls);
            }
        },
        getAttribute(name: string): string | null {
            if (name === 'class') {
                return classes.size > 0 ? Array.from(classes).join(' ') : null;
            }
            return attrs.has(name) ? attrs.get(name)! : null;
        },
        setAttribute(name: string, value: string): void {
            attrs.set(name, String(value));
            if (name === 'id') {
                node.id = String(value);
            } else if (name === 'disabled') {
                node.disabled = true;
            } else if (name === 'class') {
                classes.clear();
                for (const c of String(value).split(/\s+/).filter(Boolean)) {
                    classes.add(c);
                }
            }
        },
        closest(selector: string): ParsedInteractiveNode | null {
            let cur: ParsedInteractiveNode | null = node;
            while (cur) {
                if (matchesSimpleSelector(cur, selector)) {
                    return cur;
                }
                cur = cur.parent;
            }
            return null;
        },
        querySelector(selector: string): ParsedInteractiveNode | null {
            const all = node.querySelectorAll(selector);
            return all.length > 0 ? all[0] : null;
        },
        querySelectorAll(selector: string): ParsedInteractiveNode[] {
            const matches: ParsedInteractiveNode[] = [];
            const walk = (cur: ParsedInteractiveNode) => {
                for (const child of cur.children) {
                    if (matchesSimpleSelector(child, selector)) {
                        matches.push(child);
                    }
                    walk(child);
                }
            };
            walk(node);
            return matches;
        },
        contains(other: unknown): boolean {
            let cur = other as ParsedInteractiveNode | null;
            while (cur) {
                if (cur === node) {
                    return true;
                }
                cur = cur.parent;
            }
            return false;
        },
        focus() {
            onFocus?.(node);
        },
        setSelectionRange() {
            // Focus selection tracking handled by slot focus tests
        },
        getBoundingClientRect() {
            return { top: 40, bottom: 72, left: 20, right: 200, width: 180, height: 32 };
        }
    };
    return node;
}

const VOID_HTML_TAGS = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'path', 'line', 'circle', 'rect', 'polyline', 'polygon']);

function parseHtmlIntoChildren(
    html: string,
    parent: ParsedInteractiveNode,
    onFocus?: (n: ParsedInteractiveNode) => void
): void {
    parent.children = [];
    parent.textContent = '';
    const stack: ParsedInteractiveNode[] = [parent];
    const tokenRegex = /<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
    let match: RegExpExecArray | null;

    while ((match = tokenRegex.exec(html)) !== null) {
        const [, closeTag, openTag, rawAttrs, selfClose, textChunk] = match;
        if (closeTag) {
            const target = closeTag.toUpperCase();
            while (stack.length > 1) {
                const top = stack.pop()!;
                if (top.tagName === target) {
                    break;
                }
            }
        } else if (openTag) {
            const attrs: Record<string, string> = {};
            if (rawAttrs) {
                const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
                let am: RegExpExecArray | null;
                while ((am = attrRe.exec(rawAttrs)) !== null) {
                    const key = am[1];
                    const rawVal = am[2] ?? am[3] ?? am[4] ?? '';
                    attrs[key] = decodeBasicHtmlEntities(rawVal);
                }
            }
            const curParent = stack[stack.length - 1];
            const child = createInteractiveNode(openTag, attrs, curParent, onFocus);
            curParent.children.push(child);
            if (!selfClose && !VOID_HTML_TAGS.has(openTag.toLowerCase())) {
                stack.push(child);
            }
        } else if (textChunk) {
            const decoded = decodeBasicHtmlEntities(textChunk);
            for (let i = stack.length - 1; i >= 0; i--) {
                stack[i].textContent += decoded;
            }
        }
    }
}

interface InteractiveWebviewSession {
    panel: vscode.WebviewPanel;
    postedHostMessages: InspectorHostMessage[];
    postedClientMessages: unknown[];
    activeIntervals: Set<number>;
    activeTimeouts: Set<number>;
    getHtml(): string;
    getRoot(): ParsedInteractiveNode;
    getText(): string;
    querySelector(selector: string): ParsedInteractiveNode | null;
    querySelectorAll(selector: string): ParsedInteractiveNode[];
    click(selector: string): void;
    input(selector: string, value: string): void;
    change(selector: string, value: string): void;
    keydown(key: string, targetSelector?: string): void;
    sendRawToHost(raw: unknown): void;
    sendRawToClient(raw: unknown): void;
    setVisible(visible: boolean, fireEvent?: boolean): void;
    setPostMessageBehavior(fn: (msg: unknown) => Thenable<boolean> | boolean): void;
    closePanel(): void;
}

/**
 * Wires a mock `vscode.WebviewPanel` directly to an interactive VM execution of the
 * real HTML/JS generated by `getExecutionInspectorHtml(...)`, routing every client
 * `postMessage` into `panel.webview.onDidReceiveMessage` and every host `postMessage`
 * into the client's `window` `message` listener.
 */
function createInteractiveWebviewSession(
    onHostMessageHook?: (msg: InspectorHostMessage) => void
): InteractiveWebviewSession {
    const postedHostMessages: InspectorHostMessage[] = [];
    const postedClientMessages: unknown[] = [];
    const activeIntervals = new Set<number>();
    const activeTimeouts = new Set<number>();

    const onDidDisposeEmitter = new vscode.EventEmitter<void>();
    const onDidChangeViewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
    const onDidReceiveMessageEmitter = new vscode.EventEmitter<unknown>();

    let visible = true;
    let html = '';
    let disposed = false;
    let nextTimerId = 1;

    const docListeners = new Map<string, Array<(evt: any) => void>>();
    const winListeners = new Map<string, Array<(evt: any) => void>>();
    let activeElement: ParsedInteractiveNode | null = null;
    const setActiveFocus = (n: ParsedInteractiveNode) => {
        activeElement = n;
    };

    const rootBody = createInteractiveNode('body', {}, null, setActiveFocus);
    const appNode = createInteractiveNode('div', { id: 'app' }, rootBody, setActiveFocus);
    const popoverNode = createInteractiveNode('div', { id: 'map-popover', 'aria-hidden': 'true' }, rootBody, setActiveFocus);
    const liveRegionNode = createInteractiveNode('div', { id: 'ei-live-region' }, rootBody, setActiveFocus);
    rootBody.children.push(appNode, popoverNode, liveRegionNode);

    const makeSlotHtmlProperty = (node: ParsedInteractiveNode) => {
        let rawHtml = '';
        Object.defineProperty(node, 'innerHTML', {
            configurable: true,
            get: () => rawHtml,
            set: (val: string) => {
                rawHtml = String(val ?? '');
                parseHtmlIntoChildren(rawHtml, node, setActiveFocus);
                // Re-attach innerHTML interceptors on dynamically created slot containers
                for (const slotId of ['ei-toolbar-slot', 'ei-main-slot', 'ei-main-content', 'ei-output-slot']) {
                    const found = node.querySelector(`#${slotId}`);
                    if (found) {
                        makeSlotHtmlProperty(found);
                    }
                }
            }
        });
    };
    makeSlotHtmlProperty(appNode);
    makeSlotHtmlProperty(popoverNode);

    const findById = (id: string): ParsedInteractiveNode | null => {
        if (id === 'app') { return appNode; }
        if (id === 'map-popover') { return popoverNode; }
        if (id === 'ei-live-region') { return liveRegionNode; }
        return appNode.querySelector(`#${id}`);
    };

    const dispatchToClient = (msg: unknown) => {
        if (disposed) {
            return;
        }
        for (const fn of winListeners.get('message') || []) {
            fn({ data: msg });
        }
    };

    let customPostBehavior: ((msg: unknown) => Thenable<boolean> | boolean) | undefined;

    const webview: vscode.Webview = {
        options: { enableScripts: true },
        get html() {
            return html;
        },
        set html(value: string) {
            html = value;
            docListeners.clear();
            winListeners.clear();
            // Extract and run the real embedded script from getExecutionInspectorHtml
            const scriptMatch = value.match(/<script\s+nonce="[^"]+">([\s\S]*?)<\/script>/);
            if (!scriptMatch) {
                return;
            }
            const clientScript = scriptMatch[1];
            const documentMock: any = {
                get activeElement() {
                    return activeElement;
                },
                set activeElement(el: ParsedInteractiveNode | null) {
                    activeElement = el;
                },
                getElementById: (id: string) => findById(id),
                querySelector: (sel: string) => rootBody.querySelector(sel),
                querySelectorAll: (sel: string) => rootBody.querySelectorAll(sel),
                addEventListener: (type: string, fn: (evt: any) => void) => {
                    const list = docListeners.get(type) || [];
                    list.push(fn);
                    docListeners.set(type, list);
                }
            };
            const windowMock: any = {
                innerWidth: 1200,
                innerHeight: 800,
                matchMedia: () => ({ matches: false }),
                addEventListener: (type: string, fn: (evt: any) => void) => {
                    const list = winListeners.get(type) || [];
                    list.push(fn);
                    winListeners.set(type, list);
                }
            };
            const sandbox: Record<string, unknown> = {
                acquireVsCodeApi: () => ({
                    postMessage: (m: unknown) => {
                        // Mirror VS Code Chromium IPC structured-clone boundary into host realm
                        const cloned = JSON.parse(JSON.stringify(m));
                        postedClientMessages.push(cloned);
                        // Deliver asynchronously via microtask just like real VS Code webviews
                        queueMicrotask(() => {
                            if (!disposed) {
                                onDidReceiveMessageEmitter.fire(cloned);
                            }
                        });
                    }
                }),
                document: documentMock,
                window: windowMock,
                setInterval: (_fn: () => void, _ms?: number) => {
                    const id = nextTimerId++;
                    activeIntervals.add(id);
                    return id;
                },
                clearInterval: (id: number) => {
                    activeIntervals.delete(id);
                },
                setTimeout: (_fn: () => void, _ms?: number) => {
                    const id = nextTimerId++;
                    activeTimeouts.add(id);
                    return id;
                },
                clearTimeout: (id: number) => {
                    activeTimeouts.delete(id);
                },
                Date,
                Math,
                Number,
                String,
                Boolean,
                Array,
                Object,
                Set,
                Map,
                WeakMap,
                JSON,
                RegExp,
                parseInt
            };
            sandbox.globalThis = sandbox;
            vm.runInNewContext(clientScript, sandbox, { timeout: 2000 });
        },
        onDidReceiveMessage: onDidReceiveMessageEmitter.event,
        postMessage(message: unknown): Thenable<boolean> {
            if (customPostBehavior) {
                const res = customPostBehavior(message);
                return Promise.resolve(res).then(ok => {
                    if (ok) {
                        postedHostMessages.push(message as InspectorHostMessage);
                        onHostMessageHook?.(message as InspectorHostMessage);
                        dispatchToClient(message);
                    }
                    return ok;
                });
            }
            postedHostMessages.push(message as InspectorHostMessage);
            onHostMessageHook?.(message as InspectorHostMessage);
            dispatchToClient(message);
            return Promise.resolve(true);
        },
        asWebviewUri: (uri: vscode.Uri) => uri,
        cspSource: 'vscode-webview://integration-test'
    };

    const panel = {
        viewType: 'gherkinExecutionInspector',
        title: 'Gherkin Execution Inspector',
        webview,
        options: { retainContextWhenHidden: true },
        viewColumn: vscode.ViewColumn.Active,
        get active() {
            return visible && !disposed;
        },
        get visible() {
            return visible && !disposed;
        },
        onDidDispose: onDidDisposeEmitter.event,
        onDidChangeViewState: onDidChangeViewStateEmitter.event,
        reveal: () => {
            visible = true;
        },
        dispose: () => {
            if (disposed) {
                return;
            }
            disposed = true;
            for (const fn of winListeners.get('unload') || []) {
                fn({});
            }
            onDidDisposeEmitter.fire();
            onDidDisposeEmitter.dispose();
            onDidChangeViewStateEmitter.dispose();
            onDidReceiveMessageEmitter.dispose();
        }
    } as unknown as vscode.WebviewPanel;

    const requireNode = (selector: string): ParsedInteractiveNode => {
        const found = rootBody.querySelector(selector);
        assert.ok(found, `Expected DOM element matching selector "${selector}"`);
        return found!;
    };

    return {
        panel,
        postedHostMessages,
        postedClientMessages,
        activeIntervals,
        activeTimeouts,
        getHtml: () => html,
        getRoot: () => rootBody,
        getText: () =>
            ['ei-toolbar-slot', 'ei-main-content', 'ei-output-slot']
                .map(id => findById(id)?.textContent || '')
                .join('\n'),
        querySelector: (selector: string) => rootBody.querySelector(selector),
        querySelectorAll: (selector: string) => rootBody.querySelectorAll(selector),
        click(selector: string) {
            const target = requireNode(selector);
            for (const fn of docListeners.get('click') || []) {
                fn({ target, preventDefault() {} });
            }
        },
        input(selector: string, value: string) {
            const target = requireNode(selector);
            target.value = value;
            target.setAttribute('value', value);
            for (const fn of docListeners.get('input') || []) {
                fn({ target, preventDefault() {} });
            }
        },
        change(selector: string, value: string) {
            const target = requireNode(selector);
            target.value = value;
            target.setAttribute('value', value);
            for (const fn of docListeners.get('change') || []) {
                fn({ target, preventDefault() {} });
            }
        },
        keydown(key: string, targetSelector?: string) {
            const target = targetSelector ? requireNode(targetSelector) : (activeElement || rootBody);
            for (const fn of docListeners.get('keydown') || []) {
                fn({ key, target, ctrlKey: false, metaKey: false, altKey: false, preventDefault() {} });
            }
        },
        sendRawToHost(raw: unknown) {
            onDidReceiveMessageEmitter.fire(raw);
        },
        sendRawToClient(raw: unknown) {
            dispatchToClient(raw);
        },
        setVisible(nextVisible: boolean, fireEvent = true) {
            visible = nextVisible;
            if (fireEvent && !disposed) {
                onDidChangeViewStateEmitter.fire({ webviewPanel: panel });
            }
        },
        setPostMessageBehavior(fn) {
            customPostBehavior = fn;
        },
        closePanel() {
            panel.dispose();
        }
    };
}

function createInMemoryMemento(): vscode.Memento & { backing: Map<string, unknown> } {
    const backing = new Map<string, unknown>();
    return {
        backing,
        keys: () => Array.from(backing.keys()),
        get<T>(key: string, defaultValue?: T): T {
            return (backing.has(key) ? backing.get(key) : defaultValue) as T;
        },
        async update(key: string, value: unknown): Promise<void> {
            if (value === undefined) {
                backing.delete(key);
            } else {
                backing.set(key, value);
            }
        }
    };
}

function createStubDeps() {
    const runnerCalls: Array<{ kind: string; args: unknown[] }> = [];
    const fakeSymbolCache = {
        async getStepDefinitions() {
            return [];
        },
        async updateFile() {
            // No-op stub
        }
    } as any;
    const fakeRunner = {
        rerunTarget: async (uri: vscode.Uri, line?: number) => {
            runnerCalls.push({ kind: 'rerunTarget', args: [uri.toString(), line] });
            return { executed: true };
        },
        rerunTargets: async (targets: Array<{ uri: vscode.Uri; line?: number }>) => {
            runnerCalls.push({ kind: 'rerunTargets', args: [targets.length] });
            return { executed: true, resolvedCount: targets.length, skippedCount: 0 };
        },
        rerunRun: async (runId: string) => {
            runnerCalls.push({ kind: 'rerunRun', args: [runId] });
            return { executed: true };
        },
        debugTarget: async (uri: vscode.Uri, line?: number) => {
            runnerCalls.push({ kind: 'debugTarget', args: [uri.toString(), line] });
            return { executed: true };
        }
    };
    return { fakeSymbolCache, fakeRunner, runnerCalls };
}

function seedInteractiveRun(
    store: ExecutionResultStore,
    opts: {
        runId: string;
        name: string;
        workspaceId?: string;
        finish?: boolean;
        includeFailure?: boolean;
        baseTs?: number;
        output?: string;
    }
): { passId: string; failId: string; passStep1: string; passStep2: string } {
    const baseTs = opts.baseTs ?? 10_000;
    const ws = opts.workspaceId ?? 'file:///ws/inspector-int';
    const passId = `${ws}/features/auth.feature#scenario:4`;
    const failId = `${ws}/features/billing.feature#scenario:10`;
    const passStep1 = `${passId}#step:0`;
    const passStep2 = `${passId}#step:1`;

    store.applyEvent({
        type: 'run_started',
        runId: opts.runId,
        name: opts.name,
        framework: 'Behave',
        mode: 'run',
        workspaceId: ws,
        workspaceName: 'inspector-int',
        capabilities: BEHAVE_CAPABILITIES,
        totalSelected: opts.includeFailure === false ? 1 : 2,
        timestamp: baseTs
    });

    store.applyEvent({
        type: 'scenario_enqueued',
        runId: opts.runId,
        scenario: {
            id: passId,
            featureId: `${ws}/features/auth.feature`,
            featureName: 'Authentication',
            featureUri: `${ws}/features/auth.feature`,
            scenarioId: passId,
            scenarioName: 'Login succeeds',
            isOutlineExample: false,
            tags: ['@smoke'],
            line: 4
        }
    });
    store.applyEvent({ type: 'scenario_started', runId: opts.runId, scenarioId: passId, timestamp: baseTs + 10 });
    store.applyEvent({
        type: 'step_started',
        runId: opts.runId,
        scenarioId: passId,
        stepId: passStep1,
        index: 0,
        keyword: 'Given',
        text: 'a registered account',
        timestamp: baseTs + 10
    });
    store.applyEvent({
        type: 'step_finished',
        runId: opts.runId,
        scenarioId: passId,
        stepId: passStep1,
        index: 0,
        keyword: 'Given',
        text: 'a registered account',
        status: 'passed',
        durationMs: 18,
        endTime: baseTs + 28
    });
    store.applyEvent({
        type: 'step_started',
        runId: opts.runId,
        scenarioId: passId,
        stepId: passStep2,
        index: 1,
        keyword: 'Then',
        text: 'the dashboard loads',
        timestamp: baseTs + 28
    });
    store.applyEvent({
        type: 'step_finished',
        runId: opts.runId,
        scenarioId: passId,
        stepId: passStep2,
        index: 1,
        keyword: 'Then',
        text: 'the dashboard loads',
        status: 'passed',
        durationMs: 42,
        endTime: baseTs + 70
    });
    store.applyEvent({
        type: 'scenario_finished',
        runId: opts.runId,
        scenarioId: passId,
        status: 'passed',
        durationMs: 60,
        endTime: baseTs + 70
    });

    if (opts.includeFailure !== false) {
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: opts.runId,
            scenario: {
                id: failId,
                featureId: `${ws}/features/billing.feature`,
                featureName: 'Billing',
                featureUri: `${ws}/features/billing.feature`,
                scenarioId: failId,
                scenarioName: 'Invoice total mismatch',
                isOutlineExample: false,
                tags: ['@billing'],
                line: 10
            }
        });
        store.applyEvent({ type: 'scenario_started', runId: opts.runId, scenarioId: failId, timestamp: baseTs + 80 });
        store.applyEvent({
            type: 'step_finished',
            runId: opts.runId,
            scenarioId: failId,
            stepId: `${failId}#step:0`,
            index: 0,
            keyword: 'Then',
            text: 'invoice total equals 100',
            status: 'failed',
            durationMs: 25,
            endTime: baseTs + 105,
            error: {
                exceptionType: 'AssertionError',
                message: 'AssertionError: expected 100 but received 95'
            }
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: opts.runId,
            scenarioId: failId,
            status: 'failed',
            durationMs: 25,
            endTime: baseTs + 105,
            error: {
                exceptionType: 'AssertionError',
                message: 'AssertionError: expected 100 but received 95'
            }
        });
    }

    if (opts.output) {
        store.applyEvent({ type: 'output_appended', runId: opts.runId, text: opts.output });
    }
    if (opts.finish !== false) {
        store.applyEvent({ type: 'run_finished', runId: opts.runId, timestamp: baseTs + 150 });
    }

    return { passId, failId, passStep1, passStep2 };
}

async function flushMicrotasks(ticks = 4): Promise<void> {
    for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
    }
}

async function waitMs(ms: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, ms));
}

suite('Execution Inspector Webview Integration Suite', () => {
    test('Real Extension Host WebviewPanel: opens, syncs with sidebar providers, rotates CSP nonce on reopen, and disposes cleanly', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const memento = createInMemoryMemento();
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        const currentTree = new CurrentExecutionTreeProvider(store);
        const analysisTree = new ExecutionAnalysisTreeProvider(store);
        const recentTree = new RecentExecutionsTreeProvider(store);

        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            fakeRunner,
            25,
            undefined,
            memento
        );

        try {
            seedInteractiveRun(store, {
                runId: 'real-host-run-1',
                name: 'Real Host Suite',
                finish: false,
                output: 'Booting Behave...\n'
            });

            // Uses the REAL unmodified vscode.window.createWebviewPanel in the Extension Host
            controller.open({ tab: 'overview' });
            assert.strictEqual(controller.isOpen(), true);

            const panel1 = (controller as any).panel as vscode.WebviewPanel;
            assert.ok(panel1, 'Real VS Code WebviewPanel must be created');
            assert.strictEqual(panel1.viewType, 'gherkinExecutionInspector');
            const nonce1Match = panel1.webview.html.match(/nonce="([A-Za-z0-9+/=_-]+)"/);
            assert.ok(nonce1Match, 'Initial real webview HTML must embed a strict CSP nonce');

            // Live store updates flow through real WebviewPanel and stay synchronized with native sidebar TreeViews
            store.applyEvent({ type: 'output_appended', runId: 'real-host-run-1', text: 'Running Billing...\n' });
            store.applyEvent({ type: 'run_finished', runId: 'real-host-run-1', timestamp: 10_300 });
            await waitMs(40);

            assert.strictEqual(analysisTree.getChildren()[2].label, 'Failures (1)');
            assert.ok(String(recentTree.getChildren()[0].label).includes('Run #1'));
            assert.strictEqual(currentTree.getChildren().some(i => i.label === 'Failed' && i.description === '1'), true);

            // Switch tab & toggle output, then close the real panel and reopen it
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectTab', tab: 'failures' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'toggleOutput', showOutput: true });
            panel1.dispose();
            await waitMs(25);
            assert.strictEqual(controller.isOpen(), false);
            assert.strictEqual(controller.getLifecycleResourceCounts().panelDisposables, 0);

            controller.open();
            assert.strictEqual(controller.isOpen(), true);
            const panel2 = (controller as any).panel as vscode.WebviewPanel;
            assert.notStrictEqual(panel2, panel1);
            const nonce2Match = panel2.webview.html.match(/nonce="([A-Za-z0-9+/=_-]+)"/);
            assert.ok(nonce2Match && nonce2Match[1] !== nonce1Match![1], 'Reopened real WebviewPanel must rotate CSP nonce');
            assert.strictEqual(store.getSelection().tab, 'failures');
            assert.strictEqual(store.getSelection().showOutput, true);

            // Dispose controller and verify complete resource cleanup + post-disposal safety
            controller.dispose();
            const counts = controller.getLifecycleResourceCounts();
            assert.strictEqual(counts.disposed, true);
            assert.strictEqual(counts.isOpen, false);
            assert.strictEqual(counts.panelDisposables, 0);
            assert.strictEqual(counts.controllerDisposables, 0);
            assert.strictEqual(counts.hasUpdateTimer, false);

            // Post-disposal calls must remain safe no-ops
            controller.open({ tab: 'timeline' });
            assert.strictEqual(controller.isOpen(), false);
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectTab', tab: 'overview' });
            assert.strictEqual(store.getSelection().tab, 'failures');
        } finally {
            controller.dispose();
            currentTree.dispose();
            analysisTree.dispose();
            recentTree.dispose();
            store.dispose();
        }
    });

    test('Normal success case: bidirectional message protocol, interactive filters, selection sync, keyboard tab switching, and output search', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const memento = createInMemoryMemento();
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        const origCreate = vscode.window.createWebviewPanel;
        const session = createInteractiveWebviewSession();
        (vscode.window as any).createWebviewPanel = () => session.panel;

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 15, undefined, memento);

        try {
            const { passId, failId, passStep2 } = seedInteractiveRun(store, {
                runId: 'int-normal-1',
                name: 'Interactive Checkout',
                output: 'alpha line\nAssertionError: mismatch\nomega line\n'
            });

            controller.open({ tab: 'overview' });
            await flushMicrotasks();

            // 1. Handshake: client automatically sent versioned 'ready' -> host replied with valid 'snapshot'
            assert.ok(
                session.postedClientMessages.some((m: any) => m?.protocolVersion === 1 && m?.type === 'ready'),
                'Client bootstrap must post protocolVersion: 1 ready handshake'
            );
            assert.ok(session.postedHostMessages.length >= 1);
            assert.strictEqual(session.postedHostMessages[0].type, 'snapshot');
            assert.ok(validateInspectorHostMessage(session.postedHostMessages[0]));

            // Verify both scenarios render initially in Execution Map
            assert.strictEqual(session.querySelectorAll('[data-map-nav-item="1"]').length, 2);

            // 2. Interactive filter: click 'failed' filter chip -> DOM filters to 1 item and syncs uiState to host
            session.click('[data-action="map-filter"][data-filter="failed"]');
            await flushMicrotasks();
            assert.strictEqual(session.querySelectorAll('[data-map-nav-item="1"]').length, 1);
            assert.strictEqual(controller.getUiState().mapFilter, 'failed');

            // Search input narrows and clears cleanly
            session.input('[data-action="map-search"]', 'no-such-scenario');
            await flushMicrotasks();
            assert.strictEqual(session.querySelectorAll('[data-map-nav-item="1"]').length, 0);
            session.click('[data-action="reset-map-filters"]');
            await flushMicrotasks();
            assert.strictEqual(session.querySelectorAll('[data-map-nav-item="1"]').length, 2);
            assert.strictEqual(controller.getUiState().mapFilter, 'all');

            // 3. Click failed scenario card -> navigates to Failures tab, updates store + persisted workspaceState
            session.click(`[data-action="inspect-scenario"][data-scenario-id="${failId}"]`);
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().tab, 'failures');
            assert.strictEqual(store.getSelection().scenarioId, failId);
            const persistedAfterCardClick = memento.get<PersistedInspectorViewState>(INSPECTOR_PERSISTED_STATE_KEY);
            assert.strictEqual(persistedAfterCardClick?.tab, 'failures', 'Tab change via selectScenario must persist to workspaceState');
            assert.ok(
                session.postedHostMessages.some(m => m.type === 'selection_patch' && m.selection.tab === 'failures'),
                'Host must acknowledge selection change via lightweight selection_patch'
            );
            assert.ok(session.getText().includes('Invoice total mismatch'));

            // 4. Keyboard shortcut '2' switches to Timeline; selecting scenario + clicking step syncs selectedStepId
            session.keydown('2');
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().tab, 'timeline');
            session.change('[data-action="select-timeline-scenario"]', passId);
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().scenarioId, passId);
            session.click(`[data-action="select-step"][data-step-id="${passStep2}"]`);
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().stepId, passStep2);
            assert.strictEqual(controller.getUiState().selectedStepId, passStep2);

            // 5. Toggle Output Drawer & filter output lines interactively
            session.click('#ei-toolbar-slot [data-action="toggle-output"]');
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().showOutput, true);
            const outputPre = session.querySelector('.output-pre');
            assert.ok(outputPre && outputPre.textContent.includes('alpha line') && outputPre.textContent.includes('omega line'));

            session.input('[data-action="output-search"]', 'AssertionError');
            await flushMicrotasks();
            const filteredPre = session.querySelector('.output-pre');
            assert.ok(filteredPre && filteredPre.textContent.includes('AssertionError: mismatch'));
            assert.ok(!filteredPre.textContent.includes('omega line'));
            assert.strictEqual(controller.getUiState().outputSearch, 'AssertionError');
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Reopen & run-switch reconciliation: restores durable preferences while resetting stale run-bound filters without client overwrite', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const memento = createInMemoryMemento();
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        const origCreate = vscode.window.createWebviewPanel;
        const sessions: InteractiveWebviewSession[] = [];
        (vscode.window as any).createWebviewPanel = () => {
            const s = createInteractiveWebviewSession();
            sessions.push(s);
            return s.panel;
        };

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 15, undefined, memento);

        try {
            seedInteractiveRun(store, {
                runId: 'reopen-run-1',
                name: 'Run One',
                baseTs: 10_000,
                output: 'run-one-secret-line\n',
                finish: false
            });
            // Add a second distinct failure so Run 1 renders similar-failure cluster chips
            const fail2Id = 'file:///ws/inspector-int/features/billing.feature#scenario:20';
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'reopen-run-1',
                scenario: {
                    id: fail2Id,
                    featureId: 'file:///ws/inspector-int/features/billing.feature',
                    featureName: 'Billing',
                    featureUri: 'file:///ws/inspector-int/features/billing.feature',
                    scenarioId: fail2Id,
                    scenarioName: 'Timeout calling gateway',
                    isOutlineExample: false,
                    line: 20
                }
            });
            store.applyEvent({ type: 'scenario_started', runId: 'reopen-run-1', scenarioId: fail2Id, timestamp: 10_110 });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'reopen-run-1',
                scenarioId: fail2Id,
                status: 'failed',
                durationMs: 30,
                endTime: 10_140,
                error: { exceptionType: 'TimeoutError', message: 'TimeoutError: payment gateway timed out' }
            });
            store.applyEvent({ type: 'run_finished', runId: 'reopen-run-1', timestamp: 10_200 });

            controller.open({ tab: 'overview' });
            await flushMicrotasks();

            const firstSession = sessions[0];
            // Set durable preferences (grid view + showOutput) and run-bound filters (outputSearch + failureClusterId)
            firstSession.click('[data-action="set-map-view"][data-view="grid"]');
            firstSession.click('#ei-toolbar-slot [data-action="toggle-output"]');
            await flushMicrotasks();
            firstSession.input('[data-action="output-search"]', 'run-one-secret');
            firstSession.click('[data-action="select-tab"][data-tab="failures"]');
            await flushMicrotasks();

            const clusterBtn = firstSession
                .querySelectorAll('[data-action="failure-cluster"]')
                .find(b => b.getAttribute('data-cluster-id') !== 'all');
            assert.ok(clusterBtn, 'Expected a failure cluster filter button in Run 1');
            const run1ClusterId = clusterBtn!.getAttribute('data-cluster-id')!;
            firstSession.click(`[data-action="failure-cluster"][data-cluster-id="${run1ClusterId}"]`);
            await flushMicrotasks();

            assert.strictEqual(controller.getUiState().mapViewMode, 'grid');
            assert.strictEqual(controller.getUiState().failureClusterId, run1ClusterId);
            assert.strictEqual(controller.getUiState().outputSearch, 'run-one-secret');

            // Switch to a brand new Run 2 WHILE OPEN -> client MUST reconcile run-bound filters instead of echoing stale values back!
            seedInteractiveRun(store, {
                runId: 'reopen-run-2',
                name: 'Run Two',
                baseTs: 20_000,
                output: 'run-two-fresh-output\n'
            });
            await waitMs(40);
            await flushMicrotasks();

            assert.strictEqual(store.getSelectedRun()?.id, 'reopen-run-2');
            assert.strictEqual(controller.getUiState().mapViewMode, 'grid', 'Durable mapViewMode preference must survive run switch');
            assert.strictEqual(controller.getUiState().failureClusterId, 'all', 'Client syncUiState must not overwrite reconciled failureClusterId with Run 1 cluster');
            assert.strictEqual(controller.getUiState().outputSearch, '', 'Client syncUiState must not overwrite reconciled outputSearch with Run 1 query');

            // Close panel -> verify client unload cleared timers and host released panel resources
            firstSession.closePanel();
            await flushMicrotasks();
            assert.strictEqual(controller.isOpen(), false);
            assert.strictEqual(firstSession.activeIntervals.size, 0);
            assert.strictEqual(controller.getLifecycleResourceCounts().panelDisposables, 0);

            // Mutate store while closed (Run 3 arrives and finishes) -> zero host messages posted while closed
            const postedBeforeClosedRun = firstSession.postedHostMessages.length;
            seedInteractiveRun(store, {
                runId: 'reopen-run-3',
                name: 'Run Three While Closed',
                baseTs: 30_000,
                output: 'run-three-output\n'
            });
            await waitMs(40);
            assert.strictEqual(firstSession.postedHostMessages.length, postedBeforeClosedRun);

            // Reopen panel -> restores persisted preferences and shows Run 3 cleanly
            controller.open();
            await flushMicrotasks();
            assert.strictEqual(sessions.length, 2);
            const secondSession = sessions[1];
            assert.strictEqual(controller.getUiState().mapViewMode, 'grid');
            assert.ok(secondSession.getText().includes('Run Three While Closed'));
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Concurrent runs: active selected run is not hijacked, output_patch streams to active run only, and interactive run picker switches cleanly', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const memento = createInMemoryMemento();
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        const origCreate = vscode.window.createWebviewPanel;
        const session = createInteractiveWebviewSession();
        (vscode.window as any).createWebviewPanel = () => session.panel;

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 15, undefined, memento);

        try {
            // Start Run A (active, unfinished) and open Inspector with output drawer open
            seedInteractiveRun(store, {
                runId: 'conc-run-A',
                name: 'Workspace Alpha Live',
                workspaceId: 'file:///ws/alpha',
                finish: false,
                baseTs: 10_000,
                output: 'alpha-init\n'
            });
            controller.open({ tab: 'overview', showOutput: true });
            await flushMicrotasks();

            // Client live clock interval must be active for running Run A
            assert.strictEqual(session.activeIntervals.size, 1, 'Active run must start client live clock interval');

            // Start concurrent Run B (Workspace Beta) while Run A is still running
            seedInteractiveRun(store, {
                runId: 'conc-run-B',
                name: 'Workspace Beta Live',
                workspaceId: 'file:///ws/beta',
                finish: false,
                includeFailure: false,
                baseTs: 11_000,
                output: 'beta-init\n'
            });
            await waitMs(40);
            await flushMicrotasks();

            // Run A must remain selected; Run B must NOT hijack focus or leak its output into Run A's drawer
            assert.strictEqual(store.getSelectedRun()?.id, 'conc-run-A');
            assert.strictEqual(store.getAllRuns().length, 2);

            store.applyEvent({ type: 'output_appended', runId: 'conc-run-A', text: 'alpha-streamed-chunk\n' });
            store.applyEvent({ type: 'output_appended', runId: 'conc-run-B', text: 'beta-isolated-chunk\n' });
            await waitMs(40);
            await flushMicrotasks();

            const preA = session.querySelector('.output-pre');
            assert.ok(preA && preA.textContent.includes('alpha-streamed-chunk'));
            assert.ok(!preA.textContent.includes('beta-isolated-chunk'), 'Concurrent Run B output must never bleed into Run A view');

            // User opens Run Picker and switches interactively to concurrent Run B
            session.click('#run-picker-trigger');
            await flushMicrotasks();
            session.click('[data-action="choose-run"][data-run-id="conc-run-B"]');
            await flushMicrotasks();

            assert.strictEqual(store.getSelectedRun()?.id, 'conc-run-B');
            assert.ok(session.getText().includes('Workspace Beta Live'));
            const preB = session.querySelector('.output-pre');
            assert.ok(preB && preB.textContent.includes('beta-isolated-chunk'));
            assert.ok(!preB.textContent.includes('alpha-streamed-chunk'));

            // Finish Run A in the background while Run B is inspected -> Run B stays selected and active
            store.applyEvent({ type: 'run_finished', runId: 'conc-run-A', timestamp: 12_000 });
            await waitMs(40);
            await flushMicrotasks();
            assert.strictEqual(store.getSelectedRun()?.id, 'conc-run-B');
            assert.strictEqual(store.getRun('conc-run-A')?.status, 'failed');
            assert.strictEqual(session.activeIntervals.size, 1, 'Live clock stays active while selected Run B is still running');

            // Finish Run B -> terminal flush clears client live clock interval automatically
            store.applyEvent({ type: 'run_finished', runId: 'conc-run-B', timestamp: 12_500 });
            await flushMicrotasks();
            assert.strictEqual(store.getRun('conc-run-B')?.status, 'passed');
            assert.strictEqual(session.activeIntervals.size, 0, 'Client live clock interval must clear when selected run completes');
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Invalid messages & dropped delivery recovery: malformed webview/host payloads and failed postMessage never corrupt state', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const memento = createInMemoryMemento();
        const { fakeSymbolCache, fakeRunner, runnerCalls } = createStubDeps();
        const origCreate = vscode.window.createWebviewPanel;
        const origShowInfo = vscode.window.showInformationMessage;
        const origShowWarn = vscode.window.showWarningMessage;
        const infoMessages: string[] = [];
        const warnMessages: string[] = [];

        const session = createInteractiveWebviewSession();
        (vscode.window as any).createWebviewPanel = () => session.panel;
        (vscode.window as any).showInformationMessage = async (msg: string) => {
            infoMessages.push(msg);
            return undefined;
        };
        (vscode.window as any).showWarningMessage = async (msg: string) => {
            warnMessages.push(msg);
            return undefined;
        };

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 15, undefined, memento);

        try {
            const { passId } = seedInteractiveRun(store, {
                runId: 'safe-run-1',
                name: 'Protocol Resilience Suite'
            });
            controller.open({ tab: 'overview' });
            await flushMicrotasks();

            const baselineSelection = { ...store.getSelection() };
            const baselineUi = controller.getUiState();

            // 1. Hostile / malformed webview -> host payloads must all be rejected cleanly
            const invalidPayloads: unknown[] = [
                null,
                'not-an-object',
                42,
                { protocolVersion: 99, type: 'selectTab', tab: 'failures' },
                { protocolVersion: 1, type: 'executeArbitraryCommand', command: 'workbench.action.terminal.new' },
                { protocolVersion: 1, type: 'selectTab', tab: 'failures', unexpectedExtra: true },
                { protocolVersion: 1, type: 'selectTab', tab: 'not-a-tab' },
                { protocolVersion: 1, type: 'selectScenario', scenarioId: 'nonexistent-scenario-id', tab: 'failures' },
                { protocolVersion: 1, type: 'openSource', uri: 'javascript:alert(1)', line: 1 },
                { protocolVersion: 1, type: 'openSource', uri: 'file:///ws/../etc/passwd', line: 1 },
                { protocolVersion: 1, type: 'copyText', text: 'x'.repeat(300_000), label: 'oversized' },
                JSON.parse('{"protocolVersion":1,"type":"syncUiState","uiState":{"__proto__":{"polluted":true}}}')
            ];
            for (const bad of invalidPayloads) {
                session.sendRawToHost(bad);
            }
            await flushMicrotasks();

            assert.deepStrictEqual(store.getSelection(), baselineSelection, 'Invalid webview messages must not mutate selection');
            assert.deepStrictEqual(controller.getUiState(), baselineUi, 'Invalid webview messages must not mutate uiState');
            assert.strictEqual(runnerCalls.length, 0, 'Invalid messages must never invoke execution runner');
            assert.strictEqual(({} as Record<string, unknown>).polluted, undefined, 'Prototype pollution must be impossible');

            // Evicted runId in selectRun falls back gracefully to latest retained run with an info notice
            session.sendRawToHost({ protocolVersion: 1, type: 'selectRun', runId: 'evicted-run-999' });
            await flushMicrotasks();
            assert.strictEqual(store.getSelectedRun()?.id, 'safe-run-1');
            assert.ok(infoMessages.some(m => m.includes('evicted from history')));

            // 2. Malformed & stale host -> webview payloads must be ignored cleanly by client
            session.sendRawToClient(null);
            session.sendRawToClient({ protocolVersion: 2, type: 'selection_patch', version: 999, selection: { tab: 'failures' } });
            session.sendRawToClient({ protocolVersion: 1, type: 'selection_patch', version: 0, selection: { tab: 'failures' } });
            session.sendRawToClient({ protocolVersion: 1, type: 'output_patch', version: 999, runId: 'other-run', outputDelta: 'SHOULD_NOT_APPEAR' });
            await flushMicrotasks();
            assert.ok(!session.getText().includes('SHOULD_NOT_APPEAR'));
            assert.strictEqual(store.getSelection().tab, 'overview');

            // 3. Dropped postMessage delivery triggers automatic recovery snapshot resync
            let dropOnce = true;
            session.setPostMessageBehavior(() => {
                if (dropOnce) {
                    dropOnce = false;
                    return Promise.resolve(false);
                }
                return Promise.resolve(true);
            });
            store.selectScenario(passId, 'timeline');
            await waitMs(45);
            await flushMicrotasks();

            const metrics = controller.getUpdateMetrics();
            assert.strictEqual(metrics.droppedDeliveries, 1, 'Dropped delivery must be tracked');
            assert.ok(
                session.postedHostMessages[session.postedHostMessages.length - 1].type === 'snapshot',
                'Controller must automatically resync with a full snapshot after dropped delivery'
            );
            assert.strictEqual(store.getSelection().tab, 'timeline');
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            (vscode.window as any).showInformationMessage = origShowInfo;
            (vscode.window as any).showWarningMessage = origShowWarn;
            controller.dispose();
            store.dispose();
        }
    });

    test('Missing data & degraded capabilities: empty store, zero-scenario run, missing URIs/durations, and unsupported actions degrade cleanly', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        const origCreate = vscode.window.createWebviewPanel;
        const origExecCmd = vscode.commands.executeCommand;
        const origShowInfo = vscode.window.showInformationMessage;
        const executedCommands: string[] = [];
        const infoMessages: string[] = [];

        const session = createInteractiveWebviewSession();
        (vscode.window as any).createWebviewPanel = () => session.panel;
        (vscode.commands as any).executeCommand = async (cmd: string) => {
            executedCommands.push(cmd);
            return undefined;
        };
        (vscode.window as any).showInformationMessage = async (msg: string) => {
            infoMessages.push(msg);
            return undefined;
        };

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 15);

        try {
            // 1. Empty store (no runs yet): renders empty onboarding state and actionable buttons dispatch allowlisted commands
            controller.open({ tab: 'overview' });
            await flushMicrotasks();
            const openTestingBtn = session.querySelector('[data-action="open-testing-view"]');
            assert.ok(openTestingBtn, 'Empty state must render actionable Open Testing View button');
            session.click('[data-action="open-testing-view"]');
            await flushMicrotasks();
            assert.ok(executedCommands.includes('workbench.view.testing.focus'));

            // 2. Degraded run: unsupported capabilities + missing featureUri + 0 steps + unknown duration + process error
            store.applyEvent({
                type: 'run_started',
                runId: 'degraded-missing-1',
                name: 'Unsupported Runner Snapshot',
                framework: 'CustomRunner',
                mode: 'run',
                workspaceId: 'file:///ws/degraded',
                capabilities: createDefaultCapabilities({
                    scenarioStatus: true,
                    stepStatus: false,
                    stepDurations: false,
                    executionLogs: false,
                    sourceNavigation: false,
                    debugging: false,
                    outlineExampleGranularity: false
                }),
                totalSelected: 1,
                timestamp: 50_000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'degraded-missing-1',
                scenarioId: 'sc-missing-meta',
                featureName: '',
                scenarioName: '',
                timestamp: 50_010
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'degraded-missing-1',
                scenarioId: 'sc-missing-meta',
                status: 'unknown',
                endTime: 50_020
            });
            store.applyEvent({
                type: 'run_errored',
                runId: 'degraded-missing-1',
                error: { message: 'Runner aborted before reporting steps', isHookOrProcessError: true },
                timestamp: 50_030
            });
            await waitMs(40);
            await flushMicrotasks();

            const renderedOverview = session.getText();
            assert.ok(!renderedOverview.includes('NaN'), 'Missing timings must never render NaN');
            assert.ok(!renderedOverview.includes('undefined'), 'Missing metadata must never leak literal undefined');

            // Switching across all tabs and opening Output Drawer works without errors and states unsupported logs truthfully
            session.click('[data-action="select-tab"][data-tab="timeline"]');
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().tab, 'timeline');

            session.click('[data-action="select-tab"][data-tab="failures"]');
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().tab, 'failures');
            assert.ok(session.getText().includes('Runner aborted before reporting steps'));

            session.click('#ei-toolbar-slot [data-action="toggle-output"]');
            await flushMicrotasks();
            const pre = session.querySelector('.output-pre');
            assert.ok(
                pre && pre.textContent.includes('not supported by this framework'),
                'Output drawer must explain truthfully when executionLogs capability is unsupported'
            );

            // Attempting openSource when sourceNavigation is unsupported is blocked cleanly with an info message
            session.sendRawToHost({ protocolVersion: 1, type: 'openSource', uri: 'file:///ws/degraded/a.feature', line: 5 });
            await flushMicrotasks();
            assert.ok(infoMessages.some(m => m.includes('Source navigation is not supported')));
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            (vscode.commands as any).executeCommand = origExecCmd;
            (vscode.window as any).showInformationMessage = origShowInfo;
            controller.dispose();
            store.dispose();
        }
    });

    test('Failures view polish: readable disabled primary buttons, concrete failed step index/line, and disambiguated colliding cluster chips', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const memento = createInMemoryMemento();
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        const origCreate = vscode.window.createWebviewPanel;
        const session = createInteractiveWebviewSession();
        (vscode.window as any).createWebviewPanel = () => session.panel;

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 15, undefined, memento);

        try {
            const msgA = "ASSERT FAILED: Expected payment status 'APPROVED' but got 'DECLINED'";
            const msgB = "ASSERT FAILED: Expected payment status 'APPROVED' but got 'REJECTED'";
            const ws = 'file:///ws/polish';
            const featureUri = `${ws}/pay.feature`;
            store.applyEvent({
                type: 'run_started',
                runId: 'polish-run-1',
                name: 'Failures Polish Check',
                framework: 'Behave',
                workspaceId: ws,
                workspaceName: 'polish',
                mode: 'run',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 4,
                timestamp: 60_000
            });

            const emitFailedScenario = (
                scId: string,
                scenarioName: string,
                line: number,
                stepText: string,
                errLine: number,
                errMsg: string,
                ts: number
            ) => {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId: 'polish-run-1',
                    scenario: {
                        id: scId,
                        featureId: featureUri,
                        featureName: 'Pay',
                        featureUri,
                        scenarioId: scId,
                        scenarioName,
                        isOutlineExample: false,
                        tags: ['@payments'],
                        line
                    }
                });
                store.applyEvent({
                    type: 'scenario_started',
                    runId: 'polish-run-1',
                    scenarioId: scId,
                    timestamp: ts
                });
                store.applyEvent({
                    type: 'step_started',
                    runId: 'polish-run-1',
                    scenarioId: scId,
                    stepId: `${scId}:s1`,
                    index: 0,
                    keyword: 'Given',
                    text: 'payment service is ready',
                    location: { uri: featureUri, line: line + 1, displayPath: 'pay.feature' },
                    timestamp: ts + 1
                });
                store.applyEvent({
                    type: 'step_finished',
                    runId: 'polish-run-1',
                    scenarioId: scId,
                    stepId: `${scId}:s1`,
                    index: 0,
                    keyword: 'Given',
                    text: 'payment service is ready',
                    status: 'passed',
                    durationMs: 2,
                    endTime: ts + 3
                });
                store.applyEvent({
                    type: 'step_started',
                    runId: 'polish-run-1',
                    scenarioId: scId,
                    stepId: `${scId}:s2`,
                    index: 1,
                    keyword: 'Then',
                    text: stepText,
                    location: { uri: featureUri, line: line + 2, displayPath: 'pay.feature' },
                    timestamp: ts + 4
                });
                store.applyEvent({
                    type: 'step_finished',
                    runId: 'polish-run-1',
                    scenarioId: scId,
                    stepId: `${scId}:s2`,
                    index: 1,
                    keyword: 'Then',
                    text: stepText,
                    status: 'failed',
                    durationMs: 5,
                    location: { uri: featureUri, line: line + 2, displayPath: 'pay.feature' },
                    error: {
                        message: errMsg,
                        exceptionType: 'AssertionError',
                        location: { uri: `${ws}/steps/inspector_steps.py`, line: errLine, displayPath: 'inspector_steps.py' }
                    },
                    endTime: ts + 9
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: 'polish-run-1',
                    scenarioId: scId,
                    status: 'failed',
                    durationMs: 9,
                    endTime: ts + 10
                });
            };

            emitFailedScenario('sc-c1-a', 'Cluster A member 1', 10, 'the payment response status is "APPROVED"', 65, msgA, 60_010);
            emitFailedScenario('sc-c1-b', 'Cluster A member 2', 20, 'the payment response status is "APPROVED"', 65, msgA, 60_030);
            emitFailedScenario('sc-c2-a', 'Cluster B member 1', 30, 'the payment outcome matches "APPROVED"', 73, msgB, 60_050);
            emitFailedScenario('sc-c2-b', 'Cluster B member 2', 40, 'the payment outcome matches "APPROVED"', 73, msgB, 60_070);

            // Leave run active to inspect disabled primary button styling + Failures details
            controller.open({ tab: 'failures' });
            await flushMicrotasks();

            assert.ok(
                session.panel.webview.html.includes('.btn.primary:disabled {') &&
                session.panel.webview.html.includes('background: var(--ei-btn2-bg);'),
                'Disabled primary buttons must switch to neutral disabled background for Light/Dark/HC contrast'
            );
            const sharedBannerBlock = session.panel.webview.html.match(/\.failure-shared-banner\s*\{[^}]*\}/)?.[0] || '';
            assert.ok(
                sharedBannerBlock.includes('background: var(--ei-surface);') && !sharedBannerBlock.includes('--ei-amber'),
                `Similar failures banner must use neutral surface styling rather than red/amber error styling, got: ${sharedBannerBlock}`
            );

            // BehaveEventNormalizer must strip embedded Traceback from error_message even when stack_trace is also present
            const normalizer = new BehaveEventNormalizer('tb-dedup-run', ws);
            const rawTb = 'Traceback (most recent call last):\n  File "features/steps/refactoring_steps.py", line 65, in step_impl\n    raise NotImplementedError("missing")\nNotImplementedError: missing';
            normalizer.normalize(
                { event: 'scenario', data: { line: 10, name: 'Dup traceback check' } },
                () => ({
                    id: 'sc-tb',
                    featureId: featureUri,
                    featureName: 'Pay',
                    featureUri,
                    scenarioId: 'sc-tb',
                    scenarioName: 'Dup traceback check',
                    isOutlineExample: false,
                    tags: [],
                    line: 10
                }),
                1000
            );
            normalizer.normalize({ event: 'step_start', data: { keyword: 'Given ', name: 'missing step', line: 11 } }, () => undefined, 1001);
            const stepEvents = normalizer.normalize(
                {
                    event: 'step',
                    data: {
                        status: 'failed',
                        keyword: 'Given ',
                        name: 'missing step',
                        line: 11,
                        error_message: `Step: missing step\n${rawTb}`,
                        stack_trace: rawTb
                    }
                },
                () => undefined,
                1005
            );
            const finishedStep = stepEvents.find(e => e.type === 'step_finished');
            assert.ok(finishedStep && finishedStep.type === 'step_finished' && finishedStep.error);
            assert.strictEqual(
                finishedStep.error!.message.includes('Traceback (most recent call last):'),
                false,
                `Error callout message must strip embedded Traceback when stack_trace is present, got: ${finishedStep.error!.message}`
            );
            assert.ok(finishedStep.error!.message.includes('NotImplementedError: missing'));
            assert.ok(finishedStep.error!.stackTrace?.includes('Traceback (most recent call last):'));

            const rendered = session.getText();
            assert.ok(
                rendered.includes('failed at step 2 (line 12)'),
                `Expected concrete step index and line in failure subtitle, got: ${rendered.slice(0, 400)}`
            );

            const clusterChips = session
                .querySelectorAll('.cluster-chips [data-action="failure-cluster"]')
                .filter(b => b.getAttribute('data-cluster-id') !== 'all')
                .map(b => b.textContent.trim());
            assert.strictEqual(clusterChips.length, 2, `Expected 2 distinct clusters, got ${clusterChips.length}`);
            assert.notStrictEqual(
                clusterChips[0],
                clusterChips[1],
                `Colliding cluster chips must be visually disambiguated, got: ${JSON.stringify(clusterChips)}`
            );
            assert.ok(
                clusterChips.some(t => t.includes('inspector_steps.py:65')) &&
                clusterChips.some(t => t.includes('inspector_steps.py:73')),
                `Expected file:line suffix on colliding cluster chips, got: ${JSON.stringify(clusterChips)}`
            );

            // Finish run with an errored scenario -> Process Error pill must be clickable and Overview must explain it
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'polish-run-1',
                scenario: {
                    id: 'sc-err-parser',
                    featureId: `${ws}/broken.feature`,
                    featureName: 'Broken Feature',
                    featureUri: `${ws}/broken.feature`,
                    scenarioId: 'sc-err-parser',
                    scenarioName: 'Unparseable scenario',
                    isOutlineExample: false,
                    tags: [],
                    line: 5
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'polish-run-1',
                scenarioId: 'sc-err-parser',
                status: 'errored',
                error: { message: 'ParserError: Failed to parse broken.feature', exceptionType: 'ParserError' },
                endTime: 60_080
            });
            store.applyEvent({ type: 'run_finished', runId: 'polish-run-1', status: 'errored', timestamp: 60_090 });
            await waitMs(40);
            await flushMicrotasks();

            session.click('[data-action="select-tab"][data-tab="overview"]');
            await flushMicrotasks();
            assert.ok(
                session.getText().includes('Process / parser error in 1 scenario'),
                `Overview must explain Process Error when scenarios errored without global processError. Run status=${store.getSelectedRun()?.status}, text=${session.getText().slice(0, 500)}`
            );

            const statusBtn = session.querySelector('#ei-toolbar-slot button.meta-pill.clickable.status-errored');
            assert.ok(statusBtn, 'Process Error toolbar pill must be a clickable button');
            assert.ok(
                (statusBtn!.getAttribute('title') || '').includes('Click to filter process/parser errors in Failures'),
                'Process Error pill tooltip must explain filtering process/parser errors'
            );
            session.click('#ei-toolbar-slot button.meta-pill.clickable.status-errored');
            await flushMicrotasks();
            assert.strictEqual(store.getSelection().tab, 'failures', 'Clicking Process Error pill from Overview must open Failures tab');

            // Must automatically filter Failures to only the 1 errored scenario and highlight Process Errors (1) chip
            const erroredItems = session.querySelectorAll('.failure-list .failure-nav-item');
            assert.strictEqual(erroredItems.length, 1, `Expected Failures filtered to 1 errored scenario, got ${erroredItems.length}`);
            assert.ok(
                session.querySelector('[data-action="toggle-errored-only"].active'),
                'Process Errors (1) filter chip must be active after clicking Process Error pill'
            );

            // Clicking Process Error pill again while already filtered on Failures toggles filter off back to all 5 failures
            const statusBtnOnFailures = session.querySelector('#ei-toolbar-slot button.meta-pill.clickable.status-errored');
            assert.ok(
                (statusBtnOnFailures?.getAttribute('title') || '').includes('Click to show all failures'),
                'When filtered to Process Errors on Failures tab, pill tooltip must offer showing all failures'
            );
            session.click('#ei-toolbar-slot button.meta-pill.clickable.status-errored');
            await flushMicrotasks();
            assert.strictEqual(
                session.querySelectorAll('.failure-list .failure-nav-item').length,
                5,
                'Second click on Process Error pill must toggle filter off back to all 5 failures'
            );

            // Select the errored scenario with "ParserError: Failed to parse broken.feature" -> pill shows ParserError, headline strips duplicate prefix
            session.click('[data-action="open-failure-scenario"][data-scenario-id="sc-err-parser"]');
            await flushMicrotasks();
            const headlineEl = session.querySelector('.failure-error-headline');
            assert.ok(headlineEl, 'Expected failure error headline element');
            assert.strictEqual(
                headlineEl!.textContent.trim(),
                'Failed to parse broken.feature',
                `Expected duplicate "ParserError:" prefix stripped from headline, got: ${headlineEl!.textContent}`
            );

            // Stack trace links prioritize workspace frames (stack-frame-app) before site-packages frames (stack-frame-lib)
            assert.ok(
                session.panel.webview.html.includes('.btn.stack-frame-app') &&
                session.panel.webview.html.includes('.btn.stack-frame-lib'),
                'Stylesheet must differentiate workspace stack frames from library frames'
            );

            // Outline Examples strip in Failures prioritizes failing rows first and shows failed count
            const outlineRunId = 'polish-outline-run';
            const outlineUri = `${ws}/scale.feature`;
            store.applyEvent({
                type: 'run_started',
                runId: outlineRunId,
                name: 'Scale Outline Check',
                framework: 'Behave',
                workspaceId: ws,
                workspaceName: 'polish',
                mode: 'run',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 12,
                timestamp: 70_000
            });
            for (let row = 1; row <= 12; row++) {
                const isFailingRow = row === 11 || row === 12;
                const scId = `${outlineUri}#scenario:5#example:${row}`;
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId: outlineRunId,
                    scenario: {
                        id: scId,
                        featureId: outlineUri,
                        featureName: 'Scale',
                        featureUri: outlineUri,
                        scenarioId: scId,
                        scenarioName: 'Batch',
                        isOutlineExample: true,
                        exampleLabel: `row=${row}`,
                        tags: row <= 2 ? ['@smoke', '@fast'] : (isFailingRow ? ['@payments', '@failing'] : ['@payments']),
                        line: 10 + row
                    }
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: outlineRunId,
                    scenarioId: scId,
                    status: isFailingRow ? 'failed' : 'passed',
                    durationMs: 2,
                    error: isFailingRow ? { message: `Row ${row} failed`, exceptionType: 'AssertionError' } : undefined,
                    endTime: 70_010 + row
                });
            }
            store.applyEvent({ type: 'run_finished', runId: outlineRunId, status: 'failed', timestamp: 70_050 });
            store.selectRun(outlineRunId);
            controller.open({ tab: 'failures' });
            await waitMs(40);
            await flushMicrotasks();

            const siblingText = session.querySelector('.sibling-strip')?.textContent || '';
            assert.ok(
                siblingText.includes('Outline Examples (12 · 2 failed):'),
                `Expected failed count in sibling strip label, got: ${siblingText}`
            );
            const siblingPills = session
                .querySelectorAll('.sibling-strip .sibling-pill')
                .map(el => el.textContent.trim());
            assert.ok(
                siblingPills[0]?.includes('row=11') && siblingPills[1]?.includes('row=12'),
                `Expected failing outline rows prioritized first in Failures tab, got: ${JSON.stringify(siblingPills)}`
            );

            // Switch to Overview: Execution Map list cards must show exampleLabel in subtitle so Outline rows stay distinct
            session.click('[data-action="select-tab"][data-tab="overview"]');
            await flushMicrotasks();
            const mapCardSubs = session
                .querySelectorAll('.map-list-card .map-card-sub')
                .map(el => el.textContent.trim());
            assert.ok(
                mapCardSubs.some(s => s.includes('row=11')) && mapCardSubs.some(s => s.includes('row=12')),
                `Expected Execution Map list cards to surface Outline exampleLabel in subtitle, got: ${JSON.stringify(mapCardSubs)}`
            );

            // Process error banner must combine dangling trailing-colon first line with second-line real cause
            const procErrRunId = 'polish-proc-err-run';
            store.applyEvent({
                type: 'run_started',
                runId: procErrRunId,
                name: 'Process Error Headline Check',
                framework: 'Behave',
                workspaceId: ws,
                workspaceName: 'polish',
                mode: 'run',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 71_000
            });
            store.applyEvent({
                type: 'run_errored',
                runId: procErrRunId,
                error: {
                    message: '05 Linter: Behave exited unexpectedly (code 1):\nParserError: Failed to parse "C:\\ws\\features\\05_linter.feature":\nParser failure at line 12',
                    isHookOrProcessError: true
                },
                timestamp: 71_020
            });
            store.selectRun(procErrRunId);
            controller.open({ tab: 'overview' });
            await waitMs(40);
            await flushMicrotasks();

            const overviewText = session.getText();
            assert.ok(
                overviewText.includes('ParserError: Failed to parse "05_linter.feature"'),
                `Expected Overview Process Error banner to include real second-line ParserError cause, got: ${overviewText.slice(0, 400)}`
            );
            // 0-executed startup crash retains environment recovery buttons
            const startupBannerText = session.querySelector('[data-state-kind="process-error"]')?.textContent || '';
            assert.ok(
                startupBannerText.includes('View Output') &&
                startupBannerText.includes('Diagnose Workspace') &&
                startupBannerText.includes('Execution Settings'),
                `0-executed process error banner must retain recovery actions, got: ${startupBannerText}`
            );

            // Partial run with executed scenarios shows only Inspect Errors (no redundant View Output / Execution Settings)
            store.selectRun('polish-run-1');
            controller.open({ tab: 'overview' });
            await waitMs(40);
            await flushMicrotasks();
            const partialBannerText = session.querySelector('[data-state-kind="process-error"]')?.textContent || '';
            assert.ok(
                partialBannerText.includes('Inspect Errors') &&
                !partialBannerText.includes('View Output') &&
                !partialBannerText.includes('Execution Settings'),
                `Partial-run process error banner should show only Inspect Errors, got: ${partialBannerText}`
            );

            // Execution Map status chip counts reflect active search/tag filter rather than global totals
            store.selectRun(outlineRunId);
            controller.open({ tab: 'overview' });
            await waitMs(40);
            await flushMicrotasks();
            session.input('[data-action="map-search"]', 'row=11');
            await flushMicrotasks();
            const mapFilterChips = session
                .querySelectorAll('[data-action="map-filter"]')
                .map(el => el.textContent.replace(/\s+/g, ' ').trim());
            assert.ok(
                mapFilterChips.some(t => /^All\s*1$/.test(t)) &&
                mapFilterChips.some(t => /^Failed\s*1$/.test(t)) &&
                !mapFilterChips.some(t => /^Passed\s*\d+/.test(t)),
                `Expected Execution Map status chip counts scoped to active search/tag filter, got: ${JSON.stringify(mapFilterChips)}`
            );

            // Execution Map tags bar also scopes to active search/status filter, pins searched tag first, and toggles off on click
            session.input('[data-action="map-search"]', '@smoke');
            await flushMicrotasks();
            const smokeTagBtns = session.querySelectorAll('[data-action="toggle-map-tag"]');
            const smokeTagLabels = smokeTagBtns.map(el => el.textContent.replace(/\s+/g, ' ').trim());
            assert.ok(
                smokeTagLabels.length === 2 &&
                /@smoke\s*2/.test(smokeTagLabels[0] || '') &&
                smokeTagBtns[0]?.getAttribute('aria-pressed') === 'true' &&
                /@fast\s*2/.test(smokeTagLabels[1] || ''),
                `Expected Tags bar scoped strictly to @smoke search with @smoke pinned & active first, got: ${JSON.stringify(smokeTagLabels)}`
            );
            // Clicking highlighted exact-searched @smoke pill clears the search filter
            session.click('[data-action="toggle-map-tag"][data-tag="@smoke"]');
            await flushMicrotasks();
            const restoredTagLabels = session
                .querySelectorAll('[data-action="toggle-map-tag"]')
                .map(el => el.textContent.replace(/\s+/g, ' ').trim());
            assert.ok(
                restoredTagLabels.some(t => t.includes('@payments')) &&
                restoredTagLabels.some(t => t.includes('@smoke')),
                `Expected clicking active searched tag pill to clear search and restore all tags, got: ${JSON.stringify(restoredTagLabels)}`
            );
            // Status filter ('failed') scopes Tags bar strictly to tags with failed scenarios using matching count (not 0/N)
            session.click('[data-action="map-filter"][data-filter="failed"]');
            await flushMicrotasks();
            const failedTagLabels = session
                .querySelectorAll('[data-action="toggle-map-tag"]')
                .map(el => el.textContent.replace(/\s+/g, ' ').trim());
            assert.ok(
                failedTagLabels.some(t => /@payments\s*2$/.test(t)) &&
                failedTagLabels.some(t => /@failing\s*2$/.test(t)) &&
                !failedTagLabels.some(t => t.includes('@smoke')),
                `Expected Failed status filter to scope Tags bar to failing tags with filtered counts, got: ${JSON.stringify(failedTagLabels)}`
            );

            // Timeline UX: aligned ruler ticks, unclipped Slowest badge, concise step summary, clickable scenario tags, and smart bottleneck step selection
            const tlRunId = 'polish-timeline-run';
            const tlUri = `${ws}/timeline_polish.feature`;
            const tlScId = `${tlUri}::10`;
            store.applyEvent({
                type: 'run_started',
                runId: tlRunId,
                name: 'Timeline Polish',
                framework: 'Behave',
                workspaceId: ws,
                workspaceName: 'polish',
                mode: 'run',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 72_000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: tlRunId,
                scenario: {
                    id: tlScId,
                    featureId: tlUri,
                    featureName: 'Payments',
                    featureUri: tlUri,
                    scenarioId: tlScId,
                    scenarioName: 'Slow bottleneck checkout',
                    isOutlineExample: false,
                    tags: ['@slow_bottleneck', '@payments'],
                    line: 10
                }
            });
            store.applyEvent({
                type: 'step_finished',
                runId: tlRunId,
                scenarioId: tlScId,
                stepId: `${tlScId}::step1`,
                index: 0,
                keyword: 'Given',
                text: 'the service is ready',
                status: 'passed',
                durationMs: 0,
                endTime: 72_010,
                timingSource: 'framework'
            });
            store.applyEvent({
                type: 'step_finished',
                runId: tlRunId,
                scenarioId: tlScId,
                stepId: `${tlScId}::step2`,
                index: 1,
                keyword: 'When',
                text: 'the shared settlement step runs for a long enterprise account',
                status: 'passed',
                durationMs: 1200,
                endTime: 73_210,
                timingSource: 'framework'
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: tlRunId,
                scenarioId: tlScId,
                status: 'passed',
                durationMs: 1200,
                endTime: 73_210
            });
            store.applyEvent({ type: 'run_finished', runId: tlRunId, status: 'passed', timestamp: 73_220 });
            store.selectRun(tlRunId);
            controller.open({ tab: 'timeline' });
            await waitMs(40);
            await flushMicrotasks();

            assert.ok(
                Boolean(session.querySelector('.timeline-axis .timeline-axis-ticks')),
                'Expected Timeline ruler ticks to sit inside aligned .timeline-axis-ticks track column'
            );
            assert.ok(
                Boolean(session.querySelector('.waterfall-step-label .waterfall-step-text')) &&
                Boolean(session.querySelector('.waterfall-step-label .slow-tag')),
                'Expected Slowest badge to be rendered as a non-clipped sibling of .waterfall-step-text'
            );
            const tlText = session.getText();
            assert.ok(
                tlText.includes('2 steps passed') && !tlText.includes('0 failed, 0 skipped'),
                `Expected concise step summary without zero counts, got: ${tlText.slice(0, 400)}`
            );
            assert.ok(
                tlText.includes('Step 2 of 2'),
                `Expected dominant bottleneck step (Step 2 of 2) auto-selected in Step Inspector, got: ${tlText.slice(0, 600)}`
            );
            session.click('[data-action="filter-timeline-tag"][data-tag="@slow_bottleneck"]');
            await flushMicrotasks();
            assert.strictEqual(
                session.querySelector('[data-action="filter-timeline-tag"][data-tag="@slow_bottleneck"]')?.getAttribute('aria-pressed'),
                'true',
                'Expected clicking Timeline scenario tag pill to filter Timeline by that tag'
            );
            assert.strictEqual(
                session.querySelector('[data-action="timeline-sort"] option[value="failures"]'),
                null,
                'Expected Sort: Failures hidden when all visible Timeline scenarios passed'
            );
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });
});
