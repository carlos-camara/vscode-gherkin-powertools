import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ResourceIdentity } from './utils/resourceIdentity';
import { isWorkspaceTrusted, WorkspaceTrustRequiredError } from './utils/workspaceTrust';

export interface Suppression {
    ruleId: string;
    uri?: string;
    scopeType?: string;
    scopeValue?: string;
    reason?: string;
    timestamp?: string;
    by?: string;
}

export class SuppressionEngine {
    private suppressions: Suppression[] = [];
    private suppressionsFile: string | undefined;
    private workspaceRoot: string | undefined;

    constructor(workspaceRoot?: string, options?: { deferLoad?: boolean }) {
        this.workspaceRoot = workspaceRoot;
        if (workspaceRoot) {
            this.suppressionsFile = path.join(workspaceRoot, '.gherkin-pt-suppressions.json');
            if (!options?.deferLoad) {
                this.load();
            }
        }
    }

    private parseSuppressionsContent(content: string): Suppression[] {
        try {
            const parsed = JSON.parse(content);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }

    private load() {
        if (this.suppressionsFile && fs.existsSync(this.suppressionsFile)) {
            try {
                const content = fs.readFileSync(this.suppressionsFile, 'utf8');
                this.suppressions = this.parseSuppressionsContent(content);
            } catch {
                this.suppressions = [];
            }
        } else {
            this.suppressions = [];
        }
    }

    /**
     * Asynchronously loads suppressions from disk without blocking the Extension Host event loop.
     */
    public async loadAsync(): Promise<void> {
        if (!this.suppressionsFile) {
            this.suppressions = [];
            return;
        }
        try {
            const content = await fs.promises.readFile(this.suppressionsFile, 'utf8');
            this.suppressions = this.parseSuppressionsContent(content);
        } catch {
            this.suppressions = [];
        }
    }

    private save() {
        if (this.suppressionsFile) {
            fs.writeFileSync(this.suppressionsFile, JSON.stringify(this.suppressions, null, 2), 'utf8');
        }
    }

    public async saveAsync(): Promise<void> {
        if (this.suppressionsFile) {
            await fs.promises.writeFile(this.suppressionsFile, JSON.stringify(this.suppressions, null, 2), 'utf8');
        }
    }

    public reload() {
        this.load();
    }

    public async reloadAsync(): Promise<void> {
        await this.loadAsync();
    }

    private toRelative(uriString: string): string {
        if (!this.workspaceRoot) return uriString;

        const rootUri = vscode.Uri.file(this.workspaceRoot);
        const rel = ResourceIdentity.getRelativePath(uriString, rootUri);
        if (rel !== undefined) {
            return rel;
        }
        if (uriString.startsWith('file://')) {
            try {
                return vscode.Uri.parse(uriString).fsPath;
            } catch {
                // ignore
            }
        }
        return uriString;
    }

    public isSuppressed(ruleId: string, uri: vscode.Uri | string, scopeType?: string, scopeValue?: string): boolean {
        const uriString = typeof uri === 'string' ? uri : uri.toString();
        const relativeUri = this.toRelative(uriString);
        const caseSensitive = ResourceIdentity.isCaseSensitive(uri);

        return this.suppressions.some(supp => {
            if (supp.ruleId !== ruleId) {
                return false;
            }

            // Check URI respecting filesystem/remote case sensitivity (no blanket lowercase)
            if (supp.uri && supp.uri !== '*') {
                let matchesUri = false;
                if (ResourceIdentity.areEqual(supp.uri, uriString)) {
                    matchesUri = true;
                } else if (!caseSensitive) {
                    const normSupp = supp.uri.replace(/\\/g, '/').toLowerCase();
                    matchesUri = normSupp === relativeUri.toLowerCase() || normSupp === uriString.toLowerCase();
                } else {
                    const normSupp = supp.uri.replace(/\\/g, '/');
                    matchesUri = normSupp === relativeUri || supp.uri === uriString;
                }
                if (!matchesUri) return false;
            }

            // Check scope
            if (supp.scopeType) {
                if (supp.scopeType !== scopeType) {
                    return false;
                }
                if (supp.scopeValue && supp.scopeValue !== scopeValue) {
                    return false;
                }
            }

            return true;
        });
    }

    public addSuppression(suppression: Suppression) {
        if (!isWorkspaceTrusted()) {
            throw new WorkspaceTrustRequiredError('suppression');
        }
        if (suppression.uri) {
            suppression.uri = this.toRelative(suppression.uri);
        }
        this.suppressions.push(suppression);
        this.save();
    }

    public getSuppressedCount(): number {
        return this.suppressions.length;
    }
}
