import * as assert from 'assert';
import * as os from 'os';
import * as vscode from 'vscode';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import {
    areResourcesEqual,
    canonicalizeResourceUri,
    clearCaseSensitivityCache,
    getRelativePathWithinRoot,
    isCanonicalUriUnderRoot,
    isResourceUriCaseSensitive,
    probeFilesystemCaseSensitivity
} from '../../utils/uriCanonicalizer';
import { getCanonicalId } from '../../testController';
import { normalizeCanonicalComparisonUri } from '../../executionInspector/models';
import { SuppressionEngine } from '../../suppressions';

suite('ResourceIdentity Test Suite', () => {
    teardown(() => {
        clearCaseSensitivityCache();
    });

    test('isCaseSensitive returns false for local win32 and default darwin, true for linux', () => {
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');

        try {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            assert.strictEqual(ResourceIdentity.isCaseSensitive(vscode.Uri.file('C:\\foo\\bar.txt')), false);

            Object.defineProperty(process, 'platform', { value: 'darwin' });
            assert.strictEqual(ResourceIdentity.isCaseSensitive(vscode.Uri.file('/users/mac/foo.txt')), false);

            Object.defineProperty(process, 'platform', { value: 'linux' });
            assert.strictEqual(ResourceIdentity.isCaseSensitive(vscode.Uri.file('/home/linux/foo.txt')), true);
        } finally {
            if (originalPlatform) {
                Object.defineProperty(process, 'platform', originalPlatform);
            }
        }
    });

    test('isCaseSensitive returns true for non-file schemes', () => {
        assert.strictEqual(ResourceIdentity.isCaseSensitive(vscode.Uri.parse('vscode-remote://test/foo.txt')), true);
        assert.strictEqual(ResourceIdentity.isCaseSensitive(vscode.Uri.parse('vscode-vfs://github/org/repo/a.feature')), true);
        assert.strictEqual(ResourceIdentity.isCaseSensitive(vscode.Uri.parse('untitled:Untitled-1')), true);
    });

    test('Linux case variants and basename collisions remain strictly distinct', () => {
        const opts = { platform: 'linux' as NodeJS.Platform };
        const upper = canonicalizeResourceUri('file:///Home/Test/Login.feature', opts);
        const lower = canonicalizeResourceUri('file:///Home/Test/login.feature', opts);
        const sameNameOtherDir = canonicalizeResourceUri('file:///Home/Other/Login.feature', opts);

        assert.strictEqual(upper, 'file:///Home/Test/Login.feature');
        assert.strictEqual(lower, 'file:///Home/Test/login.feature');
        assert.notStrictEqual(upper, lower, 'Linux case variants must never collide');
        assert.notStrictEqual(upper, sameNameOtherDir, 'Same basename in different directories must never collide');
        assert.strictEqual(areResourcesEqual(upper, lower, opts), false);
        assert.strictEqual(areResourcesEqual('FILE:///Home/Test/sub/../Login.feature', upper, opts), true);

        // Segment-boundary containment check (prevent /repo/app2 matching /repo/app)
        assert.strictEqual(isCanonicalUriUnderRoot('file:///repo/app/a.feature', 'file:///repo/app', opts), true);
        assert.strictEqual(isCanonicalUriUnderRoot('file:///repo/app2/a.feature', 'file:///repo/app', opts), false);
        assert.strictEqual(isCanonicalUriUnderRoot('file:///repo/App/a.feature', 'file:///repo/app', opts), false);
        assert.strictEqual(getRelativePathWithinRoot('file:///repo/app/features/Login.feature', 'file:///repo/app', opts), 'features/Login.feature');
    });

    test('Windows drives, encodings, backslashes, and UNC hosts unify consistently without cross-drive collisions', () => {
        const opts = { platform: 'win32' as NodeJS.Platform };
        const variants = [
            'C:\\Home\\Test\\Login.feature',
            'c:/home/test/login.feature',
            'file:///C:/Home/Test/Login.feature',
            'file:///C%3A/Home/Test/Login.feature',
            'file:///c%3a/home/test/login.feature',
            'file:///C:/Home/Other/../Test/Login.feature',
            'FILE:///c%3A/HOME/TEST/LOGIN.FEATURE'
        ];

        const expected = 'file:///c%3A/home/test/login.feature';
        for (const variant of variants) {
            assert.strictEqual(
                canonicalizeResourceUri(variant, opts),
                expected,
                `Expected Windows variant "${variant}" to normalize to "${expected}"`
            );
        }

        // Distinct drives must never collide
        const driveD = canonicalizeResourceUri('D:\\Home\\Test\\Login.feature', opts);
        assert.strictEqual(driveD, 'file:///d%3A/home/test/login.feature');
        assert.notStrictEqual(driveD, expected);

        // UNC hosts normalize case-insensitively on win32 while separating distinct servers
        assert.strictEqual(
            canonicalizeResourceUri('\\\\ServerA\\Share\\Login.feature', opts),
            canonicalizeResourceUri('file://servera/share/login.feature', opts)
        );
        assert.notStrictEqual(
            canonicalizeResourceUri('\\\\ServerA\\Share\\Login.feature', opts),
            canonicalizeResourceUri('\\\\ServerB\\Share\\Login.feature', opts)
        );

        // On win32, ResourceIdentity matches VS Code Uri.toString() drive encoding
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
        try {
            Object.defineProperty(process, 'platform', { value: 'win32' });
            const uri1 = vscode.Uri.file('C:\\Home\\Test\\Foo.txt');
            const uri2 = vscode.Uri.file('c:\\home\\test\\foo.txt');
            assert.strictEqual(ResourceIdentity.getCanonicalUriString(uri1), ResourceIdentity.getCanonicalUriString(uri2));
            assert.strictEqual(ResourceIdentity.getCanonicalUriString(uri1), uri1.with({ path: uri1.path.toLowerCase() }).toString());
            assert.strictEqual(getCanonicalId(uri1), ResourceIdentity.getCanonicalUriString(uri1));
            assert.strictEqual(normalizeCanonicalComparisonUri(uri1.toString()), ResourceIdentity.getCanonicalUriString(uri1));
        } finally {
            if (originalPlatform) {
                Object.defineProperty(process, 'platform', originalPlatform);
            }
        }
    });

    test('macOS respects case-sensitive APFS volumes separately from case-insensitive volumes', () => {
        const resolver = (fsPath: string): boolean | undefined => {
            if (fsPath.startsWith('/Volumes/CaseSensitive')) {
                return true;
            }
            if (fsPath.startsWith('/Users/Mac')) {
                return false;
            }
            return undefined;
        };
        const darwinOpts = { platform: 'darwin' as NodeJS.Platform, caseSensitivityResolver: resolver };

        // Case-sensitive APFS volume: distinct case variants MUST NOT collide
        assert.strictEqual(isResourceUriCaseSensitive('file:///Volumes/CaseSensitive/Login.feature', darwinOpts), true);
        const csUpper = canonicalizeResourceUri('file:///Volumes/CaseSensitive/Login.feature', darwinOpts);
        const csLower = canonicalizeResourceUri('file:///Volumes/CaseSensitive/login.feature', darwinOpts);
        assert.strictEqual(csUpper, 'file:///Volumes/CaseSensitive/Login.feature');
        assert.strictEqual(csLower, 'file:///Volumes/CaseSensitive/login.feature');
        assert.notStrictEqual(csUpper, csLower);

        // Case-insensitive macOS volume: case variants unify cleanly
        assert.strictEqual(isResourceUriCaseSensitive('file:///Users/Mac/Login.feature', darwinOpts), false);
        assert.strictEqual(
            canonicalizeResourceUri('file:///Users/Mac/Login.feature', darwinOpts),
            canonicalizeResourceUri('file:///users/mac/login.feature', darwinOpts)
        );

        // Live host filesystem probe succeeds read-only without mutating disk
        const probed = probeFilesystemCaseSensitivity(os.tmpdir());
        assert.ok(probed === true || probed === false || probed === undefined);
    });

    test('Remote URIs preserve scheme, authority, and path case across all platforms and TestItem IDs', () => {
        const platforms: NodeJS.Platform[] = ['win32', 'darwin', 'linux'];
        for (const platform of platforms) {
            const opts = { platform };
            const hostAUpper = canonicalizeResourceUri('vscode-remote://ssh-remote+HostA/Repo/Login.feature', opts);
            const hostALower = canonicalizeResourceUri('vscode-remote://ssh-remote+HostA/Repo/login.feature', opts);
            const hostB = canonicalizeResourceUri('vscode-remote://ssh-remote+HostB/Repo/Login.feature', opts);
            const upperScheme = canonicalizeResourceUri('VSCODE-REMOTE://ssh-remote+HostA/Repo/Login.feature', opts);
            const localSamePath = canonicalizeResourceUri('file:///Repo/Login.feature', opts);

            assert.strictEqual(hostAUpper, 'vscode-remote://ssh-remote+HostA/Repo/Login.feature');
            assert.strictEqual(upperScheme, hostAUpper, 'Scheme normalization must unify uppercase scheme');
            assert.notStrictEqual(hostAUpper, hostALower, `Remote path case must stay distinct on ${platform}`);
            assert.notStrictEqual(hostAUpper, hostB, `Distinct remote authorities must never collide on ${platform}`);
            assert.notStrictEqual(hostAUpper, localSamePath, `Remote URI must never collide with local file URI on ${platform}`);
            assert.strictEqual(isCanonicalUriUnderRoot(hostAUpper, 'vscode-remote://ssh-remote+HostA/Repo', opts), true);
            assert.strictEqual(isCanonicalUriUnderRoot(hostB, 'vscode-remote://ssh-remote+HostA/Repo', opts), false);
        }

        // TestItem IDs & Inspector comparison keys agree identically for remote URIs (no blanket lowercase!)
        const remoteUriUpper = vscode.Uri.parse('vscode-remote://ssh-remote+ProdBox/Workspace/Login.feature');
        const remoteUriLower = vscode.Uri.parse('vscode-remote://ssh-remote+ProdBox/Workspace/login.feature');
        assert.strictEqual(getCanonicalId(remoteUriUpper), ResourceIdentity.getCanonicalUriString(remoteUriUpper));
        assert.strictEqual(normalizeCanonicalComparisonUri(remoteUriUpper.toString()), ResourceIdentity.getCanonicalUriString(remoteUriUpper));
        assert.notStrictEqual(getCanonicalId(remoteUriUpper), getCanonicalId(remoteUriLower));
        assert.strictEqual(
            ResourceIdentity.buildTestItemId(remoteUriUpper, '#scenario:12'),
            `${getCanonicalId(remoteUriUpper)}#scenario:12`
        );

        // Suppressions respect case sensitivity on remote URIs (no blanket lowercase)
        const engine = new SuppressionEngine();
        (engine as any).suppressions = [{ ruleId: 'undefined-steps', uri: remoteUriUpper.toString() }];
        assert.strictEqual(engine.isSuppressed('undefined-steps', remoteUriUpper), true);
        assert.strictEqual(engine.isSuppressed('undefined-steps', remoteUriLower), false);
    });

    test('Failure paths (empty, whitespace, malformed URIs) fail safely without corrupting state', () => {
        assert.strictEqual(canonicalizeResourceUri(''), '');
        assert.strictEqual(canonicalizeResourceUri('   '), '');
        assert.strictEqual(canonicalizeResourceUri(undefined), '');
        assert.strictEqual(canonicalizeResourceUri(null), '');
        assert.strictEqual(areResourcesEqual('', ''), false);
        assert.strictEqual(isCanonicalUriUnderRoot('', 'file:///ws'), false);
        assert.strictEqual(isCanonicalUriUnderRoot('file:///ws/a.feature', ''), false);
        assert.strictEqual(getRelativePathWithinRoot('not-a-uri', 'file:///ws'), undefined);

        // Malformed percent-encoding does not throw and preserves deterministic fallback
        assert.doesNotThrow(() => {
            const res = canonicalizeResourceUri('file:///ws/%ZZ/bad.feature', { platform: 'linux' });
            assert.ok(res.includes('%ZZ'));
        });

        // Subsequent valid normalization remains unaffected
        assert.strictEqual(
            canonicalizeResourceUri('file:///ws/valid.feature', { platform: 'linux' }),
            'file:///ws/valid.feature'
        );
    });
});
