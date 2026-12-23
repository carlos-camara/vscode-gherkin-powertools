import * as path from 'path';
import * as fs from 'fs';
import * as url from 'url';
import glob from 'fast-glob';
import { DEFAULT_CONFIG } from '../defaults';

// --- Types ---
export class Uri {
    private readonly _fsPath: string;

    constructor(
        public scheme: string,
        public authority: string,
        public path: string,
        public query: string,
        public fragment: string,
        fsPath?: string
    ) {
        this._fsPath = fsPath ?? path;
    }

    static file(filePath: string): Uri {
        const resolved = path.resolve(filePath);
        const posixPath = resolved.replace(/\\/g, '/');
        const uriPath = posixPath.startsWith('/') ? posixPath : `/${posixPath}`;
        return new Uri('file', '', uriPath, '', '', resolved);
    }

    static parse(uriString: string): Uri {
        if (uriString.startsWith('file://')) {
            try {
                return Uri.file(url.fileURLToPath(uriString));
            } catch {
                return Uri.file(uriString.substring(7));
            }
        }
        return Uri.file(uriString);
    }

    static joinPath(base: Uri, ...pathSegments: string[]): Uri {
        if (base.scheme === 'file') {
            return Uri.file(path.join(base.fsPath, ...pathSegments));
        }
        const joined = [base.path.replace(/\/+$/, ''), ...pathSegments.map(s => s.replace(/^\/+/, ''))].join('/');
        return base.with({ path: joined });
    }

    get fsPath(): string {
        return this._fsPath;
    }

    toString(): string {
        if (this.scheme === 'file') {
            try {
                return url.pathToFileURL(this._fsPath).href;
            } catch {
                return `file://${this.path}`;
            }
        }
        return `${this.scheme}://${this.authority}${this.path}`;
    }

    with(change: { scheme?: string, authority?: string, path?: string, query?: string, fragment?: string }): Uri {
        const nextScheme = change.scheme ?? this.scheme;
        const nextPath = change.path ?? this.path;
        return new Uri(
            nextScheme,
            change.authority ?? this.authority,
            nextPath,
            change.query ?? this.query,
            change.fragment ?? this.fragment,
            nextScheme === 'file' && change.path === undefined ? this._fsPath : nextPath
        );
    }
}

export class Position {
    constructor(public line: number, public character: number) {}
}

export class Range {
    start: Position;
    end: Position;
    constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number);
    constructor(start: Position, end: Position);
    constructor(arg1: any, arg2: any, arg3?: any, arg4?: any) {
        if (typeof arg1 === 'number') {
            this.start = new Position(arg1, arg2);
            this.end = new Position(arg3, arg4);
        } else {
            this.start = arg1;
            this.end = arg2;
        }
    }
}
export class Location {
    constructor(public uri: Uri, public rangeOrPosition: Range | Position) {}
}

export class RelativePattern {
    constructor(public base: string | { uri: Uri }, public pattern: string) {}
}

export enum DiagnosticSeverity {
    Error = 0,
    Warning = 1,
    Information = 2,
    Hint = 3
}

export enum CodeActionKind {
    Empty = '',
    QuickFix = 'quickfix',
    Refactor = 'refactor',
    RefactorExtract = 'refactor.extract',
    RefactorInline = 'refactor.inline',
    RefactorRewrite = 'refactor.rewrite',
    Source = 'source',
    SourceOrganizeImports = 'source.organizeImports',
    SourceFixAll = 'source.fixAll'
}

export class Diagnostic {
    constructor(public range: Range, public message: string, public severity?: DiagnosticSeverity) {}
    source?: string;
    code?: string | number;
}


export class TextEdit {
    constructor(public range: Range, public newText: string) {}
    static replace(range: Range, newText: string): TextEdit {
        return new TextEdit(range, newText);
    }
}

export enum EndOfLine {
    LF = 1,
    CRLF = 2
}

export class CancellationTokenSource {
    token = { isCancellationRequested: false, onDidChange: new EventEmitter().event };
    cancel(): void { this.token.isCancellationRequested = true; }
    dispose(): void {}
}

export class Disposable {
    static from(...disposables: { dispose(): any }[]): Disposable {
        return new Disposable(() => {
            for (const d of disposables) d.dispose();
        });
    }
    constructor(private callOnDispose: () => any) {}
    dispose(): any {
        this.callOnDispose();
    }
}

export class EventEmitter<T> {
    private listeners: ((e: T) => any)[] = [];
    event = (listener: (e: T) => any, _thisArgs?: any, disposables?: Disposable[]): Disposable => {
        this.listeners.push(listener);
        const disposable = new Disposable(() => {
            this.listeners = this.listeners.filter(l => l !== listener);
        });
        if (disposables) disposables.push(disposable);
        return disposable;
    };
    fire(data: T): void {
        for (const listener of this.listeners) {
            listener(data);
        }
    }
    dispose(): void {
        this.listeners = [];
    }
}

export class ThemeColor {
    constructor(public id: string) {}
}

export class ThemeIcon {
    constructor(public id: string, public color?: ThemeColor) {}
}

// --- Workspace ---
class WorkspaceConfiguration {
    get<T>(section: string, defaultValue?: T): T {
        // Return sensible defaults for CLI from the shared source of truth
        if (section === 'behave.stepGlobs') return DEFAULT_CONFIG.behave.stepGlobs as any;
        if (section === 'behave.ignoreGlobs') return DEFAULT_CONFIG.behave.ignoreGlobs as any;
        if (section === 'format.indentation.steps') return DEFAULT_CONFIG.indentation.steps as any;
        if (section === 'format.emptyLines.betweenScenarios') return DEFAULT_CONFIG.emptyLines.betweenScenarios as any;
        return defaultValue as any;
    }
    inspect(section: string): any {
        return {
            globalValue: undefined,
            workspaceValue: undefined,
            workspaceFolderValue: undefined,
            defaultValue: this.get(section)
        };
    }
    update(): Promise<void> {
        return Promise.resolve();
    }
}

class FileSystem {
    async readFile(uri: Uri): Promise<Uint8Array> {
        return fs.promises.readFile(uri.fsPath);
    }
    async stat(uri: Uri): Promise<any> {
        const stats = await fs.promises.stat(uri.fsPath);
        return { type: stats.isFile() ? 1 : 2, size: stats.size, ctime: stats.ctimeMs, mtime: stats.mtimeMs };
    }
    async writeFile(uri: Uri, content: Uint8Array): Promise<void> {
        return fs.promises.writeFile(uri.fsPath, content);
    }
}

class TextDocument {
    public uri: Uri;
    public version: number = 1;
    public eol: EndOfLine = EndOfLine.LF;
    private lines: string[];

    constructor(uri: Uri, content: string) {
        this.uri = uri;
        this.eol = content.includes('\r\n') ? EndOfLine.CRLF : EndOfLine.LF;
        this.lines = content.split(/\r?\n/);
    }

    getText(): string {
        const eolStr = this.eol === EndOfLine.CRLF ? '\r\n' : '\n';
        return this.lines.join(eolStr);
    }
    
    lineAt(line: number): { text: string } {
        return { text: this.lines[line] || '' };
    }

    get lineCount(): number {
        return this.lines.length;
    }
}

export const workspace = {
    isTrusted: true,
    onDidGrantWorkspaceTrust: new EventEmitter<void>().event,
    workspaceFolders: [{ uri: Uri.file(process.cwd()), name: path.basename(process.cwd()), index: 0 }],
    getWorkspaceFolder: (_uri: Uri) => ({ uri: Uri.file(process.cwd()), name: path.basename(process.cwd()), index: 0 }),
    asRelativePath: (pathOrUri: string | Uri, _includeWorkspaceFolder?: boolean) => {
        const p = typeof pathOrUri === 'string' ? pathOrUri : pathOrUri.fsPath;
        return path.relative(process.cwd(), p);
    },
    fs: new FileSystem(),
    textDocuments: [],
    getConfiguration: (_section?: string) => new WorkspaceConfiguration(),
    onDidChangeConfiguration: (_listener: any, _thisArgs?: any, _disposables?: any[]) => ({ dispose: () => {} }),
    async findFiles(include: string | RelativePattern, exclude?: string | RelativePattern | null, maxResults?: number): Promise<Uri[]> {
        let cwd = process.cwd();
        let incl = typeof include === 'string' ? include : include.pattern;
        
        if (typeof include !== 'string' && include.base) {
            cwd = typeof include.base === 'string' ? include.base : include.base.uri.fsPath;
        }

        if (typeof incl === 'string' && incl.startsWith('**')) {
             // fast glob handles ** fine
        }
        
        const ignore = exclude ? (typeof exclude === 'string' ? [exclude] : [exclude.pattern]) : ['**/node_modules/**', '**/.git/**'];
        
        const files = await glob(incl, {
            cwd,
            ignore,
            absolute: true,
            suppressErrors: true,
            followSymbolicLinks: false
        });
        const resolvedCwd = path.resolve(cwd);
        const normCwd = process.platform === 'win32' ? resolvedCwd.toLowerCase() : resolvedCwd;
        const safeFiles = files.filter(f => {
            const resolved = path.resolve(f);
            const normResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
            const rel = path.relative(normCwd, normResolved);
            return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
        });
        return safeFiles.slice(0, maxResults || safeFiles.length).map(f => Uri.file(f));
    },
    openTextDocument: async (uri: Uri | string): Promise<TextDocument> => {
        const parsed = typeof uri === 'string' ? Uri.parse(uri) : uri;
        const content = await fs.promises.readFile(parsed.fsPath, 'utf8');
        return new TextDocument(parsed, content);
    },
    onDidSaveTextDocument: new EventEmitter<TextDocument>().event,
    onDidChangeTextDocument: new EventEmitter<any>().event,
    onDidRenameFiles: new EventEmitter<any>().event,
    onDidDeleteFiles: new EventEmitter<any>().event,
    createFileSystemWatcher: () => {
        return {
            onDidCreate: new EventEmitter<Uri>().event,
            onDidChange: new EventEmitter<Uri>().event,
            onDidDelete: new EventEmitter<Uri>().event,
            dispose: () => {}
        };
    }
};

// --- Window ---
export const window = {
    showInformationMessage: async (message: string) => { console.error(message); return undefined; },
    showWarningMessage: async (message: string) => { console.warn(message); return undefined; },
    showErrorMessage: async (message: string) => { console.error(message); return undefined; },
    withProgress: async (options: any, task: (progress: any, token: any) => Promise<any>) => {
        console.error(`[Progress] ${options.title || 'Loading...'}`);
        return task({ report: () => {} }, { isCancellationRequested: false, onDidChange: new EventEmitter().event });
    },
    createOutputChannel: (name: string) => ({
        appendLine: (msg: string) => console.error(`[${name}] ${msg}`),
        append: (msg: string) => process.stderr.write(msg),
        clear: () => {},
        show: () => {},
        dispose: () => {}
    }),
    createWebviewPanel: () => ({
        webview: { html: '', onDidReceiveMessage: new EventEmitter().event },
        onDidDispose: new EventEmitter().event,
        dispose: () => {}
    }),
    showTextDocument: async () => ({})
};

// --- Languages ---
export const languages = {
    createDiagnosticCollection: (_name: string) => ({
        set: () => {},
        clear: () => {},
        delete: () => {},
        dispose: () => {}
    })
};

// --- Extension Context ---
export const extensions = {
    getExtension: () => undefined
};

// --- Commands ---
export const commands = {
    registerCommand: () => new Disposable(() => {}),
    executeCommand: async () => undefined
};
