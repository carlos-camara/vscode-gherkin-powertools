"""
Gherkin PowerTools — Trusted pytest-bdd collection reporting plugin.

Loaded explicitly during trusted `python -m pytest --collect-only` invocations via
`-p vscode_pytest_bdd_collector` with `GHERKIN_POWERTOOLS_COLLECTION_REPORT`
pointing to a mode-0600 temporary JSON output path.

Design & security invariants:
- Never executes tests (invoked strictly with `--collect-only`).
- Separates `pytest-bdd` scenario items from ordinary `pytest` items so plain
  Python unit tests are counted separately and never listed as BDD scenarios.
- Supports both `pytest-bdd` 8.x (`__scenario__` attribute) and 9.x+
  (`pytest_bdd.scenario.scenario_wrapper_template_registry`) safely.
- Captures exact pytest `nodeid`, custom `callspec.id`, feature path, scenario
  name, 1-based scenario line, Gherkin outline example parameters, markers,
  deselected items, and collection errors (e.g., broken `conftest.py`).
- Never evaluates or dumps arbitrary fixture values; only non-secret outline
  example keys/values and non-example parameter names are recorded.
- Marks items with `dynamicMetadataUnresolved: true` whenever feature or
  scenario metadata cannot be resolved from the collected item.
"""

from __future__ import annotations

import inspect
import json
import os
import re
import sys
from importlib import metadata as importlib_metadata
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPORT_ENV_VAR = "GHERKIN_POWERTOOLS_COLLECTION_REPORT"
CHANNEL_NONCE_ENV_VAR = "GHERKIN_POWERTOOLS_CHANNEL_NONCE"
SCHEMA_VERSION = 1
MAX_DESELECTED_RECORDED = 5000
MAX_COLLECTION_ERRORS_RECORDED = 200
MAX_ERROR_LONGREPR_CHARS = 8000
MAX_SHORT_TEXT_CHARS = 2000
MAX_NODEID_CHARS = 4096
MAX_NODEID_UTF8_BYTES = 8192
MAX_EXAMPLE_COLUMNS = 50
MAX_EXAMPLE_CELL_CHARS = 500
MAX_TAGS_OR_MARKERS = 100
MAX_TAG_CHARS = 200

_ANSI_RE = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")
_PEM_BLOCK_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
_PEM_TRUNCATED_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*")
_URL_CRED_RE = re.compile(r"\b([a-zA-Z][a-zA-Z0-9+.-]*://[^/\s:@]+:)([^/\s@]+)(@)")
_AUTH_HEADER_RE = re.compile(
    r"(\b(?:Proxy-)?Authorization[\"']?\s*[:=]\s*['\"]?)(?:(Bearer|Basic|Digest|Token|ApiKey)\s+([^'\"\s\r\n,;}\]]+)|([^'\"\s\r\n,;}\]]+))(['\"]?)",
    re.IGNORECASE,
)
_COOKIE_HEADER_RE = re.compile(
    r"(\b(?:Set-)?Cookie[\"']?\s*[:=]\s*)(?:\"[^\"\r\n]*\"|'[^'\r\n]*'|[^\r\n}\]]+)",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}", re.IGNORECASE)
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b")
_KNOWN_TOKEN_RE = re.compile(
    r"\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b"
)
_KV_SECRET_RE = re.compile(
    r"((?:^|[\s:'\",;&?({\[])[A-Za-z0-9_.-]{0,32}(?:x-api-key|x-auth-token|x-access-token|password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential)[\"']?\s*[:=]\s*)('[^']*'|\"[^\"]*\"|[^\s'\";&)}\]]+)",
    re.IGNORECASE,
)


def _redact_text(text: Any, max_chars: int = MAX_SHORT_TEXT_CHARS) -> str:
    cleaned = _ANSI_RE.sub("", str(text or ""))
    if "PRIVATE KEY-----" in cleaned:
        cleaned = _PEM_BLOCK_RE.sub("<redacted-private-key>", cleaned)
        cleaned = _PEM_TRUNCATED_RE.sub("<redacted-private-key>", cleaned)
    cleaned = _URL_CRED_RE.sub(r"\1<redacted>\3", cleaned)
    cleaned = _AUTH_HEADER_RE.sub(
        lambda m: (
            f"{m.group(1)}{m.group(2)} <redacted>{m.group(5)}"
            if m.group(2)
            else f"{m.group(1)}<redacted>{m.group(5)}"
        ),
        cleaned,
    )
    cleaned = _COOKIE_HEADER_RE.sub(r"\1<redacted>", cleaned)
    cleaned = _BEARER_RE.sub(r"\1 <redacted>", cleaned)
    cleaned = _JWT_RE.sub("<redacted>", cleaned)
    cleaned = _KNOWN_TOKEN_RE.sub("<redacted>", cleaned)
    cleaned = _KV_SECRET_RE.sub(r"\1<redacted>", cleaned)
    if len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars] + "... [truncated]"
    return cleaned


def _open_channel_no_symlink(target_path: str) -> Any:
    if os.path.islink(target_path):
        raise OSError(f"Refusing to write collection report through symbolic link: {target_path}")
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(target_path, flags, 0o600)
    return os.fdopen(fd, "w", encoding="utf-8")


def _safe_pkg_version(name: str) -> Optional[str]:
    try:
        return importlib_metadata.version(name)
    except Exception:
        return None


def _get_pytest_bdd_registry() -> Any:
    mod = sys.modules.get("pytest_bdd.scenario")
    if mod is not None:
        reg = getattr(mod, "scenario_wrapper_template_registry", None)
        if reg is not None:
            return reg
    try:
        import pytest_bdd.scenario as scenario_mod  # type: ignore

        return getattr(scenario_mod, "scenario_wrapper_template_registry", None)
    except Exception:
        return None


def _lookup_scenario_on_callable(fn: Any, registry: Any) -> Any:
    if fn is None:
        return None
    candidates = [fn]
    try:
        unwrapped = inspect.unwrap(fn)
        if unwrapped is not fn:
            candidates.append(unwrapped)
    except Exception:
        pass

    for candidate in candidates:
        sc = getattr(candidate, "__scenario__", None)
        if sc is not None:
            return sc
        if registry is not None:
            try:
                reg_sc = registry.get(candidate)
                if reg_sc is not None:
                    return reg_sc
            except TypeError:
                pass
            except Exception:
                pass
    return None


def _extract_bdd_metadata(
    item: Any, registry: Any
) -> Tuple[bool, Any, Optional[Dict[str, str]], Optional[Dict[str, Any]]]:
    """
    Returns `(is_bdd, scenario_obj_or_none, example_params_or_none, example_params_truncation_or_none)`.
    Ordinary pytest test items return `(False, None, None, None)`.
    """
    scenario = getattr(item, "_pytest_bdd_scenario", None)
    if scenario is None:
        fn = getattr(item, "obj", None)
        if fn is None:
            fn = getattr(item, "function", None)
        scenario = _lookup_scenario_on_callable(fn, registry)

    if scenario is None:
        pyfuncitem = getattr(item, "_pyfuncitem", None)
        if pyfuncitem is not None:
            scenario = _lookup_scenario_on_callable(getattr(pyfuncitem, "_obj", None), registry)

    example_params: Optional[Dict[str, str]] = None
    example_params_truncation: Optional[Dict[str, Any]] = None
    has_example_marker = False
    callspec = getattr(item, "callspec", None)
    params = getattr(callspec, "params", None) if callspec is not None else None
    if isinstance(params, dict) and "_pytest_bdd_example" in params:
        has_example_marker = True
        raw_example = params.get("_pytest_bdd_example")
        if isinstance(raw_example, dict):
            total_columns = len(raw_example)
            columns_truncated = total_columns > MAX_EXAMPLE_COLUMNS
            keys_truncated = False
            truncated_value_columns: List[str] = []
            bounded_example: Dict[str, str] = {}
            for k, v in raw_example.items():
                if len(bounded_example) >= MAX_EXAMPLE_COLUMNS:
                    break
                key_str_full = str(k)
                if len(key_str_full) > MAX_TAG_CHARS:
                    keys_truncated = True
                    key_str = key_str_full[:MAX_TAG_CHARS]
                else:
                    key_str = key_str_full
                val_str = str(v)
                if len(val_str) > MAX_EXAMPLE_CELL_CHARS:
                    val_str = val_str[:MAX_EXAMPLE_CELL_CHARS] + "... [truncated]"
                    truncated_value_columns.append(key_str)
                bounded_example[key_str] = val_str
            example_params = bounded_example
            if columns_truncated or keys_truncated or len(truncated_value_columns) > 0:
                example_params_truncation = {
                    "truncated": True,
                    "columnsTruncated": columns_truncated,
                    "totalColumnCount": total_columns,
                    "retainedColumnCount": len(bounded_example),
                    "maxColumns": MAX_EXAMPLE_COLUMNS,
                    "keysTruncated": keys_truncated,
                    "valuesTruncated": len(truncated_value_columns) > 0,
                    "truncatedValueColumns": truncated_value_columns,
                    "maxCellChars": MAX_EXAMPLE_CELL_CHARS,
                }

    is_bdd = (scenario is not None) or has_example_marker
    return is_bdd, scenario, example_params, example_params_truncation


def _resolve_abs_path(raw_path: Any, base_dir: Optional[str]) -> Optional[str]:
    if not raw_path:
        return None
    try:
        p = Path(str(raw_path))
        if not p.is_absolute() and base_dir:
            p = Path(base_dir) / p
        return str(p.resolve())
    except Exception:
        try:
            return os.path.abspath(str(raw_path))
        except Exception:
            return str(raw_path)


def _extract_marker_info(item: Any) -> Tuple[List[str], Optional[str], Optional[str], Optional[bool]]:
    marker_names: List[str] = []
    seen = set()
    skip_reason: Optional[str] = None
    xfail_reason: Optional[str] = None
    xfail_strict: Optional[bool] = None

    iter_markers = getattr(item, "iter_markers", None)
    if callable(iter_markers):
        try:
            for mark in iter_markers():
                name = str(getattr(mark, "name", "") or "")[:MAX_TAG_CHARS]
                if name and name not in seen and len(marker_names) < MAX_TAGS_OR_MARKERS:
                    seen.add(name)
                    marker_names.append(name)
                kwargs = getattr(mark, "kwargs", {}) or {}
                if name in ("skip", "skipif") and skip_reason is None:
                    reason = kwargs.get("reason")
                    if reason is not None:
                        skip_reason = _redact_text(reason, MAX_SHORT_TEXT_CHARS)
                elif name == "xfail" and xfail_reason is None:
                    reason = kwargs.get("reason")
                    if reason is not None:
                        xfail_reason = _redact_text(reason, MAX_SHORT_TEXT_CHARS)
                    strict_val = kwargs.get("strict")
                    if isinstance(strict_val, bool):
                        xfail_strict = strict_val
        except Exception:
            pass

    marker_names.sort()
    return marker_names, skip_reason, xfail_reason, xfail_strict


def _short_error_message(report: Any) -> str:
    longreprtext = str(getattr(report, "longreprtext", "") or "").strip()
    if not longreprtext:
        longreprtext = str(getattr(report, "longrepr", "") or "").strip()
    if not longreprtext:
        return f"Collection failed for {getattr(report, 'nodeid', '<unknown>')}"
    for line in reversed(longreprtext.splitlines()):
        stripped = line.strip()
        if stripped.startswith("E   "):
            return stripped[4:].strip()
    lines = [ln.strip() for ln in longreprtext.splitlines() if ln.strip()]
    return lines[-1] if lines else longreprtext[:300]


try:
    import pytest as _pytest_mod  # type: ignore

    _trylast_hookimpl = _pytest_mod.hookimpl(trylast=True)
    _generate_tests_wrapper = _pytest_mod.hookimpl(tryfirst=True, hookwrapper=True)
except Exception:
    def _trylast_hookimpl(fn: Any) -> Any:
        return fn

    def _generate_tests_wrapper(fn: Any) -> Any:
        return fn


def _extract_example_index_from_markers(item: Any, raw_example: Any) -> Tuple[bool, Optional[int]]:
    """
    Inspects `@pytest.mark.parametrize` markers targeting `_pytest_bdd_example` and
    returns `(marker_found, verifiable_0_based_index_or_none)`.

    Returns `(True, None)` when the marker exists but cannot prove a unique row
    index (e.g., two rows reuse the exact same dict instance or argvalues is not a
    sequence), preventing unsafe fallback guesses.
    """
    iter_markers = getattr(item, "iter_markers", None)
    if not callable(iter_markers):
        return False, None

    try:
        for mark in iter_markers("parametrize"):
            argnames = mark.args[0] if len(mark.args) > 0 else mark.kwargs.get("argnames")
            argvalues = mark.args[1] if len(mark.args) > 1 else mark.kwargs.get("argvalues")

            col_pos: Optional[int] = None
            if isinstance(argnames, str):
                parts = [p.strip() for p in argnames.split(",") if p.strip()]
                if "_pytest_bdd_example" in parts:
                    col_pos = parts.index("_pytest_bdd_example") if len(parts) > 1 else -1
            elif isinstance(argnames, (list, tuple)):
                names_list = [str(p).strip() for p in argnames]
                if "_pytest_bdd_example" in names_list:
                    col_pos = names_list.index("_pytest_bdd_example") if len(names_list) > 1 else -1

            if col_pos is None:
                continue

            if not isinstance(argvalues, (list, tuple)):
                return True, None

            extracted: List[Any] = []
            for entry in argvalues:
                raw_vals = getattr(entry, "values", None)
                if raw_vals is not None and not callable(raw_vals) and isinstance(raw_vals, (list, tuple)):
                    val = raw_vals[0] if col_pos == -1 else (raw_vals[col_pos] if col_pos < len(raw_vals) else None)
                elif col_pos == -1:
                    val = entry
                elif isinstance(entry, (list, tuple)) and col_pos < len(entry):
                    val = entry[col_pos]
                else:
                    return True, None
                extracted.append(val)

            # Verify every row entry is a distinct object reference so identity matches are unique.
            if len({id(v) for v in extracted}) != len(extracted):
                return True, None

            for idx, candidate in enumerate(extracted):
                if candidate is raw_example:
                    return True, idx
            return True, None
    except Exception:
        return False, None

    return False, None


class _GherkinPowerToolsCollectionPlugin:
    def __init__(self, report_path: str, channel_nonce: Optional[str] = None) -> None:
        self.report_path = report_path
        self.channel_nonce = channel_nonce
        self.root_path: Optional[str] = None
        self.ini_path: Optional[str] = None
        self.pytest_version: Optional[str] = None
        self.pytest_bdd_version: Optional[str] = None
        self.bdd_items: List[Dict[str, Any]] = []
        self.ordinary_pytest_item_count: int = 0
        self.deselected_bdd_count: int = 0
        self.deselected_ordinary_count: int = 0
        self.deselected_bdd_nodeids: List[str] = []
        self.collection_errors: List[Dict[str, Any]] = []
        self.warnings: List[str] = []
        self._report_written: bool = False
        # Maps `(id(fn), id(example_obj)) -> (example_obj, 0-based example index)` captured
        # directly after `pytest_generate_tests` (before fixture reordering or `-k`/`-m` filtering).
        self._generated_example_indices: Dict[Tuple[int, int], Tuple[Any, int]] = {}
        self._ambiguous_example_fns: set = set()

    @_generate_tests_wrapper
    def pytest_generate_tests(self, metafunc: Any) -> Any:
        yield
        try:
            calls = getattr(metafunc, "_calls", None)
            if not calls:
                return
            fn = getattr(metafunc, "function", None)
            if fn is None:
                return
            fn_id = id(fn)
            order: List[int] = []
            seen_combo: set = set()
            entries: List[Tuple[Any, int]] = []
            for cs in calls:
                params = getattr(cs, "params", None)
                if not isinstance(params, dict) or "_pytest_bdd_example" not in params:
                    continue
                ex_obj = params["_pytest_bdd_example"]
                ex_oid = id(ex_obj)
                other_sig = tuple(
                    sorted((str(k), id(v)) for k, v in params.items() if k != "_pytest_bdd_example")
                )
                combo = (ex_oid, other_sig)
                if combo in seen_combo:
                    # Same example dict object reused across multiple rows under identical fixtures;
                    # cannot prove row index by object identity.
                    self._ambiguous_example_fns.add(fn_id)
                    return
                seen_combo.add(combo)
                if ex_oid not in order:
                    order.append(ex_oid)
                    entries.append((ex_obj, len(order) - 1))
            for ex_obj, idx in entries:
                self._generated_example_indices[(fn_id, id(ex_obj))] = (ex_obj, idx)
        except Exception:
            pass

    def pytest_configure(self, config: Any) -> None:
        rootpath = getattr(config, "rootpath", None) or getattr(config, "rootdir", None)
        if rootpath is not None:
            self.root_path = str(rootpath)
        inipath = getattr(config, "inipath", None)
        if inipath is not None:
            self.ini_path = str(inipath)
        try:
            import pytest  # type: ignore

            self.pytest_version = getattr(pytest, "__version__", None) or _safe_pkg_version("pytest")
        except Exception:
            self.pytest_version = _safe_pkg_version("pytest")
        self.pytest_bdd_version = _safe_pkg_version("pytest-bdd")

    def pytest_collectreport(self, report: Any) -> None:
        if not getattr(report, "failed", False):
            return
        if len(self.collection_errors) >= MAX_COLLECTION_ERRORS_RECORDED:
            return
        nodeid = str(getattr(report, "nodeid", "") or "")[:MAX_NODEID_CHARS]
        location_raw = getattr(report, "location", None)
        location: Optional[Dict[str, Any]] = None
        if isinstance(location_raw, (tuple, list)) and len(location_raw) >= 2:
            location = {
                "path": str(location_raw[0]),
                "line": int(location_raw[1]) if isinstance(location_raw[1], int) else None,
            }
        longreprtext = str(getattr(report, "longreprtext", "") or getattr(report, "longrepr", "") or "")
        self.collection_errors.append(
            {
                "nodeid": nodeid,
                "location": location,
                "message": _redact_text(_short_error_message(report), MAX_SHORT_TEXT_CHARS),
                "longrepr": _redact_text(longreprtext, MAX_ERROR_LONGREPR_CHARS),
            }
        )

    def pytest_deselected(self, items: List[Any]) -> None:
        registry = _get_pytest_bdd_registry()
        for item in items:
            is_bdd, _sc, _ex, _trunc = _extract_bdd_metadata(item, registry)
            if is_bdd:
                self.deselected_bdd_count += 1
                if len(self.deselected_bdd_nodeids) < MAX_DESELECTED_RECORDED:
                    self.deselected_bdd_nodeids.append(str(getattr(item, "nodeid", "")))
            else:
                self.deselected_ordinary_count += 1

    @_trylast_hookimpl
    def pytest_collection_modifyitems(self, session: Any, config: Any, items: List[Any]) -> None:
        registry = _get_pytest_bdd_registry()
        collected: List[Dict[str, Any]] = []
        ordinary_count = 0

        for item in items:
            is_bdd, scenario, example_params, example_params_truncation = _extract_bdd_metadata(
                item, registry
            )
            if not is_bdd:
                ordinary_count += 1
                continue

            unresolved_reasons: List[str] = []
            feature = getattr(scenario, "feature", None) if scenario is not None else None
            raw_feature_filename = getattr(feature, "filename", None) if feature is not None else None
            feature_rel_path = getattr(feature, "rel_filename", None) if feature is not None else None
            feature_name = getattr(feature, "name", None) if feature is not None else None
            feature_path = _resolve_abs_path(raw_feature_filename, self.root_path)
            if not feature_path:
                unresolved_reasons.append("feature_path_unavailable")

            scenario_name = getattr(scenario, "name", None) if scenario is not None else None
            if not isinstance(scenario_name, str) or not scenario_name.strip():
                scenario_name = None
                unresolved_reasons.append("scenario_name_unavailable")

            scenario_line_raw = getattr(scenario, "line_number", None) if scenario is not None else None
            scenario_line: Optional[int] = (
                int(scenario_line_raw)
                if isinstance(scenario_line_raw, int) and scenario_line_raw > 0
                else None
            )
            if scenario_line is None:
                unresolved_reasons.append("scenario_line_unavailable")

            tags_set = set()
            for tag_source in (
                getattr(feature, "tags", None) if feature is not None else None,
                getattr(scenario, "tags", None) if scenario is not None else None,
            ):
                if tag_source:
                    for tag in tag_source:
                        if len(tags_set) >= MAX_TAGS_OR_MARKERS:
                            break
                        t_str = _redact_text(str(tag).strip(), MAX_TAG_CHARS)
                        if t_str:
                            tags_set.add(t_str)

            callspec = getattr(item, "callspec", None)
            callspec_id: Optional[str] = None
            non_example_param_names: List[str] = []
            example_index: Optional[int] = None
            if callspec is not None:
                raw_id = getattr(callspec, "id", None)
                if raw_id is not None:
                    callspec_id = str(raw_id)
                params = getattr(callspec, "params", None)
                if isinstance(params, dict):
                    non_example_param_names = sorted(
                        str(k) for k in params.keys() if k != "_pytest_bdd_example"
                    )
                    if "_pytest_bdd_example" in params:
                        raw_example = params.get("_pytest_bdd_example")
                        marker_found, marker_idx = _extract_example_index_from_markers(
                            item, raw_example
                        )
                        if marker_found:
                            example_index = marker_idx
                        else:
                            item_fn = getattr(item, "function", None)
                            if item_fn is not None and id(item_fn) not in self._ambiguous_example_fns:
                                rec = self._generated_example_indices.get(
                                    (id(item_fn), id(raw_example))
                                )
                                if rec is not None and rec[0] is raw_example:
                                    example_index = rec[1]

            is_outline = bool(
                (scenario is not None and getattr(scenario, "templated", False))
                or (example_params is not None)
            )

            module_raw = getattr(item, "path", None) or getattr(item, "fspath", None)
            module_path = _resolve_abs_path(module_raw, self.root_path)

            loc_line_0: Optional[int] = None
            loc_rel_path: Optional[str] = None
            loc = getattr(item, "location", None)
            if isinstance(loc, (tuple, list)) and len(loc) >= 2:
                loc_rel_path = str(loc[0])
                if isinstance(loc[1], int) and loc[1] >= 0:
                    loc_line_0 = int(loc[1])

            function_name = str(
                getattr(item, "originalname", None) or getattr(item, "name", "") or ""
            )

            markers, skip_reason, xfail_reason, xfail_strict = _extract_marker_info(item)

            raw_nodeid = str(getattr(item, "nodeid", "") or "").strip()
            nodeid_char_len = len(raw_nodeid)
            nodeid_utf8_bytes = len(raw_nodeid.encode("utf-8"))
            nodeid_unrepresentable = (
                nodeid_char_len > MAX_NODEID_CHARS
                or nodeid_utf8_bytes > MAX_NODEID_UTF8_BYTES
            )
            if nodeid_unrepresentable:
                unresolved_reasons.append("nodeid_exceeds_transport_limit")

            collected.append(
                {
                    "nodeid": "" if nodeid_unrepresentable else raw_nodeid,
                    "nodeidUnrepresentable": nodeid_unrepresentable,
                    "nodeidCharLength": nodeid_char_len,
                    "nodeidUtf8ByteLength": nodeid_utf8_bytes,
                    "modulePath": module_path,
                    "moduleRelPath": loc_rel_path,
                    "functionName": function_name,
                    "functionLine": (loc_line_0 + 1) if loc_line_0 is not None else None,
                    "featurePath": feature_path,
                    "featureRelPath": str(feature_rel_path) if feature_rel_path is not None else None,
                    "featureName": str(feature_name) if feature_name is not None else None,
                    "scenarioName": scenario_name,
                    "scenarioLine": scenario_line,
                    "isOutline": is_outline,
                    "tags": sorted(tags_set),
                    "markers": markers,
                    "skipReason": skip_reason,
                    "xfailReason": xfail_reason,
                    "xfailStrict": xfail_strict,
                    "callspecId": None if nodeid_unrepresentable else callspec_id,
                    "exampleIndex": example_index,
                    "exampleParams": example_params,
                    "exampleParamsTruncated": bool(example_params_truncation is not None),
                    "exampleParamsTruncation": example_params_truncation,
                    "nonExampleParamNames": non_example_param_names,
                    "dynamicMetadataUnresolved": len(unresolved_reasons) > 0,
                    "unresolvedReasons": unresolved_reasons,
                }
            )

        self.bdd_items = collected
        self.ordinary_pytest_item_count = ordinary_count

    def _write_report(self, exit_code: int) -> None:
        payload: Dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "exitStatus": exit_code,
            "rootPath": self.root_path,
            "iniPath": self.ini_path,
            "pytestVersion": self.pytest_version,
            "pytestBddVersion": self.pytest_bdd_version,
            "bddItems": self.bdd_items,
            "ordinaryPytestItemCount": self.ordinary_pytest_item_count,
            "deselectedBddCount": self.deselected_bdd_count,
            "deselectedOrdinaryCount": self.deselected_ordinary_count,
            "deselectedBddNodeIds": self.deselected_bdd_nodeids,
            "collectionErrors": self.collection_errors,
            "warnings": self.warnings,
        }
        if self.channel_nonce:
            payload["channelNonce"] = self.channel_nonce

        try:
            with _open_channel_no_symlink(self.report_path) as fh:
                json.dump(payload, fh, ensure_ascii=False)
                fh.flush()
            self._report_written = True
        except Exception as exc:
            sys.stderr.write(
                f"[Gherkin PowerTools] Failed to write pytest-bdd collection report: {exc}\n"
            )

    def pytest_sessionfinish(self, session: Any, exitstatus: Any) -> None:
        try:
            exit_code = int(exitstatus)
        except Exception:
            exit_code = 1
        self._write_report(exit_code)

    def pytest_unconfigure(self, config: Any) -> None:
        if not self._report_written and (self.collection_errors or self.bdd_items):
            self._write_report(2 if self.collection_errors else 0)


def pytest_configure(config: Any) -> None:
    report_path = os.environ.get(REPORT_ENV_VAR, "").strip()
    if not report_path:
        return
    channel_nonce = os.environ.get(CHANNEL_NONCE_ENV_VAR, "").strip() or None
    plugin = _GherkinPowerToolsCollectionPlugin(report_path, channel_nonce=channel_nonce)
    config.pluginmanager.register(plugin, name="gherkin_powertools_pytest_bdd_collector")
    plugin.pytest_configure(config)
