import * as assert from 'assert';
import * as cp from 'child_process';

export interface LocalPytestProbe {
    readonly pythonExe?: string;
    readonly hasPytest: boolean;
    readonly hasPytestBdd: boolean;
}

const probeCache = new Map<string, LocalPytestProbe>();

/**
 * Probes the provisioned `GHERKIN_PT_PYTEST_BDD_PYTHON` interpreter first, falling back
 * to system `python` / `python3` only when the env var is unset. Cached per env value so
 * multiple suites do not spawn redundant subprocesses during test startup.
 */
export function probeLocalPytest(): LocalPytestProbe {
    const envExe = process.env.GHERKIN_PT_PYTEST_BDD_PYTHON?.trim() || '';
    const cached = probeCache.get(envExe);
    if (cached) {
        return cached;
    }

    const candidates = envExe
        ? [envExe]
        : (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']);

    let bestResult: LocalPytestProbe = { hasPytest: false, hasPytestBdd: false };
    for (const candidate of candidates) {
        const res = cp.spawnSync(
            candidate,
            [
                '-c',
                'import importlib.util, json; print(json.dumps({"pytest": importlib.util.find_spec("pytest") is not None, "pytest_bdd": importlib.util.find_spec("pytest_bdd") is not None}))'
            ],
            {
                encoding: 'utf8',
                timeout: 10000,
                windowsHide: true,
                shell: false,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            }
        );
        if (res.status === 0 && res.stdout.trim()) {
            try {
                const parsed = JSON.parse(res.stdout.trim()) as { pytest?: boolean; pytest_bdd?: boolean };
                const current: LocalPytestProbe = {
                    pythonExe: candidate,
                    hasPytest: Boolean(parsed.pytest),
                    hasPytestBdd: Boolean(parsed.pytest_bdd)
                };
                if (current.hasPytest && current.hasPytestBdd) {
                    probeCache.set(envExe, current);
                    return current;
                }
                if (current.hasPytest && !bestResult.hasPytest) {
                    bestResult = current;
                } else if (!bestResult.pythonExe) {
                    bestResult = current;
                }
            } catch {
                // Continue probing next candidate
            }
        }
    }

    probeCache.set(envExe, bestResult);
    return bestResult;
}

/**
 * Verifies whether live pytest / pytest-bdd tests can run in the current environment.
 * When `GHERKIN_PT_PYTEST_BDD_PYTHON` or `GHERKIN_PT_MATRIX_TIER` is explicitly set
 * (e.g. in CI matrix jobs), missing packages fail loudly instead of silently skipping.
 */
export function ensureLocalPytestAvailable(
    probe: LocalPytestProbe,
    options?: { readonly requirePytestBdd?: boolean; readonly context?: string }
): probe is LocalPytestProbe & { readonly pythonExe: string } {
    const needBdd = Boolean(options?.requirePytestBdd);
    const available = Boolean(probe.pythonExe && probe.hasPytest && (!needBdd || probe.hasPytestBdd));
    if (available) {
        return true;
    }
    const envExe = process.env.GHERKIN_PT_PYTEST_BDD_PYTHON?.trim();
    const matrixTier = process.env.GHERKIN_PT_MATRIX_TIER?.trim();
    if (envExe || matrixTier) {
        const needed = needBdd ? 'pytest + pytest-bdd' : 'pytest';
        const where = options?.context ? ` (${options.context})` : '';
        assert.fail(
            `Provisioned Python environment${where} requires ${needed} ` +
            `(GHERKIN_PT_PYTEST_BDD_PYTHON=${envExe || '<unset>'}, GHERKIN_PT_MATRIX_TIER=${matrixTier || '<unset>'}).`
        );
    }
    return false;
}
