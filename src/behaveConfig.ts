import * as fs from 'fs';
import * as path from 'path';

export interface BehaveProjectConfig {
    sourceFile: string;
    paths: string[];
    lang?: string;
    defaultTags?: string;
    userdata: Record<string, string>;
}

const INI_CANDIDATES = ['behave.ini', '.behaverc', 'setup.cfg'];

/**
 * Parses `[behave]` and `[behave.userdata]` sections from INI-style Behave configs
 * (`behave.ini`, `.behaverc`, `setup.cfg`).
 */
export function parseBehaveIniContent(content: string, sourceFile: string): BehaveProjectConfig | null {
    const lines = content.split(/\r?\n/);
    let section = '';
    let foundBehaveSection = false;
    const paths: string[] = [];
    let lang: string | undefined;
    let defaultTags: string | undefined;
    const userdata: Record<string, string> = {};

    let currentKey: string | undefined;

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
            continue;
        }

        const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
        if (sectionMatch) {
            section = sectionMatch[1].trim().toLowerCase();
            currentKey = undefined;
            if (section === 'behave' || section === 'behave.userdata') {
                foundBehaveSection = true;
            }
            continue;
        }

        if (section !== 'behave' && section !== 'behave.userdata') {
            continue;
        }

        // Indented continuation line (common for multi-line `paths =` in behave.ini)
        if (/^[ \t]+/.test(rawLine) && currentKey === 'paths' && section === 'behave') {
            paths.push(...trimmed.split(/[\s,]+/).filter(Boolean));
            continue;
        }

        const kvMatch = trimmed.match(/^([^=:]+?)\s*[=:]\s*(.*)$/);
        if (!kvMatch) {
            continue;
        }

        const key = kvMatch[1].trim().toLowerCase();
        const value = kvMatch[2].trim();
        currentKey = key;

        if (section === 'behave.userdata') {
            if (kvMatch[1].trim()) {
                userdata[kvMatch[1].trim()] = value;
            }
            continue;
        }

        if (key === 'paths') {
            paths.push(...value.split(/[\s,]+/).filter(Boolean));
        } else if (key === 'lang') {
            lang = value;
        } else if (key === 'default_tags' || key === 'tags') {
            defaultTags = value;
        }
    }

    if (!foundBehaveSection) {
        return null;
    }

    return { sourceFile, paths, lang, defaultTags, userdata };
}

/**
 * Parses `[tool.behave]` and `[tool.behave.userdata]` sections from `pyproject.toml`.
 */
export function parsePyprojectBehaveContent(content: string, sourceFile: string): BehaveProjectConfig | null {
    const lines = content.split(/\r?\n/);
    let section = '';
    let foundBehaveSection = false;
    const paths: string[] = [];
    let lang: string | undefined;
    let defaultTags: string | undefined;
    const userdata: Record<string, string> = {};

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }

        const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
        if (sectionMatch) {
            section = sectionMatch[1].trim().toLowerCase();
            if (section === 'tool.behave' || section === 'tool.behave.userdata') {
                foundBehaveSection = true;
            }
            continue;
        }

        if (section !== 'tool.behave' && section !== 'tool.behave.userdata') {
            continue;
        }

        const kvMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*=\s*(.+)$/);
        if (!kvMatch) {
            continue;
        }

        const rawKey = kvMatch[1].trim();
        const key = rawKey.toLowerCase();
        const rawVal = kvMatch[2].trim();

        if (section === 'tool.behave.userdata') {
            userdata[rawKey] = stripTomlQuotes(rawVal);
            continue;
        }

        if (key === 'paths') {
            if (rawVal.startsWith('[')) {
                const items = rawVal.match(/['"]([^'"]+)['"]/g) || [];
                paths.push(...items.map(s => s.slice(1, -1)));
            } else {
                paths.push(...stripTomlQuotes(rawVal).split(/[\s,]+/).filter(Boolean));
            }
        } else if (key === 'lang') {
            lang = stripTomlQuotes(rawVal);
        } else if (key === 'default_tags' || key === 'tags') {
            defaultTags = stripTomlQuotes(rawVal);
        }
    }

    if (!foundBehaveSection) {
        return null;
    }

    return { sourceFile, paths, lang, defaultTags, userdata };
}

function stripTomlQuotes(val: string): string {
    const cleaned = val.replace(/\s+#.*$/, '').trim();
    if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
        return cleaned.slice(1, -1);
    }
    return cleaned;
}

/**
 * Discovers and parses native Behave configuration files in a workspace root
 * following Behave's precedence (`behave.ini` > `.behaverc` > `setup.cfg` > `pyproject.toml`).
 */
export function loadBehaveProjectConfig(workspaceRoot: string): BehaveProjectConfig | null {
    for (const candidate of INI_CANDIDATES) {
        const fullPath = path.join(workspaceRoot, candidate);
        if (fs.existsSync(fullPath)) {
            try {
                const parsed = parseBehaveIniContent(fs.readFileSync(fullPath, 'utf8'), fullPath);
                if (parsed) {
                    return parsed;
                }
            } catch {
                // Ignore unreadable files
            }
        }
    }

    const pyprojectPath = path.join(workspaceRoot, 'pyproject.toml');
    if (fs.existsSync(pyprojectPath)) {
        try {
            return parsePyprojectBehaveContent(fs.readFileSync(pyprojectPath, 'utf8'), pyprojectPath);
        } catch {
            return null;
        }
    }

    return null;
}
