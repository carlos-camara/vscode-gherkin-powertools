export type PythonBddFrameworkId = 'behave' | 'pytest-bdd';

export type FrameworkImplementationStage = 'active' | 'contract_pinned';

export type ToolchainSupportStatus =
    | 'supported'
    | 'detected_unsupported'
    | 'incompatible_pair'
    | 'missing_tool'
    | 'unknown';

export type ToolchainCompatibilityTier =
    | 'current'
    | 'minimum'
    | 'untested'
    | 'unsupported';

export type ToolchainReasonCode =
    | 'matched_current_pair'
    | 'matched_minimum_pair'
    | 'missing_python'
    | 'missing_behave'
    | 'missing_pytest'
    | 'missing_pytest_bdd'
    | 'unsupported_python_version'
    | 'unsupported_behave_version'
    | 'unsupported_pytest_version'
    | 'unsupported_pytest_bdd_version'
    | 'incompatible_pytest_pair'
    | 'incompatible_pytest_plugin'
    | 'unparseable_version';

export interface ParsedSemVer {
    readonly major: number;
    readonly minor: number;
    readonly patch: number;
    readonly raw: string;
}

export interface PinnedToolchainPair {
    readonly id: string;
    readonly framework: PythonBddFrameworkId;
    readonly tier: 'minimum' | 'current';
    readonly python: string;
    readonly behave?: string;
    readonly pytest?: string;
    readonly pytestBdd?: string;
    readonly notes: string;
}

export interface UpstreamLicenseLifecycle {
    readonly component: string;
    readonly license: string;
    readonly pinnedMinimum: string;
    readonly pinnedCurrent: string;
    readonly lifecycleSummary: string;
}

export interface ToolchainEvaluationResult {
    readonly framework: PythonBddFrameworkId;
    readonly implementationStage: FrameworkImplementationStage;
    readonly status: ToolchainSupportStatus;
    readonly detected: boolean;
    readonly supported: boolean;
    readonly tier: ToolchainCompatibilityTier;
    readonly reasonCode: ToolchainReasonCode;
    readonly matchedPairId?: string;
    readonly missingTools: readonly string[];
    readonly message: string;
    readonly guidance: string;
    readonly offline: boolean;
}

export interface BehaveToolchainProbe {
    readonly pythonVersion?: string | null;
    readonly behaveVersion?: string | null;
    readonly offline?: boolean;
}

export interface PytestBddToolchainProbe {
    readonly pythonVersion?: string | null;
    readonly pytestVersion?: string | null;
    readonly pytestBddVersion?: string | null;
    readonly installedPlugins?: ReadonlyArray<{ readonly name: string; readonly version?: string | null }>;
    readonly offline?: boolean;
}

export interface ParsedRequirementPin {
    readonly packageName: string;
    readonly version: string;
}

/**
 * Known conflicting or unsupported third-party pytest plugins when running
 * deterministic serial pytest-bdd collection/reporting.
 */
const INCOMPATIBLE_PYTEST_PLUGINS: Readonly<Record<string, string>> = {
    'pytest-gherkin': 'Conflicts with pytest-bdd Gherkin feature collection and step registration hooks.',
    'pytest-bdd-ng': 'Forked alternative plugin whose hook contracts diverge from upstream pytest-bdd.'
};

export const EDITOR_RUNTIME_CONTRACT = {
    minVscodeVersion: '1.93.0',
    minVscodeEngineRange: '^1.93.0',
    extensionBundleTarget: 'node20',
    cliMinNodeVersion: '18.0.0',
    cliBundleTarget: 'node18'
} as const;

/**
 * Authoritative pinned compatibility matrix for Python BDD ecosystems.
 * Detection of a framework in a repository does NOT imply blanket support:
 * only combinations within these versioned contracts are supported.
 */
export const PYTHON_BDD_TOOLCHAIN_MATRIX: Readonly<{
    readonly behave: Readonly<{
        readonly implementationStage: FrameworkImplementationStage;
        readonly minPython: string;
        readonly recommendedMinPython: string;
        readonly minBehave: string;
        readonly maxTestedBehaveMajor: number;
        readonly pairs: readonly PinnedToolchainPair[];
    }>;
    readonly pytestBdd: Readonly<{
        readonly implementationStage: FrameworkImplementationStage;
        readonly minPythonFor8x: string;
        readonly minPythonFor9x: string;
        readonly minPytest: string;
        readonly maxTestedPytestMajor: number;
        readonly minPytestBdd: string;
        readonly maxTestedPytestBddMajor: number;
        readonly pairs: readonly PinnedToolchainPair[];
    }>;
}> = {
    behave: {
        implementationStage: 'active',
        minPython: '3.8.0',
        recommendedMinPython: '3.10.0',
        minBehave: '1.2.6',
        maxTestedBehaveMajor: 1,
        pairs: [
            {
                id: 'behave-min',
                framework: 'behave',
                tier: 'minimum',
                python: '3.10.0',
                behave: '1.2.6',
                notes: 'Minimum actively maintained Python paired with legacy Behave 1.2.6 baseline (Python 3.8-3.9 are upstream EOL).'
            },
            {
                id: 'behave-current',
                framework: 'behave',
                tier: 'current',
                python: '3.13.17',
                behave: '1.3.3',
                notes: 'Current verified Behave 1.3.x runtime with Cucumber Expressions and Tag Expressions v2.'
            }
        ]
    },
    pytestBdd: {
        implementationStage: 'contract_pinned',
        minPythonFor8x: '3.10.0',
        minPythonFor9x: '3.10.0',
        minPytest: '8.0.0',
        maxTestedPytestMajor: 9,
        minPytestBdd: '8.1.0',
        maxTestedPytestBddMajor: 9,
        pairs: [
            {
                id: 'pytest-bdd-min',
                framework: 'pytest-bdd',
                tier: 'minimum',
                python: '3.10.0',
                pytest: '8.3.5',
                pytestBdd: '8.1.0',
                notes: 'Minimum pinned compatible pair (pytest 8.x + pytest-bdd 8.1.0 on actively maintained Python 3.10+; upstream 8.1.0 uses gherkin-official 29.x).'
            },
            {
                id: 'pytest-bdd-current',
                framework: 'pytest-bdd',
                tier: 'current',
                python: '3.13.17',
                pytest: '9.2.0',
                pytestBdd: '9.0.1',
                notes: 'Current pinned compatible pair (pytest 9.x + pytest-bdd 9.0.1 on Python 3.10+; upstream 9.0.1 docs serve as reference, not a blanket guarantee for unpinned pairs).'
            }
        ]
    }
};

export const UPSTREAM_TOOLCHAIN_LICENSES: readonly UpstreamLicenseLifecycle[] = [
    {
        component: 'Python',
        license: 'PSF-2.0',
        pinnedMinimum: '3.10.0',
        pinnedCurrent: '3.13.17',
        lifecycleSummary: '5-year PEP release cadence; Python 3.8 (EOL Oct 2024) and 3.9 (EOL Oct 2025) are unsupported for pytest-bdd and legacy-only for Behave.'
    },
    {
        component: 'behave',
        license: 'BSD-2-Clause',
        pinnedMinimum: '1.2.6',
        pinnedCurrent: '1.3.3',
        lifecycleSummary: '1.2.6 (2018) is the legacy baseline; 1.3.3 (Sep 2025) is the current stable release supporting modern Python 3.x runtimes.'
    },
    {
        component: 'pytest',
        license: 'MIT',
        pinnedMinimum: '8.3.5',
        pinnedCurrent: '9.2.0',
        lifecycleSummary: 'pytest 8.x (2024-2025) targets Python 3.8+/3.9+; pytest 9.x (Nov 2025+) requires Python 3.10+ and removed deprecated 8.x APIs.'
    },
    {
        component: 'pytest-bdd',
        license: 'MIT',
        pinnedMinimum: '8.1.0',
        pinnedCurrent: '9.0.1',
        lifecycleSummary: '8.1.0 targets pytest >=7.0 and gherkin-official 29.x; 9.0.1 requires Python >=3.10, pytest >=7.0, and gherkin-official >=29.0.'
    },
    {
        component: 'gherkin-official',
        license: 'MIT',
        pinnedMinimum: '29.0.0',
        pinnedCurrent: '29.0.0+',
        lifecycleSummary: 'Official Cucumber Gherkin parser dependency used by pytest-bdd 8.x and 9.x.'
    },
    {
        component: '@cucumber/gherkin',
        license: 'MIT',
        pinnedMinimum: '42.0.1',
        pinnedCurrent: '42.0.1',
        lifecycleSummary: 'Bundled TypeScript/JavaScript Cucumber Gherkin parser powering Gherkin PowerTools editing, linting, and CLI.'
    }
];

const VERSION_EXTRACT_RE = /(\d+)\.(\d+)(?:\.(\d+))?/;

export function parseToolchainVersion(raw?: string | null): ParsedSemVer | undefined {
    if (!raw || typeof raw !== 'string') {
        return undefined;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
        return undefined;
    }
    const match = trimmed.match(VERSION_EXTRACT_RE);
    if (!match) {
        return undefined;
    }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = match[3] !== undefined ? Number(match[3]) : 0;
    if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) {
        return undefined;
    }
    return { major, minor, patch, raw: trimmed };
}

export function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
    if (a.major !== b.major) {
        return a.major - b.major;
    }
    if (a.minor !== b.minor) {
        return a.minor - b.minor;
    }
    return a.patch - b.patch;
}

function mustParse(raw: string): ParsedSemVer {
    const parsed = parseToolchainVersion(raw);
    if (!parsed) {
        throw new Error(`Invalid matrix version constant: ${raw}`);
    }
    return parsed;
}

/**
 * Parses pinned `package==version` lines from a requirements fixture file
 * without executing any external tools or network requests.
 */
export function parsePinnedRequirements(content: string): ReadonlyMap<string, string> {
    const pins = new Map<string, string>();
    for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.replace(/#.*$/, '').trim();
        if (!line) {
            continue;
        }
        const match = line.match(/^([A-Za-z0-9_.-]+)\s*==\s*([0-9]+(?:\.[0-9]+){1,2}(?:[a-zA-Z0-9.+-]*)?)$/);
        if (match) {
            pins.set(match[1].toLowerCase().replace(/_/g, '-'), match[2]);
        }
    }
    return pins;
}

function formatOfflineSuffix(offline: boolean): string {
    return offline
        ? ' This environment is offline: install packages from your local wheelhouse (`pip install --no-index --find-links <dir> ...`) or activate an existing virtual environment. Gherkin PowerTools never auto-installs Python packages.'
        : ' Gherkin PowerTools never auto-installs Python packages; install them manually in the selected virtual environment.';
}

export function evaluateBehaveToolchain(probe: BehaveToolchainProbe): ToolchainEvaluationResult {
    const offline = Boolean(probe.offline);
    const stage = PYTHON_BDD_TOOLCHAIN_MATRIX.behave.implementationStage;

    if (!probe.pythonVersion || !probe.pythonVersion.trim()) {
        return {
            framework: 'behave',
            implementationStage: stage,
            status: 'missing_tool',
            detected: Boolean(probe.behaveVersion && probe.behaveVersion.trim()),
            supported: false,
            tier: 'unsupported',
            reasonCode: 'missing_python',
            missingTools: ['python'],
            message: 'Python interpreter not found for Behave execution.',
            guidance: `Select a Python 3.10+ interpreter in VS Code or configure gherkinPowerTools.behave.localExecutable.${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    const pyVer = parseToolchainVersion(probe.pythonVersion);
    if (!pyVer) {
        return {
            framework: 'behave',
            implementationStage: stage,
            status: 'unknown',
            detected: false,
            supported: false,
            tier: 'untested',
            reasonCode: 'unparseable_version',
            missingTools: [],
            message: `Could not parse Python version from '${probe.pythonVersion}'.`,
            guidance: 'Verify the selected Python executable outputs a standard `Python X.Y.Z` version string.',
            offline
        };
    }

    if (!probe.behaveVersion || !probe.behaveVersion.trim()) {
        return {
            framework: 'behave',
            implementationStage: stage,
            status: 'missing_tool',
            detected: false,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'missing_behave',
            missingTools: ['behave'],
            message: 'Behave is not installed in the selected Python environment.',
            guidance: `Install Behave (tested: behave==1.3.3, minimum: 1.2.6) via \`python -m pip install "behave==1.3.3"\`.${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    const behaveVer = parseToolchainVersion(probe.behaveVersion);
    if (!behaveVer) {
        return {
            framework: 'behave',
            implementationStage: stage,
            status: 'unknown',
            detected: true,
            supported: false,
            tier: 'untested',
            reasonCode: 'unparseable_version',
            missingTools: [],
            message: `Could not parse Behave version from '${probe.behaveVersion}'.`,
            guidance: 'Run `python -m behave --version` in the selected environment and verify the package installation.',
            offline
        };
    }

    const minPy = mustParse(PYTHON_BDD_TOOLCHAIN_MATRIX.behave.minPython);
    if (compareSemVer(pyVer, minPy) < 0) {
        return {
            framework: 'behave',
            implementationStage: stage,
            status: 'detected_unsupported',
            detected: true,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'unsupported_python_version',
            missingTools: [],
            message: `Detected Python ${pyVer.major}.${pyVer.minor}.${pyVer.patch}, which is below the supported minimum Python ${PYTHON_BDD_TOOLCHAIN_MATRIX.behave.minPython}.`,
            guidance: 'Upgrade to an actively maintained Python 3.10–3.13 interpreter (tested current pair: Python 3.13 + behave 1.3.3).',
            offline
        };
    }

    const minBehave = mustParse(PYTHON_BDD_TOOLCHAIN_MATRIX.behave.minBehave);
    if (compareSemVer(behaveVer, minBehave) < 0 || behaveVer.major > PYTHON_BDD_TOOLCHAIN_MATRIX.behave.maxTestedBehaveMajor) {
        return {
            framework: 'behave',
            implementationStage: stage,
            status: 'detected_unsupported',
            detected: true,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'unsupported_behave_version',
            missingTools: [],
            message: `Detected Behave ${behaveVer.major}.${behaveVer.minor}.${behaveVer.patch}, which is outside the tested Behave 1.2.6–1.3.x range.`,
            guidance: `Use a tested Behave release such as \`behave==1.3.3\` (minimum supported: 1.2.6).${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    const isCurrent = behaveVer.minor >= 3 && pyVer.minor >= 10;
    return {
        framework: 'behave',
        implementationStage: stage,
        status: 'supported',
        detected: true,
        supported: true,
        tier: isCurrent ? 'current' : 'minimum',
        reasonCode: isCurrent ? 'matched_current_pair' : 'matched_minimum_pair',
        matchedPairId: isCurrent ? 'behave-current' : 'behave-min',
        missingTools: [],
        message: `Supported Behave runtime detected (Python ${pyVer.major}.${pyVer.minor}.${pyVer.patch} + behave ${behaveVer.major}.${behaveVer.minor}.${behaveVer.patch}).`,
        guidance: pyVer.minor < 10
            ? 'Python 3.8–3.9 have reached upstream EOL; upgrading to Python 3.10–3.13 with behave 1.3.3 is recommended.'
            : 'Runtime matches the verified Behave compatibility contract.',
        offline
    };
}

export function evaluatePytestBddToolchain(probe: PytestBddToolchainProbe): ToolchainEvaluationResult {
    const offline = Boolean(probe.offline);
    const stage = PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.implementationStage;
    const hasPytestRaw = Boolean(probe.pytestVersion && probe.pytestVersion.trim());
    const hasPytestBddRaw = Boolean(probe.pytestBddVersion && probe.pytestBddVersion.trim());

    if (!probe.pythonVersion || !probe.pythonVersion.trim()) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'missing_tool',
            detected: hasPytestBddRaw,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'missing_python',
            missingTools: ['python'],
            message: 'Python interpreter not found for pytest-bdd.',
            guidance: `Select a Python 3.10–3.13 interpreter in VS Code.${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    const pyVer = parseToolchainVersion(probe.pythonVersion);
    if (!pyVer) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'unknown',
            detected: hasPytestBddRaw,
            supported: false,
            tier: 'untested',
            reasonCode: 'unparseable_version',
            missingTools: [],
            message: `Could not parse Python version from '${probe.pythonVersion}'.`,
            guidance: 'Verify the selected Python executable outputs a standard `Python X.Y.Z` version string.',
            offline
        };
    }

    if (!hasPytestRaw) {
        const missing = hasPytestBddRaw ? ['pytest'] : ['pytest', 'pytest-bdd'];
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'missing_tool',
            detected: hasPytestBddRaw,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'missing_pytest',
            missingTools: missing,
            message: 'pytest is not installed in the selected Python environment.',
            guidance: `Install a pinned compatible pair such as \`python -m pip install "pytest==9.2.0" "pytest-bdd==9.0.1"\` (or minimum pair \`pytest==8.3.5\` + \`pytest-bdd==8.1.0\`).${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    const pytestVer = parseToolchainVersion(probe.pytestVersion);
    if (!pytestVer) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'unknown',
            detected: hasPytestBddRaw,
            supported: false,
            tier: 'untested',
            reasonCode: 'unparseable_version',
            missingTools: [],
            message: `Could not parse pytest version from '${probe.pytestVersion}'.`,
            guidance: 'Run `python -m pytest --version` in the selected environment to verify the installation.',
            offline
        };
    }

    if (!hasPytestBddRaw) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'missing_tool',
            detected: false,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'missing_pytest_bdd',
            missingTools: ['pytest-bdd'],
            message: `Plain pytest ${pytestVer.major}.${pytestVer.minor}.${pytestVer.patch} is installed, but pytest-bdd was not found.`,
            guidance: `Plain pytest alone does not execute Gherkin .feature files. Install a pinned compatible pytest-bdd release (for example \`pytest-bdd==9.0.1\` with \`pytest==9.2.0\`, or \`pytest-bdd==8.1.0\` with \`pytest==8.3.5\`).${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    const bddVer = parseToolchainVersion(probe.pytestBddVersion);
    if (!bddVer) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'unknown',
            detected: true,
            supported: false,
            tier: 'untested',
            reasonCode: 'unparseable_version',
            missingTools: [],
            message: `Could not parse pytest-bdd version from '${probe.pytestBddVersion}'.`,
            guidance: 'Verify `pytest-bdd` package metadata in the selected Python environment.',
            offline
        };
    }

    // Check for explicitly incompatible third-party pytest plugins
    for (const plugin of probe.installedPlugins || []) {
        const normalized = plugin.name.trim().toLowerCase().replace(/_/g, '-');
        const conflictReason = INCOMPATIBLE_PYTEST_PLUGINS[normalized];
        if (conflictReason) {
            return {
                framework: 'pytest-bdd',
                implementationStage: stage,
                status: 'incompatible_pair',
                detected: true,
                supported: false,
                tier: 'unsupported',
                reasonCode: 'incompatible_pytest_plugin',
                missingTools: [],
                message: `Incompatible pytest plugin '${plugin.name}' detected alongside pytest-bdd ${bddVer.major}.${bddVer.minor}.${bddVer.patch}.`,
                guidance: `${conflictReason} Remove '${plugin.name}' or disable it via \`-p no:${normalized.replace(/^pytest-/, '')}\` in the project environment.`,
                offline
            };
        }
    }

    // Python version check (Python 3.10+ required for all pinned pytest-bdd pairs; 3.9 is EOL)
    const minPy = mustParse(
        bddVer.major >= 9
            ? PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.minPythonFor9x
            : PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.minPythonFor8x
    );
    if (compareSemVer(pyVer, minPy) < 0) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'detected_unsupported',
            detected: true,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'unsupported_python_version',
            missingTools: [],
            message: `Detected Python ${pyVer.major}.${pyVer.minor}.${pyVer.patch} with pytest-bdd ${bddVer.major}.${bddVer.minor}.${bddVer.patch}, below the required Python ${minPy.major}.${minPy.minor}+ baseline.`,
            guidance: 'Switch to Python 3.10–3.13 (Python 3.9 reached upstream EOL and is rejected by pytest 9.x / pytest-bdd 9.x).',
            offline
        };
    }

    // pytest major/minimum check
    const minPytest = mustParse(PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.minPytest);
    if (compareSemVer(pytestVer, minPytest) < 0 || pytestVer.major > PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.maxTestedPytestMajor) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'detected_unsupported',
            detected: true,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'unsupported_pytest_version',
            missingTools: [],
            message: `Detected pytest ${pytestVer.major}.${pytestVer.minor}.${pytestVer.patch}, which is outside the tested pytest 8.x–9.x range.`,
            guidance: `Use a pinned compatible pair: \`pytest==9.2.0\` + \`pytest-bdd==9.0.1\` (current) or \`pytest==8.3.5\` + \`pytest-bdd==8.1.0\` (minimum).${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    // pytest-bdd major/minimum check
    const minBdd = mustParse(PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.minPytestBdd);
    if (compareSemVer(bddVer, minBdd) < 0 || bddVer.major > PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.maxTestedPytestBddMajor) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'detected_unsupported',
            detected: true,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'unsupported_pytest_bdd_version',
            missingTools: [],
            message: `Detected pytest-bdd ${bddVer.major}.${bddVer.minor}.${bddVer.patch}, which is outside the tested pytest-bdd 8.1.x / 9.0.x contract.`,
            guidance: `Use a pinned compatible pair: \`pytest-bdd==9.0.1\` + \`pytest==9.2.0\` (current) or \`pytest-bdd==8.1.0\` + \`pytest==8.3.5\` (minimum).${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    // Pinned pair compatibility check:
    // - pytest-bdd 8.1.x is pinned with pytest 8.x (not pytest 9.x, which turned 8.x deprecations into errors)
    // - pytest-bdd 9.0.x is pinned with pytest 9.x (or 8.3.5+ where explicitly validated, but require pinned major alignment for strict pair matching)
    if (bddVer.major === 8 && pytestVer.major !== 8) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'incompatible_pair',
            detected: true,
            supported: false,
            tier: 'unsupported',
            reasonCode: 'incompatible_pytest_pair',
            missingTools: [],
            message: `Detected unpinned combination pytest-bdd ${bddVer.major}.${bddVer.minor}.${bddVer.patch} with pytest ${pytestVer.major}.${pytestVer.minor}.${pytestVer.patch}.`,
            guidance: `pytest-bdd 8.1.x is only paired with pytest 8.x (\`pytest==8.3.5\`); upgrade to \`pytest-bdd==9.0.1\` for pytest 9.x.${formatOfflineSuffix(offline)}`,
            offline
        };
    }

    if (bddVer.major === 9 && pytestVer.major === 9) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'supported',
            detected: true,
            supported: true,
            tier: 'current',
            reasonCode: 'matched_current_pair',
            matchedPairId: 'pytest-bdd-current',
            missingTools: [],
            message: `Matched current pinned pytest-bdd contract (Python ${pyVer.major}.${pyVer.minor}.${pyVer.patch} + pytest ${pytestVer.major}.${pytestVer.minor}.${pytestVer.patch} + pytest-bdd ${bddVer.major}.${bddVer.minor}.${bddVer.patch}).`,
            guidance: 'Matches the current pinned pytest-bdd compatibility contract (reference target: pytest 9.2.0 + pytest-bdd 9.0.1).',
            offline
        };
    }

    if (bddVer.major === 8 && pytestVer.major === 8) {
        return {
            framework: 'pytest-bdd',
            implementationStage: stage,
            status: 'supported',
            detected: true,
            supported: true,
            tier: 'minimum',
            reasonCode: 'matched_minimum_pair',
            matchedPairId: 'pytest-bdd-min',
            missingTools: [],
            message: `Matched minimum pinned pytest-bdd contract (Python ${pyVer.major}.${pyVer.minor}.${pyVer.patch} + pytest ${pytestVer.major}.${pytestVer.minor}.${pytestVer.patch} + pytest-bdd ${bddVer.major}.${bddVer.minor}.${bddVer.patch}).`,
            guidance: 'Matches the minimum pinned pytest-bdd compatibility contract (pytest 8.3.5 + pytest-bdd 8.1.0).',
            offline
        };
    }

    // pytest-bdd 9.x paired with pytest 8.x is outside our strict pinned pairs
    return {
        framework: 'pytest-bdd',
        implementationStage: stage,
        status: 'incompatible_pair',
        detected: true,
        supported: false,
        tier: 'untested',
        reasonCode: 'incompatible_pytest_pair',
        missingTools: [],
        message: `Detected unpinned combination pytest-bdd ${bddVer.major}.${bddVer.minor}.${bddVer.patch} with pytest ${pytestVer.major}.${pytestVer.minor}.${pytestVer.patch}.`,
        guidance: `Align to a pinned compatible pair: \`pytest==9.2.0\` + \`pytest-bdd==9.0.1\` (current) or \`pytest==8.3.5\` + \`pytest-bdd==8.1.0\` (minimum).${formatOfflineSuffix(offline)}`,
        offline
    };
}
