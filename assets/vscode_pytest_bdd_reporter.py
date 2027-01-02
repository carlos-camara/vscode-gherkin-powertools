"""
Gherkin PowerTools — Structured pytest / pytest-bdd execution reporting plugin.

Loaded explicitly during trusted `python -m pytest` executions via
`-p vscode_pytest_bdd_reporter` with `GHERKIN_POWERTOOLS_PYTEST_EVENTS`
pointing to a dedicated mode-0600 NDJSON file channel completely separate from
stdout/stderr.

Design & security invariants:
- Never relies on console text; emits versioned NDJSON records on a dedicated
  channel so arbitrary stdout/stderr noise in user tests cannot corrupt events.
- Supports pytest phase reports (`setup`, `call`, `teardown`, `collectreport`,
  `deselected`, `sessionfinish`) AND all optional `pytest-bdd` lifecycle hooks
  (`pytest_bdd_before_scenario`, `pytest_bdd_after_scenario`,
  `pytest_bdd_before_step`, `pytest_bdd_after_step`, `pytest_bdd_step_error`,
  `pytest_bdd_step_func_lookup_error`) via `@pytest.hookimpl(optionalhook=True)`.
- Strictly protects sensitive execution data: NEVER serializes
  `step_func_args` values, fixture return values, `os.environ`, or raw local
  variables; redacts tokens, auth headers, private keys, and credentials before
  writing; enforces hard size bounds per event.
- Uses `time.perf_counter()` for step/scenario durations and emits `None` when
  timing is unavailable rather than fabricating zero durations.
"""

from __future__ import annotations

import inspect
import json
import os
import re
import sys
import time
import traceback
from importlib import metadata as importlib_metadata
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

EVENTS_ENV_VAR = "GHERKIN_POWERTOOLS_PYTEST_EVENTS"
CHANNEL_NONCE_ENV_VAR = "GHERKIN_POWERTOOLS_CHANNEL_NONCE"
DETAIL_BUDGET_ENV_VAR = "GHERKIN_POWERTOOLS_PYTEST_DETAIL_BYTES"
SEGMENT_BYTES_ENV_VAR = "GHERKIN_POWERTOOLS_PYTEST_SEGMENT_BYTES"
SCHEMA_VERSION = 1

MAX_MESSAGE_CHARS = 2000
MAX_TRACEBACK_CHARS = 8000
MAX_STACK_FRAMES = 40
MAX_EVENT_BYTES = 32768
MAX_DESELECTED_NODEIDS = 2000
MAX_DESELECTED_SAMPLE_BYTES = 24576
MAX_STEP_TEXT_CHARS = 2000
MAX_LABEL_CHARS = 500
MAX_TAGS_COUNT = 100
MAX_NODEID_CHARS = 4096
MAX_NODEID_UTF8_BYTES = 8192
INLINE_NODEID_MAX_CHARS = 512
DEFAULT_DETAIL_BUDGET_BYTES = 12 * 1024 * 1024
DEFAULT_MAX_SEGMENT_BYTES = 16 * 1024 * 1024
MIN_CONFIGURABLE_BUDGET_BYTES = 4096
MAX_ROTATED_SEGMENTS = 64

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

try:
    import pytest as _pytest_mod  # type: ignore

    _optional_hookimpl = _pytest_mod.hookimpl(optionalhook=True)
    _trylast_hookimpl = _pytest_mod.hookimpl(trylast=True)
except Exception:
    def _optional_hookimpl(fn: Any) -> Any:
        return fn

    def _trylast_hookimpl(fn: Any) -> Any:
        return fn


def _safe_pkg_version(name: str) -> Optional[str]:
    try:
        return importlib_metadata.version(name)
    except Exception:
        return None


def _redact_text(text: Any, max_chars: int) -> Tuple[str, bool]:
    raw = str(text or "")
    cleaned = _ANSI_RE.sub("", raw)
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
    truncated = len(cleaned) > max_chars
    if truncated:
        cleaned = cleaned[:max_chars] + "... [truncated]"
    return cleaned, truncated


def _sanitize_duration(val: Any) -> Optional[float]:
    if isinstance(val, bool) or val is None:
        return None
    try:
        f = float(val)
    except Exception:
        return None
    if f != f or f < 0 or f == float("inf"):
        return None
    return f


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


def _get_pytest_bdd_registry() -> Any:
    mod = sys.modules.get("pytest_bdd.scenario")
    if mod is not None:
        reg = getattr(mod, "scenario_wrapper_template_registry", None)
        if reg is not None:
            return reg
    return None


def _is_bdd_item(item: Any) -> bool:
    if getattr(item, "_pytest_bdd_scenario", None) is not None:
        return True
    registry = _get_pytest_bdd_registry()
    fn = getattr(item, "obj", None) or getattr(item, "function", None)
    if fn is not None:
        if getattr(fn, "__scenario__", None) is not None:
            return True
        if registry is not None:
            try:
                if registry.get(fn) is not None:
                    return True
            except Exception:
                pass
    callspec = getattr(item, "callspec", None)
    params = getattr(callspec, "params", None) if callspec is not None else None
    if isinstance(params, dict) and "_pytest_bdd_example" in params:
        return True
    return False


def _extract_impl_location(step_func: Any) -> Tuple[Optional[str], Optional[int], Optional[str]]:
    if step_func is None:
        return None, None, None
    target = step_func
    try:
        target = inspect.unwrap(step_func)
    except Exception:
        pass
    name = getattr(target, "__name__", None) or getattr(step_func, "__name__", None)
    impl_file: Optional[str] = None
    impl_line: Optional[int] = None
    try:
        impl_file = inspect.getsourcefile(target) or inspect.getfile(target)
        if impl_file:
            impl_file = os.path.abspath(impl_file)
    except Exception:
        impl_file = None
    try:
        _, impl_line = inspect.getsourcelines(target)
    except Exception:
        impl_line = None
    return impl_file, impl_line, str(name) if name else None


def _extract_exception_payload(exc: Any) -> Dict[str, Any]:
    exc_type = type(exc).__name__ if exc is not None else "Exception"
    msg, msg_trunc = _redact_text(str(exc) if exc is not None else "", MAX_MESSAGE_CHARS)
    frames: List[Dict[str, Any]] = []
    tb_text = ""
    tb_trunc = False
    try:
        tb = getattr(exc, "__traceback__", None)
        if tb is not None:
            formatted = "".join(traceback.format_exception(type(exc), exc, tb))
            tb_text, tb_trunc = _redact_text(formatted, MAX_TRACEBACK_CHARS)
            for summary in traceback.extract_tb(tb)[-MAX_STACK_FRAMES:]:
                frames.append(
                    {
                        "file": os.path.abspath(summary.filename) if summary.filename else None,
                        "line": int(summary.lineno) if summary.lineno is not None else None,
                        "function": summary.name,
                    }
                )
    except Exception:
        pass

    payload: Dict[str, Any] = {
        "exceptionType": exc_type,
        "message": msg or exc_type,
    }
    if tb_text:
        payload["traceback"] = tb_text
    if frames:
        payload["frames"] = frames
    if msg_trunc or tb_trunc:
        payload["truncated"] = True
    return payload


_VISUAL_DIFF_GUIDE_RE = re.compile(
    r"^(?:\?\s*[\^~+\-\s]+|[\^~+\-=?|]+(?:\s+[\^~+\-=?|]+)*)$"
)
_PYTEST_E_LINE_RE = re.compile(r"^E(?:\s+(.*))?$")


def _is_visual_diff_guide(line: str) -> bool:
    stripped = (line or "").strip()
    if not stripped:
        return True
    return bool(_VISUAL_DIFF_GUIDE_RE.match(stripped))


def _pick_meaningful_summary_line(lines: List[str]) -> str:
    for raw in lines:
        stripped = (raw or "").strip()
        if not _is_visual_diff_guide(stripped):
            return stripped
    return ""


def _extract_report_error(report: Any) -> Optional[Dict[str, Any]]:
    longrepr = getattr(report, "longrepr", None)
    longreprtext = str(getattr(report, "longreprtext", "") or "").strip()
    if not longreprtext and longrepr is not None:
        longreprtext = str(longrepr).strip()
    if not longreprtext:
        return None

    short_msg = ""

    # 1. Prefer structured pytest crash metadata (ReprExceptionInfo / ExceptionChainRepr.reprcrash)
    reprcrash = getattr(longrepr, "reprcrash", None)
    crash_msg = getattr(reprcrash, "message", None)
    if isinstance(crash_msg, str) and crash_msg.strip():
        short_msg = _pick_meaningful_summary_line(crash_msg.splitlines())

    # 2. Fallback to pytest "E   ..." blocks in longreprtext (last E-block, first useful line)
    if not short_msg:
        e_blocks: List[List[str]] = []
        current_block: List[str] = []
        for raw_line in longreprtext.splitlines():
            stripped = raw_line.strip()
            m = _PYTEST_E_LINE_RE.match(stripped)
            if m is not None:
                content = (m.group(1) or "").strip()
                if content:
                    current_block.append(content)
            else:
                if current_block:
                    e_blocks.append(current_block)
                    current_block = []
        if current_block:
            e_blocks.append(current_block)
        for block in reversed(e_blocks):
            candidate = _pick_meaningful_summary_line(block)
            if candidate:
                short_msg = candidate
                break

    # 3. Fallback to meaningful non-guide lines in longreprtext
    if not short_msg:
        non_guide = [
            ln.strip()
            for ln in longreprtext.splitlines()
            if not _is_visual_diff_guide(ln)
        ]
        if non_guide:
            short_msg = non_guide[-1]
        else:
            non_empty = [ln.strip() for ln in longreprtext.splitlines() if ln.strip()]
            short_msg = non_empty[-1] if non_empty else longreprtext[:300]

    msg, msg_trunc = _redact_text(short_msg, MAX_MESSAGE_CHARS)
    tb_text, tb_trunc = _redact_text(longreprtext, MAX_TRACEBACK_CHARS)

    exc_type: Optional[str] = None
    if ":" in msg:
        head = msg.split(":", 1)[0].strip()
        if head and head.isidentifier():
            exc_type = head
    elif msg.startswith("assert "):
        exc_type = "AssertionError"

    err: Dict[str, Any] = {
        "message": msg,
        "traceback": tb_text,
    }
    if exc_type:
        err["exceptionType"] = exc_type
    if msg_trunc or tb_trunc:
        err["truncated"] = True
    return err


def _extract_skip_reason(report: Any) -> Optional[str]:
    longrepr = getattr(report, "longrepr", None)
    if isinstance(longrepr, tuple) and len(longrepr) >= 3 and longrepr[2]:
        reason, _ = _redact_text(longrepr[2], MAX_MESSAGE_CHARS)
        return reason
    wasxfail = getattr(report, "wasxfail", None)
    if isinstance(wasxfail, str) and wasxfail.strip():
        reason, _ = _redact_text(wasxfail, MAX_MESSAGE_CHARS)
        return reason
    return None


def _parse_budget_env(env_var: str, default_bytes: int) -> int:
    raw = os.environ.get(env_var, "").strip()
    if not raw:
        return default_bytes
    try:
        parsed = int(raw)
    except Exception:
        return default_bytes
    if parsed <= 0:
        return 0
    return max(MIN_CONFIGURABLE_BUDGET_BYTES, parsed)


def _positive_int(val: Any) -> Optional[int]:
    if isinstance(val, int) and not isinstance(val, bool) and val > 0:
        return val
    return None


def _collect_step_lines(container: Any) -> set:
    lines: set = set()
    if container is None:
        return lines
    for s in getattr(container, "steps", None) or []:
        ln = _positive_int(getattr(s, "line_number", None))
        if ln is not None:
            lines.add(ln)
    return lines


def _find_scenario_template(feature: Any, scenario: Any) -> Any:
    direct = getattr(scenario, "template", None)
    if direct is not None:
        return direct
    sc_map = getattr(feature, "scenarios", None)
    if not isinstance(sc_map, dict):
        return None
    scenario_line = _positive_int(getattr(scenario, "line_number", None))
    if scenario_line is not None:
        for candidate in sc_map.values():
            if _positive_int(getattr(candidate, "line_number", None)) == scenario_line:
                return candidate
    sc_name = getattr(scenario, "name", None)
    if isinstance(sc_name, str) and sc_name in sc_map:
        return sc_map[sc_name]
    return None


def _resolve_step_origin(feature: Any, scenario: Any, step: Any) -> Tuple[str, Optional[bool]]:
    """
    Determine step origin ('feature_background', 'rule_background', 'scenario',
    or 'unknown') from verifiable template metadata and source line positions.
    Never infers origin from step text, execution order, or keyword alone.
    """
    step_line = _positive_int(getattr(step, "line_number", None))
    feature_bg = getattr(feature, "background", None)
    feature_bg_lines = _collect_step_lines(feature_bg)

    tpl = _find_scenario_template(feature, scenario)
    rule = getattr(scenario, "rule", None)
    if rule is None and tpl is not None:
        rule = getattr(tpl, "rule", None)
    rule_bg = getattr(rule, "background", None) if rule is not None else None
    rule_bg_lines = _collect_step_lines(rule_bg)

    tpl_own_lines: set = set()
    if tpl is not None:
        raw_own = getattr(tpl, "_steps", None)
        if isinstance(raw_own, (list, tuple)):
            for s in raw_own:
                ln = _positive_int(getattr(s, "line_number", None))
                if ln is not None and ln not in feature_bg_lines and ln not in rule_bg_lines:
                    tpl_own_lines.add(ln)
        else:
            for s in getattr(tpl, "steps", None) or []:
                if getattr(s, "background", None) is None:
                    ln = _positive_int(getattr(s, "line_number", None))
                    if ln is not None and ln not in feature_bg_lines and ln not in rule_bg_lines:
                        tpl_own_lines.add(ln)

    scenario_line = _positive_int(getattr(scenario, "line_number", None))
    if scenario_line is None and tpl is not None:
        scenario_line = _positive_int(getattr(tpl, "line_number", None))

    if step_line is not None:
        if step_line in feature_bg_lines:
            return ("feature_background", True)
        if step_line in rule_bg_lines:
            return ("rule_background", True)
        if step_line in tpl_own_lines:
            return ("scenario", False)
        if scenario_line is not None and step_line >= scenario_line:
            return ("scenario", False)

    raw_bg = getattr(step, "background", None)
    if raw_bg is not None and raw_bg is not False:
        if feature_bg is not None and raw_bg is feature_bg:
            return ("feature_background", True)
        if rule_bg is not None and raw_bg is rule_bg:
            return ("rule_background", True)
        raw_bg_line = _positive_int(getattr(raw_bg, "line_number", None))
        if raw_bg_line is not None:
            if feature_bg is not None and raw_bg_line == _positive_int(getattr(feature_bg, "line_number", None)):
                return ("feature_background", True)
            if rule_bg is not None and raw_bg_line == _positive_int(getattr(rule_bg, "line_number", None)):
                return ("rule_background", True)
        if isinstance(raw_bg, bool) and raw_bg is True:
            if feature_bg is not None and rule_bg is None:
                return ("feature_background", True)
            if rule_bg is not None and feature_bg is None:
                return ("rule_background", True)
        return ("unknown", True)

    return ("unknown", None)


def _step_origin_fields(feature: Any, scenario: Any, step: Any) -> Dict[str, Any]:
    origin, is_bg = _resolve_step_origin(feature, scenario, step)
    fields: Dict[str, Any] = {"origin": origin}
    if is_bg is not None:
        fields["isBackground"] = is_bg
    return fields


class _GherkinPowerToolsPytestReporter:
    def __init__(self, events_path: str, channel_nonce: Optional[str] = None) -> None:
        self.events_path = events_path
        self.channel_nonce = channel_nonce
        self.root_path: Optional[str] = None
        self.ini_path: Optional[str] = None
        self.pytest_version: Optional[str] = None
        self.pytest_bdd_version: Optional[str] = None
        self._fh: Optional[Any] = None
        self._seq: int = 0
        self._session_finished: bool = False
        self._bdd_nodeids: set = set()
        self._ordinary_nodeids: set = set()
        self._ordinary_unexecuted: set = set()
        self._ordinary_executed_count: int = 0
        self._collection_error_count: int = 0
        self._scenario_starts: Dict[str, float] = {}
        self._step_counters: Dict[str, int] = {}
        self._active_step_starts: Dict[str, Tuple[int, float]] = {}
        self._runtime_unsupported_modes: List[Dict[str, str]] = []
        self._node_refs: Dict[str, str] = {}
        self._detail_budget_bytes: int = _parse_budget_env(
            DETAIL_BUDGET_ENV_VAR, DEFAULT_DETAIL_BUDGET_BYTES
        )
        self._max_segment_bytes: int = _parse_budget_env(
            SEGMENT_BYTES_ENV_VAR, DEFAULT_MAX_SEGMENT_BYTES
        )
        self._total_bytes_written: int = 0
        self._segment_bytes_written: int = 0
        self._segment_index: int = 0
        self._detail_compacted: bool = False
        self._rotating: bool = False

    def _encode_node_identity(self, nodeid: str) -> Dict[str, Any]:
        """
        Encodes a pytest `nodeid` using the unified transport contract:
        - Short IDs (<= INLINE_NODEID_MAX_CHARS) stay inline as `nodeid`.
        - Long representable IDs (<= MAX_NODEID_CHARS and <= MAX_NODEID_UTF8_BYTES)
          register a reversible run-scoped `nodeRef` once via `node_register`
          so per-step and per-phase frames stay compact without ever cutting the ID.
        - Unrepresentable IDs above the contract limits are flagged with lengths only.
        """
        trimmed = str(nodeid or "").strip()
        if not trimmed:
            return {"nodeid": ""}
        char_len = len(trimmed)
        utf8_bytes = len(trimmed.encode("utf-8"))
        if char_len > MAX_NODEID_CHARS or utf8_bytes > MAX_NODEID_UTF8_BYTES:
            return {
                "nodeidUnrepresentable": True,
                "nodeidCharLength": char_len,
                "nodeidUtf8ByteLength": utf8_bytes,
            }
        if char_len <= INLINE_NODEID_MAX_CHARS:
            return {"nodeid": trimmed}
        ref = self._node_refs.get(trimmed)
        if ref is None:
            ref = f"n{len(self._node_refs)}"
            self._node_refs[trimmed] = ref
            self._emit(
                "node_register",
                {
                    "nodeRef": ref,
                    "nodeid": trimmed,
                    "charLength": char_len,
                    "utf8ByteLength": utf8_bytes,
                },
            )
        return {"nodeRef": ref}

    def _open_segment_handle(self, target_path: str) -> Optional[Any]:
        try:
            if os.path.islink(target_path):
                raise OSError(
                    f"Refusing to open pytest events channel through symbolic link: {target_path}"
                )
            flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
            fd = os.open(target_path, flags, 0o600)
            return os.fdopen(fd, "w", encoding="utf-8")
        except Exception as exc:
            sys.stderr.write(
                f"[Gherkin PowerTools] Failed to open pytest events channel: {exc}\n"
            )
            return None

    def _open_channel(self) -> None:
        if self._fh is not None:
            return
        self._fh = self._open_segment_handle(self.events_path)

    def _rotate_segment(self) -> None:
        if self._fh is None or self._rotating or self._segment_index >= MAX_ROTATED_SEGMENTS:
            return
        next_segment = self._segment_index + 1
        next_path = f"{self.events_path}.seg{next_segment}"
        next_fh = self._open_segment_handle(next_path)
        if next_fh is None:
            return
        self._rotating = True
        try:
            self._emit(
                "channel_rotate",
                {
                    "segment": self._segment_index,
                    "nextSegment": next_segment,
                    "segmentBytes": self._segment_bytes_written,
                },
            )
            old_fh = self._fh
            self._fh = next_fh
            self._segment_index = next_segment
            self._segment_bytes_written = 0
            if old_fh is not None:
                try:
                    old_fh.flush()
                    old_fh.close()
                except Exception:
                    pass
        finally:
            self._rotating = False

    def _emit(self, event_type: str, data: Dict[str, Any]) -> None:
        if self._fh is None:
            self._open_channel()
        if self._fh is None:
            return

        self._seq += 1
        envelope: Dict[str, Any] = {
            "schemaVersion": SCHEMA_VERSION,
            "seq": self._seq,
            "ts": int(time.time() * 1000),
            "event": event_type,
            "data": data,
        }
        try:
            encoded = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"))
            if len((encoded + "\n").encode("utf-8")) > MAX_EVENT_BYTES:
                # Trim traceback/longrepr fields or deselected ID samples if serialized event exceeds hard cap
                trimmed_data = dict(data)
                if isinstance(trimmed_data.get("error"), dict):
                    err_copy = dict(trimmed_data["error"])
                    if "traceback" in err_copy:
                        err_copy["traceback"] = str(err_copy["traceback"])[:2000] + "... [truncated]"
                    err_copy["truncated"] = True
                    trimmed_data["error"] = err_copy
                if "longrepr" in trimmed_data:
                    trimmed_data["longrepr"] = str(trimmed_data["longrepr"])[:2000] + "... [truncated]"
                if isinstance(trimmed_data.get("bddNodeIds"), list):
                    sample_copy = list(trimmed_data["bddNodeIds"])
                    trimmed_data["bddNodeIds"] = sample_copy
                    trimmed_data["bddSampleCount"] = len(sample_copy)
                    trimmed_data["bddSampleTruncated"] = True
                    envelope["data"] = trimmed_data
                    encoded = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"))
                    while sample_copy and len((encoded + "\n").encode("utf-8")) > MAX_EVENT_BYTES:
                        # Shrink by halving when far over budget, then pop one-by-one near boundary
                        excess = len((encoded + "\n").encode("utf-8")) - MAX_EVENT_BYTES
                        drop = max(1, len(sample_copy) // 2) if excess > 4096 and len(sample_copy) > 4 else 1
                        del sample_copy[-drop:]
                        trimmed_data["bddSampleCount"] = len(sample_copy)
                        envelope["data"] = trimmed_data
                        encoded = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"))
                else:
                    trimmed_data["truncated"] = True
                    envelope["data"] = trimmed_data
                    encoded = json.dumps(envelope, ensure_ascii=False, separators=(",", ":"))

            line = encoded + "\n"
            line_bytes = len(line.encode("utf-8"))
            self._fh.write(line)
            self._fh.flush()
            self._total_bytes_written += line_bytes
            self._segment_bytes_written += line_bytes
        except Exception as exc:
            sys.stderr.write(
                f"[Gherkin PowerTools] Failed to write pytest event '{event_type}': {exc}\n"
            )
            return

        if (
            self._detail_budget_bytes > 0
            and not self._detail_compacted
            and self._total_bytes_written >= self._detail_budget_bytes
            and event_type not in ("channel_compacted", "channel_rotate", "session_finish")
        ):
            self._detail_compacted = True
            self._emit(
                "channel_compacted",
                {
                    "reason": "detail_budget_exceeded",
                    "bytesWritten": self._total_bytes_written,
                    "detailBudgetBytes": self._detail_budget_bytes,
                },
            )

        if (
            self._max_segment_bytes > 0
            and not self._rotating
            and self._segment_bytes_written >= self._max_segment_bytes
            and self._segment_index < MAX_ROTATED_SEGMENTS
            and event_type not in ("channel_rotate", "session_finish")
        ):
            self._rotate_segment()

    def _close_channel(self) -> None:
        if self._fh is not None:
            try:
                self._fh.flush()
                self._fh.close()
            except Exception:
                pass
            self._fh = None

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
        self._runtime_unsupported_modes = self._detect_runtime_unsupported_modes(config)
        self._open_channel()

    def _detect_runtime_unsupported_modes(self, config: Any) -> List[Dict[str, str]]:
        modes: List[Dict[str, str]] = []
        seen: set = set()

        def record(plugin: str, option: str, reason: str) -> None:
            key = (plugin, option)
            if key not in seen:
                seen.add(key)
                modes.append({"plugin": plugin, "option": option, "reason": reason})

        if hasattr(config, "workerinput"):
            record("pytest-xdist", "workerinput", "Running inside a pytest-xdist worker process.")

        opt = getattr(config, "option", None)
        if opt is not None:
            numproc = getattr(opt, "numprocesses", None)
            if numproc is not None and numproc is not False and str(numproc).strip() not in ("", "0"):
                record("pytest-xdist", f"--numprocesses={numproc}", "Parallel pytest-xdist workers active at runtime.")

            dist = getattr(opt, "dist", None)
            if dist is not None and dist is not False and str(dist).strip().lower() not in ("", "no"):
                record("pytest-xdist", f"--dist={dist}", "Distributed pytest-xdist scheduling active at runtime.")

            if getattr(opt, "forked", False) or getattr(opt, "boxed", False):
                record("pytest-forked", "--forked", "Subprocess-per-test forking active at runtime.")

            reruns = getattr(opt, "reruns", None)
            try:
                if reruns is not None and not isinstance(reruns, bool) and int(reruns) > 0:
                    record("pytest-rerunfailures", f"--reruns={int(reruns)}", "Automatic test retries active at runtime.")
            except Exception:
                pass

            retries = getattr(opt, "retries", None)
            try:
                if retries is not None and not isinstance(retries, bool) and int(retries) > 0:
                    record("pytest-retry", f"--retries={int(retries)}", "Automatic test retries active at runtime.")
            except Exception:
                pass

            if getattr(opt, "force_flaky", False):
                record("flaky", "--force-flaky", "Flaky retry mode active at runtime.")

            repeat_count = getattr(opt, "count", None)
            try:
                if repeat_count is not None and not isinstance(repeat_count, bool) and int(repeat_count) > 1:
                    record("pytest-repeat", f"--count={int(repeat_count)}", "Repeat execution multiplier active at runtime.")
            except Exception:
                pass

        return modes

    def pytest_sessionstart(self, session: Any) -> None:
        start_payload: Dict[str, Any] = {
            "rootPath": self.root_path,
            "iniPath": self.ini_path,
            "pytestVersion": self.pytest_version,
            "pytestBddVersion": self.pytest_bdd_version,
        }
        if self.channel_nonce:
            start_payload["channelNonce"] = self.channel_nonce
        self._emit("session_start", start_payload)
        if self._runtime_unsupported_modes:
            self._emit(
                "unsupported_mode",
                {
                    "modes": list(self._runtime_unsupported_modes),
                },
            )

    @_trylast_hookimpl
    def pytest_collection_modifyitems(self, session: Any, config: Any, items: List[Any]) -> None:
        for item in items:
            nodeid = str(getattr(item, "nodeid", "") or "")
            if not nodeid:
                continue
            if _is_bdd_item(item):
                self._bdd_nodeids.add(nodeid)
            else:
                self._ordinary_nodeids.add(nodeid)
                self._ordinary_unexecuted.add(nodeid)

    def pytest_deselected(self, items: List[Any]) -> None:
        bdd_sample: List[str] = []
        bdd_total = 0
        ordinary_total = 0
        sample_bytes = 2  # "[]"
        sample_truncated = False
        for item in items:
            nodeid = str(getattr(item, "nodeid", "") or "")
            if _is_bdd_item(item):
                bdd_total += 1
                if not sample_truncated and len(bdd_sample) < MAX_DESELECTED_NODEIDS:
                    encoded_item_bytes = len(
                        json.dumps(nodeid, ensure_ascii=False).encode("utf-8")
                    ) + (1 if bdd_sample else 0)
                    if sample_bytes + encoded_item_bytes <= MAX_DESELECTED_SAMPLE_BYTES:
                        bdd_sample.append(nodeid)
                        sample_bytes += encoded_item_bytes
                    else:
                        sample_truncated = True
                else:
                    sample_truncated = True
            else:
                ordinary_total += 1
        self._emit(
            "deselected",
            {
                "count": bdd_total + ordinary_total,
                "bddCount": bdd_total,
                "ordinaryCount": ordinary_total,
                "bddNodeIds": bdd_sample,
                "bddSampleCount": len(bdd_sample),
                "bddSampleTruncated": sample_truncated or (len(bdd_sample) < bdd_total),
            },
        )

    def pytest_collectreport(self, report: Any) -> None:
        if not getattr(report, "failed", False):
            return
        self._collection_error_count += 1
        err = _extract_report_error(report)
        loc_raw = getattr(report, "location", None)
        loc_path: Optional[str] = None
        loc_line: Optional[int] = None
        if isinstance(loc_raw, (tuple, list)) and len(loc_raw) >= 2:
            loc_path = str(loc_raw[0])
            if isinstance(loc_raw[1], int):
                loc_line = loc_raw[1] + 1
        self._emit(
            "collection_error",
            {
                "nodeid": str(getattr(report, "nodeid", "") or ""),
                "locationPath": loc_path,
                "locationLine": loc_line,
                "durationSec": _sanitize_duration(getattr(report, "duration", None)),
                "error": err or {"message": f"Collection failed for {getattr(report, 'nodeid', '<unknown>')}"},
            },
        )

    # ------------------------------------------------------------------
    # Optional pytest-bdd Lifecycle Hooks (8.x & 9.x verified signatures)
    # ------------------------------------------------------------------

    @_optional_hookimpl
    def pytest_bdd_before_scenario(self, request: Any, feature: Any, scenario: Any) -> None:
        nodeid = str(getattr(getattr(request, "node", None), "nodeid", "") or "")
        if nodeid:
            self._bdd_nodeids.add(nodeid)
            self._scenario_starts[nodeid] = time.perf_counter()
            self._step_counters[nodeid] = 0
        feature_path = _resolve_abs_path(getattr(feature, "filename", None), self.root_path)
        raw_feature_name = getattr(feature, "name", None)
        raw_scenario_name = getattr(scenario, "name", None)
        feature_name = _redact_text(raw_feature_name, MAX_LABEL_CHARS)[0] if raw_feature_name is not None else None
        scenario_name = _redact_text(raw_scenario_name, MAX_LABEL_CHARS)[0] if raw_scenario_name is not None else None
        tags = sorted(
            _redact_text(str(t).strip(), 120)[0]
            for t in (getattr(scenario, "tags", None) or [])
            if str(t).strip()
        )[:MAX_TAGS_COUNT]
        self._emit(
            "bdd_scenario_start",
            {
                **self._encode_node_identity(nodeid),
                "featurePath": feature_path,
                "featureName": feature_name,
                "scenarioName": scenario_name,
                "scenarioLine": getattr(scenario, "line_number", None),
                "tags": tags,
            },
        )

    @_optional_hookimpl
    def pytest_bdd_before_step(
        self, request: Any, feature: Any, scenario: Any, step: Any, step_func: Any
    ) -> None:
        nodeid = str(getattr(getattr(request, "node", None), "nodeid", "") or "")
        idx = self._step_counters.get(nodeid, 0)
        self._step_counters[nodeid] = idx + 1
        self._active_step_starts[nodeid] = (idx, time.perf_counter())
        if self._detail_compacted:
            return

        impl_file, impl_line, impl_name = _extract_impl_location(step_func)
        step_line = getattr(step, "line_number", None)
        step_text, _ = _redact_text(getattr(step, "name", "") or "", MAX_STEP_TEXT_CHARS)
        self._emit(
            "bdd_step_start",
            {
                **self._encode_node_identity(nodeid),
                "stepIndex": idx,
                "keyword": str(getattr(step, "keyword", "") or getattr(step, "type", "") or "").strip()[:64],
                "stepText": step_text,
                "stepLine": int(step_line) if isinstance(step_line, int) and step_line > 0 else None,
                **_step_origin_fields(feature, scenario, step),
                "implFile": impl_file,
                "implLine": impl_line,
                "implName": impl_name,
            },
        )

    @_optional_hookimpl
    def pytest_bdd_after_step(
        self,
        request: Any,
        feature: Any,
        scenario: Any,
        step: Any,
        step_func: Any,
        step_func_args: Any,
    ) -> None:
        # Security invariant: intentionally ignore `step_func_args` values
        _ = step_func_args
        nodeid = str(getattr(getattr(request, "node", None), "nodeid", "") or "")
        active = self._active_step_starts.pop(nodeid, None)
        if self._detail_compacted:
            return
        step_idx = active[0] if active is not None else max(0, self._step_counters.get(nodeid, 1) - 1)
        duration_sec = (
            _sanitize_duration(time.perf_counter() - active[1])
            if active is not None
            else None
        )
        impl_file, impl_line, impl_name = _extract_impl_location(step_func)
        step_line = getattr(step, "line_number", None)
        step_text, _ = _redact_text(getattr(step, "name", "") or "", MAX_STEP_TEXT_CHARS)
        self._emit(
            "bdd_step_end",
            {
                **self._encode_node_identity(nodeid),
                "stepIndex": step_idx,
                "keyword": str(getattr(step, "keyword", "") or getattr(step, "type", "") or "").strip()[:64],
                "stepText": step_text,
                "stepLine": int(step_line) if isinstance(step_line, int) and step_line > 0 else None,
                **_step_origin_fields(feature, scenario, step),
                "status": "passed",
                "durationSec": duration_sec,
                "timingSource": "framework" if duration_sec is not None else "unavailable",
                "implFile": impl_file,
                "implLine": impl_line,
                "implName": impl_name,
            },
        )

    @_optional_hookimpl
    def pytest_bdd_step_error(
        self,
        request: Any,
        feature: Any,
        scenario: Any,
        step: Any,
        step_func: Any,
        step_func_args: Any,
        exception: Any,
    ) -> None:
        # Security invariant: intentionally ignore `step_func_args` values
        _ = step_func_args
        nodeid = str(getattr(getattr(request, "node", None), "nodeid", "") or "")
        active = self._active_step_starts.pop(nodeid, None)
        step_idx = active[0] if active is not None else max(0, self._step_counters.get(nodeid, 1) - 1)
        duration_sec = (
            _sanitize_duration(time.perf_counter() - active[1])
            if active is not None
            else None
        )
        impl_file, impl_line, impl_name = _extract_impl_location(step_func)
        step_line = getattr(step, "line_number", None)
        step_text, _ = _redact_text(getattr(step, "name", "") or "", MAX_STEP_TEXT_CHARS)
        self._emit(
            "bdd_step_end",
            {
                **self._encode_node_identity(nodeid),
                "stepIndex": step_idx,
                "keyword": str(getattr(step, "keyword", "") or getattr(step, "type", "") or "").strip()[:64],
                "stepText": step_text,
                "stepLine": int(step_line) if isinstance(step_line, int) and step_line > 0 else None,
                **_step_origin_fields(feature, scenario, step),
                "status": "failed",
                "durationSec": duration_sec,
                "timingSource": "framework" if duration_sec is not None else "unavailable",
                "implFile": impl_file,
                "implLine": impl_line,
                "implName": impl_name,
                "error": _extract_exception_payload(exception),
            },
        )

    @_optional_hookimpl
    def pytest_bdd_step_func_lookup_error(
        self, request: Any, feature: Any, scenario: Any, step: Any, exception: Any
    ) -> None:
        nodeid = str(getattr(getattr(request, "node", None), "nodeid", "") or "")
        idx = self._step_counters.get(nodeid, 0)
        self._step_counters[nodeid] = idx + 1
        step_line = getattr(step, "line_number", None)
        step_text, _ = _redact_text(getattr(step, "name", "") or "", MAX_STEP_TEXT_CHARS)
        self._emit(
            "bdd_step_missing",
            {
                **self._encode_node_identity(nodeid),
                "stepIndex": idx,
                "keyword": str(getattr(step, "keyword", "") or getattr(step, "type", "") or "").strip()[:64],
                "stepText": step_text,
                "stepLine": int(step_line) if isinstance(step_line, int) and step_line > 0 else None,
                **_step_origin_fields(feature, scenario, step),
                "durationSec": None,
                "timingSource": "unavailable",
                "error": _extract_exception_payload(exception),
            },
        )

    @_optional_hookimpl
    def pytest_bdd_after_scenario(self, request: Any, feature: Any, scenario: Any) -> None:
        nodeid = str(getattr(getattr(request, "node", None), "nodeid", "") or "")
        start = self._scenario_starts.pop(nodeid, None)
        self._step_counters.pop(nodeid, None)
        self._active_step_starts.pop(nodeid, None)
        if self._detail_compacted:
            return
        duration_sec = (
            _sanitize_duration(time.perf_counter() - start)
            if start is not None
            else None
        )
        raw_sc_name = getattr(scenario, "name", None)
        sc_name = _redact_text(raw_sc_name, MAX_LABEL_CHARS)[0] if raw_sc_name is not None else None
        self._emit(
            "bdd_scenario_end",
            {
                **self._encode_node_identity(nodeid),
                "scenarioName": sc_name,
                "durationSec": duration_sec,
                "timingSource": "framework" if duration_sec is not None else "unavailable",
            },
        )

    # ------------------------------------------------------------------
    # Authoritative pytest phase reports (`setup`, `call`, `teardown`)
    # ------------------------------------------------------------------

    def pytest_runtest_logreport(self, report: Any) -> None:
        when = str(getattr(report, "when", "") or "")
        if when not in ("setup", "call", "teardown"):
            return
        nodeid = str(getattr(report, "nodeid", "") or "")
        outcome = str(getattr(report, "outcome", "") or "")
        if outcome not in ("passed", "failed", "skipped"):
            return

        is_bdd = nodeid in self._bdd_nodeids
        is_ordinary = (nodeid in self._ordinary_nodeids) and not is_bdd
        is_first_ordinary_report: Optional[bool] = None
        if is_ordinary:
            if nodeid in self._ordinary_unexecuted:
                self._ordinary_unexecuted.remove(nodeid)
                self._ordinary_executed_count += 1
                is_first_ordinary_report = True
            else:
                is_first_ordinary_report = False
        duration_sec = _sanitize_duration(getattr(report, "duration", None))

        has_wasxfail = hasattr(report, "wasxfail")
        wasxfail_val: Optional[str] = None
        if has_wasxfail:
            raw_xf = getattr(report, "wasxfail", "")
            wasxfail_val, _ = _redact_text(raw_xf, MAX_MESSAGE_CHARS)

        error_payload = _extract_report_error(report) if outcome == "failed" else None
        skip_reason = _extract_skip_reason(report) if outcome == "skipped" else None

        strict_xpass = False
        if outcome == "failed" and when == "call":
            if has_wasxfail or (
                error_payload is not None and "[XPASS(strict)]" in str(error_payload.get("message", ""))
            ):
                strict_xpass = True

        data: Dict[str, Any] = {
            **self._encode_node_identity(nodeid),
            "when": when,
            "outcome": outcome,
            "durationSec": duration_sec,
            "isBdd": is_bdd,
            "isOrdinary": is_ordinary,
        }
        if is_first_ordinary_report is not None:
            data["isFirstOrdinaryReport"] = is_first_ordinary_report
        if has_wasxfail:
            data["wasxfail"] = wasxfail_val if wasxfail_val is not None else ""
        if strict_xpass:
            data["strictXpass"] = True
        if skip_reason is not None:
            data["skipReason"] = skip_reason
        if error_payload is not None:
            data["error"] = error_payload

        self._emit("phase_report", data)
        if when == "teardown":
            self._scenario_starts.pop(nodeid, None)
            self._step_counters.pop(nodeid, None)
            self._active_step_starts.pop(nodeid, None)

    def pytest_sessionfinish(self, session: Any, exitstatus: Any) -> None:
        try:
            exit_code = int(exitstatus)
        except Exception:
            exit_code = 1
        self._session_finished = True
        self._emit(
            "session_finish",
            {
                "exitStatus": exit_code,
                "bddItemCount": len(self._bdd_nodeids),
                "ordinaryItemCount": len(self._ordinary_nodeids),
                "ordinaryCollectedCount": len(self._ordinary_nodeids),
                "ordinaryExecutedCount": self._ordinary_executed_count,
                "collectionErrorCount": self._collection_error_count,
                "emittedEventCount": self._seq,
            },
        )
        self._close_channel()

    def pytest_unconfigure(self, config: Any) -> None:
        if not self._session_finished and self._fh is not None:
            self._emit(
                "session_finish",
                {
                    "exitStatus": 2 if self._collection_error_count > 0 else 1,
                    "bddItemCount": len(self._bdd_nodeids),
                    "ordinaryItemCount": len(self._ordinary_nodeids),
                    "ordinaryCollectedCount": len(self._ordinary_nodeids),
                    "ordinaryExecutedCount": self._ordinary_executed_count,
                    "collectionErrorCount": self._collection_error_count,
                    "emittedEventCount": self._seq,
                    "uncleanShutdown": True,
                },
            )
        self._close_channel()


def pytest_configure(config: Any) -> None:
    events_path = os.environ.get(EVENTS_ENV_VAR, "").strip()
    if not events_path:
        return
    channel_nonce = os.environ.get(CHANNEL_NONCE_ENV_VAR, "").strip() or None
    plugin = _GherkinPowerToolsPytestReporter(events_path, channel_nonce=channel_nonce)
    config.pluginmanager.register(plugin, name="gherkin_powertools_pytest_bdd_reporter")
    plugin.pytest_configure(config)
