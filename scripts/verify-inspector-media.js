#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency validator for Execution Inspector documentation screenshots and
 * demonstration GIFs.
 *
 * Verifies:
 *   1. All expected screenshots and animated demo GIF exist and are non-empty.
 *   2. Valid binary PNG (magic, IHDR, IDAT/IEND) and GIF89a (magic, LSD, multi-frame) structure.
 *   3. Pixel-level theme verification via pure Node zlib PNG decoding (dark vs light luminance).
 *   4. Narrow split-editor screenshot width matches the compact responsive viewport tier (<= 640px).
 *   5. Strict size budgets and VSIX exclusion (.vscodeignore) so packaged extensions stay lean.
 *   6. Zero private filesystem paths, machine usernames, or secrets in assets or text metadata.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const REPO_ROOT = path.resolve(__dirname, '..');

const EXPECTED_INSPECTOR_MEDIA = [
    {
        relativePath: 'assets/execution-inspector-overview-dark.png',
        kind: 'png',
        role: 'overview-dark',
        minWidth: 960,
        maxWidth: 1600,
        minHeight: 500,
        maxHeight: 1200,
        maxBytes: 512 * 1024
    },
    {
        relativePath: 'assets/execution-inspector-overview-light.png',
        kind: 'png',
        role: 'overview-light',
        minWidth: 960,
        maxWidth: 1600,
        minHeight: 500,
        maxHeight: 1200,
        maxBytes: 512 * 1024
    },
    {
        relativePath: 'assets/execution-inspector-timeline-examples.png',
        kind: 'png',
        role: 'timeline-examples',
        minWidth: 960,
        maxWidth: 1600,
        minHeight: 500,
        maxHeight: 1400,
        maxBytes: 512 * 1024
    },
    {
        relativePath: 'assets/execution-inspector-failures.png',
        kind: 'png',
        role: 'failures',
        minWidth: 960,
        maxWidth: 1600,
        minHeight: 500,
        maxHeight: 1200,
        maxBytes: 512 * 1024
    },
    {
        relativePath: 'assets/execution-inspector-narrow.png',
        kind: 'png',
        role: 'narrow',
        minWidth: 360,
        maxWidth: 640,
        minHeight: 500,
        maxHeight: 1200,
        maxBytes: 400 * 1024
    },
    {
        relativePath: 'assets/execution-inspector-demo.gif',
        kind: 'gif',
        role: 'demo-gif',
        minWidth: 800,
        maxWidth: 1400,
        minHeight: 450,
        maxHeight: 1000,
        minFrames: 4,
        maxBytes: 1200 * 1024
    },
    {
        relativePath: 'assets/execution-inspector-pytest-bdd-light.png',
        kind: 'png',
        role: 'pytest-bdd-light',
        minWidth: 960,
        maxWidth: 1600,
        minHeight: 500,
        maxHeight: 1200,
        maxBytes: 512 * 1024
    },
    {
        relativePath: 'assets/execution-inspector-pytest-bdd-dark.png',
        kind: 'png',
        role: 'pytest-bdd-dark',
        minWidth: 960,
        maxWidth: 1600,
        minHeight: 500,
        maxHeight: 1200,
        maxBytes: 512 * 1024
    },
    {
        relativePath: 'assets/dashboard.gif',
        kind: 'gif',
        role: 'dashboard-gif',
        minWidth: 800,
        maxWidth: 1400,
        minHeight: 450,
        maxHeight: 1000,
        minFrames: 4,
        maxBytes: 1200 * 1024
    }
];

const PRIVATE_OR_SECRET_PATTERNS = [
    { name: 'Windows user path', regex: /[A-Za-z]:\\Users\\[^\s"'<>]+/i },
    { name: 'Windows file URI path', regex: /file:\/\/\/[A-Za-z]:\/Users\/[^\s"'<>]+/i },
    { name: 'macOS user path', regex: /\/Users\/[A-Za-z0-9._-]+\// },
    { name: 'Linux home path', regex: /\/home\/[A-Za-z0-9._-]+\// },
    { name: 'Private key block', regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
    { name: 'GitHub PAT', regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
    { name: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
    { name: 'Bearer token', regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
    { name: 'Live API key', regex: /\bsk-live-[A-Za-z0-9_-]{16,}\b/ },
    { name: 'Credentialed URL', regex: /\b(?:https?|postgres|postgresql|mysql|mongodb|redis):\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/i }
];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) {
        return a;
    }
    return pb <= pc ? b : c;
}

/**
 * Parses PNG binary metadata and computes sample luminance (0-255) from decoded IDAT scanlines.
 */
function parsePngMetadata(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 33) {
        throw new Error('Invalid PNG: buffer too short');
    }
    if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error('Invalid PNG: missing 8-byte PNG signature');
    }

    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    let sawIhdr = false;
    let sawIend = false;
    const idatChunks = [];
    let palette = null;
    const textChunks = [];

    while (offset + 12 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString('ascii', offset + 4, offset + 8);
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buffer.length) {
            throw new Error(`Invalid PNG: truncated chunk '${type}'`);
        }
        const chunkData = buffer.subarray(dataStart, dataEnd);

        if (type === 'IHDR') {
            if (length < 13) {
                throw new Error('Invalid PNG: IHDR too short');
            }
            width = chunkData.readUInt32BE(0);
            height = chunkData.readUInt32BE(4);
            bitDepth = chunkData[8];
            colorType = chunkData[9];
            interlace = chunkData[12];
            sawIhdr = true;
        } else if (type === 'PLTE') {
            palette = chunkData;
        } else if (type === 'IDAT') {
            idatChunks.push(chunkData);
        } else if (type === 'tEXt' || type === 'iTXt') {
            textChunks.push(chunkData.toString('utf8'));
        } else if (type === 'zTXt') {
            const nul = chunkData.indexOf(0);
            if (nul > 0 && nul + 2 < chunkData.length) {
                try {
                    const text = zlib.inflateSync(chunkData.subarray(nul + 2)).toString('utf8');
                    textChunks.push(`${chunkData.toString('utf8', 0, nul)}=${text}`);
                } catch {
                    textChunks.push(chunkData.toString('utf8', 0, nul));
                }
            }
        } else if (type === 'IEND') {
            sawIend = true;
            break;
        }
        offset = dataEnd + 4;
    }

    if (!sawIhdr || !sawIend || width <= 0 || height <= 0 || idatChunks.length === 0) {
        throw new Error('Invalid PNG: missing required IHDR, IDAT, or IEND chunks');
    }

    let meanLuminance = null;
    if (interlace === 0 && bitDepth === 8 && (colorType === 2 || colorType === 6 || colorType === 3)) {
        try {
            const raw = zlib.inflateSync(Buffer.concat(idatChunks));
            const bpp = colorType === 6 ? 4 : (colorType === 2 ? 3 : 1);
            const stride = width * bpp;
            const prevRow = Buffer.alloc(stride);
            const currRow = Buffer.alloc(stride);
            const sampleRows = Math.min(height, 120);
            let lumSum = 0;
            let lumCount = 0;

            for (let y = 0; y < sampleRows; y++) {
                const rowStart = y * (stride + 1);
                if (rowStart + stride + 1 > raw.length) {
                    break;
                }
                const filterType = raw[rowStart];
                for (let x = 0; x < stride; x++) {
                    const filt = raw[rowStart + 1 + x];
                    const a = x >= bpp ? currRow[x - bpp] : 0;
                    const b = prevRow[x];
                    const c = x >= bpp ? prevRow[x - bpp] : 0;
                    let recon = filt;
                    if (filterType === 1) {
                        recon = (filt + a) & 0xff;
                    } else if (filterType === 2) {
                        recon = (filt + b) & 0xff;
                    } else if (filterType === 3) {
                        recon = (filt + ((a + b) >> 1)) & 0xff;
                    } else if (filterType === 4) {
                        recon = (filt + paethPredictor(a, b, c)) & 0xff;
                    }
                    currRow[x] = recon;
                }
                currRow.copy(prevRow);

                // Sample every 4th pixel across top rows for deterministic luminance measurement
                for (let px = 0; px < width; px += 4) {
                    let r = 0;
                    let g = 0;
                    let bVal = 0;
                    if (colorType === 3 && palette) {
                        const idx = currRow[px] * 3;
                        r = palette[idx] || 0;
                        g = palette[idx + 1] || 0;
                        bVal = palette[idx + 2] || 0;
                    } else {
                        const base = px * bpp;
                        r = currRow[base];
                        g = currRow[base + 1];
                        bVal = currRow[base + 2];
                    }
                    lumSum += 0.2126 * r + 0.7152 * g + 0.0722 * bVal;
                    lumCount++;
                }
            }
            if (lumCount > 0) {
                meanLuminance = Math.round((lumSum / lumCount) * 100) / 100;
            }
        } catch {
            // Leave luminance null if non-standard IDAT layout
        }
    }

    return {
        width,
        height,
        bitDepth,
        colorType,
        textChunks,
        meanLuminance
    };
}

/**
 * Parses GIF87a/GIF89a metadata, frame count, and comment extensions.
 */
function parseGifMetadata(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length < 14) {
        throw new Error('Invalid GIF: buffer too short');
    }
    const header = buffer.toString('ascii', 0, 6);
    if (header !== 'GIF89a' && header !== 'GIF87a') {
        throw new Error(`Invalid GIF: unsupported header '${header}'`);
    }

    const width = buffer.readUInt16LE(6);
    const height = buffer.readUInt16LE(8);
    const packed = buffer[10];
    const hasGlobalColorTable = (packed & 0x80) !== 0;
    const globalColorTableSize = hasGlobalColorTable ? 3 * (1 << ((packed & 0x07) + 1)) : 0;

    let offset = 13 + globalColorTableSize;
    let frameCount = 0;
    const frameDelaysCs = [];
    let pendingDelayCs = 0;
    const comments = [];
    let sawTrailer = false;

    while (offset < buffer.length) {
        const introducer = buffer[offset++];
        if (introducer === 0x3b) {
            sawTrailer = true;
            break;
        }
        if (introducer === 0x21) {
            if (offset >= buffer.length) {
                break;
            }
            const label = buffer[offset++];
            const subBlocks = [];
            while (offset < buffer.length) {
                const subLen = buffer[offset++];
                if (subLen === 0) {
                    break;
                }
                subBlocks.push(buffer.subarray(offset, offset + subLen));
                offset += subLen;
            }
            if (label === 0xf9 && subBlocks.length > 0 && subBlocks[0].length >= 4) {
                pendingDelayCs = subBlocks[0].readUInt16LE(1);
            } else if (label === 0xfe && subBlocks.length > 0) {
                comments.push(Buffer.concat(subBlocks).toString('utf8'));
            }
        } else if (introducer === 0x2c) {
            if (offset + 9 > buffer.length) {
                throw new Error('Invalid GIF: truncated image descriptor');
            }
            const imgPacked = buffer[offset + 8];
            const hasLocalColorTable = (imgPacked & 0x80) !== 0;
            const localColorTableSize = hasLocalColorTable ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0;
            offset += 9 + localColorTableSize;
            if (offset >= buffer.length) {
                throw new Error('Invalid GIF: missing LZW minimum code size');
            }
            offset += 1; // LZW minimum code size
            while (offset < buffer.length) {
                const subLen = buffer[offset++];
                if (subLen === 0) {
                    break;
                }
                offset += subLen;
            }
            frameDelaysCs.push(pendingDelayCs);
            pendingDelayCs = 0;
            frameCount++;
        } else {
            throw new Error(`Invalid GIF: unexpected block introducer 0x${introducer.toString(16)}`);
        }
    }

    if (!sawTrailer || width <= 0 || height <= 0 || frameCount === 0) {
        throw new Error('Invalid GIF: missing trailer or zero frames');
    }

    return {
        header,
        width,
        height,
        frameCount,
        frameDelaysCs,
        comments
    };
}

/**
 * Scans text or metadata strings for private OS paths, local usernames, or secrets.
 */
function scanForPrivatePathsOrSecrets(text) {
    if (typeof text !== 'string' || text.length === 0) {
        return [];
    }
    const findings = [];
    for (const rule of PRIVATE_OR_SECRET_PATTERNS) {
        const match = text.match(rule.regex);
        if (match) {
            findings.push(`${rule.name}: ${match[0].slice(0, 60)}`);
        }
    }
    return findings;
}

/**
 * Validates all Execution Inspector media assets in `rootDir`.
 * Pure read-only verification that never mutates any files.
 */
function validateInspectorMediaAssets(options = {}) {
    const rootDir = options.rootDir || REPO_ROOT;
    const specs = options.specs || EXPECTED_INSPECTOR_MEDIA;
    const errors = [];
    const assets = {};

    for (const spec of specs) {
        const fullPath = path.join(rootDir, spec.relativePath);
        if (!fs.existsSync(fullPath)) {
            errors.push(`Missing media asset: ${spec.relativePath}`);
            continue;
        }
        const buf = fs.readFileSync(fullPath);
        if (buf.length === 0) {
            errors.push(`Empty media asset: ${spec.relativePath}`);
            continue;
        }
        if (buf.length > spec.maxBytes) {
            errors.push(`Asset exceeds size budget (${buf.length} > ${spec.maxBytes} bytes): ${spec.relativePath}`);
        }

        try {
            if (spec.kind === 'png') {
                const meta = parsePngMetadata(buf);
                assets[spec.role] = { ...meta, bytes: buf.length, relativePath: spec.relativePath };
                if (meta.width < spec.minWidth || meta.width > spec.maxWidth) {
                    errors.push(`${spec.relativePath}: width ${meta.width}px outside [${spec.minWidth}, ${spec.maxWidth}]`);
                }
                if (meta.height < spec.minHeight || meta.height > spec.maxHeight) {
                    errors.push(`${spec.relativePath}: height ${meta.height}px outside [${spec.minHeight}, ${spec.maxHeight}]`);
                }
                for (const chunkText of meta.textChunks) {
                    for (const finding of scanForPrivatePathsOrSecrets(chunkText)) {
                        errors.push(`${spec.relativePath} PNG metadata leak (${finding})`);
                    }
                }
            } else if (spec.kind === 'gif') {
                const meta = parseGifMetadata(buf);
                assets[spec.role] = { ...meta, bytes: buf.length, relativePath: spec.relativePath };
                if (meta.width < spec.minWidth || meta.width > spec.maxWidth) {
                    errors.push(`${spec.relativePath}: width ${meta.width}px outside [${spec.minWidth}, ${spec.maxWidth}]`);
                }
                if (meta.height < spec.minHeight || meta.height > spec.maxHeight) {
                    errors.push(`${spec.relativePath}: height ${meta.height}px outside [${spec.minHeight}, ${spec.maxHeight}]`);
                }
                if (spec.minFrames && meta.frameCount < spec.minFrames) {
                    errors.push(`${spec.relativePath}: expected >= ${spec.minFrames} animation frames, got ${meta.frameCount}`);
                }
                for (const comment of meta.comments) {
                    for (const finding of scanForPrivatePathsOrSecrets(comment)) {
                        errors.push(`${spec.relativePath} GIF comment leak (${finding})`);
                    }
                }
            }
        } catch (err) {
            errors.push(`${spec.relativePath}: ${err instanceof Error ? err.message : String(err)}`);
        }

        // Also scan raw latin1 representation for plain-text private path or secret leaks
        const rawScan = scanForPrivatePathsOrSecrets(buf.toString('latin1'));
        for (const finding of rawScan) {
            errors.push(`${spec.relativePath} raw binary leak (${finding})`);
        }
    }

    // Cross-asset theme luminance verification (dark vs light) for Behave and pytest-bdd captures
    for (const [darkRole, lightRole] of [
        ['overview-dark', 'overview-light'],
        ['pytest-bdd-dark', 'pytest-bdd-light']
    ]) {
        if (assets[darkRole] && assets[lightRole]) {
            const darkLum = assets[darkRole].meanLuminance;
            const lightLum = assets[lightRole].meanLuminance;
            if (typeof darkLum === 'number' && typeof lightLum === 'number') {
                if (darkLum >= 80) {
                    errors.push(`Dark theme screenshot '${darkRole}' luminance too bright (${darkLum}, expected < 80)`);
                }
                if (lightLum <= 180) {
                    errors.push(`Light theme screenshot '${lightRole}' luminance too dark (${lightLum}, expected > 180)`);
                }
                if (lightLum - darkLum < 120) {
                    errors.push(`Insufficient light/dark theme separation for ${darkRole}/${lightRole} (dark=${darkLum}, light=${lightLum})`);
                }
            }
        }
    }

    // Verify .vscodeignore excludes heavy inspector PNG/GIF assets from VSIX
    const vscodeignorePath = path.join(rootDir, '.vscodeignore');
    if (fs.existsSync(vscodeignorePath)) {
        const ignoreContent = fs.readFileSync(vscodeignorePath, 'utf8');
        if (!ignoreContent.includes('assets/*.gif')) {
            errors.push('.vscodeignore must exclude assets/*.gif from VSIX');
        }
        if (!ignoreContent.includes('assets/execution-inspector-*.png')) {
            errors.push('.vscodeignore must exclude assets/execution-inspector-*.png from VSIX');
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        assets
    };
}

if (require.main === module) {
    const result = validateInspectorMediaAssets();
    if (!result.ok) {
        console.error('[verify-inspector-media] FAIL:');
        for (const err of result.errors) {
            console.error(`  - ${err}`);
        }
        process.exit(1);
    }
    console.log('[verify-inspector-media] PASS:');
    for (const [role, info] of Object.entries(result.assets)) {
        const extra = info.frameCount
            ? `${info.frameCount} frames`
            : (info.meanLuminance !== null && info.meanLuminance !== undefined ? `lum=${info.meanLuminance}` : '');
        console.log(
            `  - ${role}: ${info.relativePath} (${info.width}x${info.height}, ${(info.bytes / 1024).toFixed(1)} KB${extra ? `, ${extra}` : ''})`
        );
    }
}

module.exports = {
    EXPECTED_INSPECTOR_MEDIA,
    PRIVATE_OR_SECRET_PATTERNS,
    parsePngMetadata,
    parseGifMetadata,
    scanForPrivatePathsOrSecrets,
    validateInspectorMediaAssets
};
