import json
import os
import re
import sys
import inspect
import traceback
from behave.formatter.base import Formatter

_MAX_CONTEXT_VALUE_CHARS = 512
_SENSITIVE_CONTEXT_KEY_RE = re.compile(
    r"(?:password|passwd|passphrase|secret|api[\s_-]?key|access[\s_-]?key|auth[\s_-]?key|private[\s_-]?key|credential|authorization|cookie|bearer|jwt|vsce[\s_-]?pat|ovsx[\s_-]?pat|(?:^|[\s_.-])(?:pwd|pat)(?:$|[\s_.-])|(?:^|[\s_.-]|auth|access|refresh|session|csrf|xsrf|bearer|oauth|api|client|user|service|secret)[\s_-]?token(?:$|[\s_.-]))",
    re.IGNORECASE,
)
_NON_SENSITIVE_TOKEN_METRIC_RE = re.compile(
    r"(?:^(?:max|min|num|total|input|output|prompt|completion)[\s_-]?tokens?$|token[\s_-]?(?:count|limit|len|length|size|budget)$)",
    re.IGNORECASE,
)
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


def _is_sensitive_context_key(key):
    normalized = str(key or "").strip()
    if not normalized or _NON_SENSITIVE_TOKEN_METRIC_RE.search(normalized):
        return False
    return bool(_SENSITIVE_CONTEXT_KEY_RE.search(normalized))


def _redact_text(value, max_chars=_MAX_CONTEXT_VALUE_CHARS):
    cleaned = str(value)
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
    if max_chars and len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars] + "... [truncated]"
    return cleaned


def _open_events_file_no_symlink(target_path):
    if os.path.islink(target_path):
        raise OSError("Refusing to write Behave events to a symbolic link.")
    flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    if nofollow:
        flags |= nofollow
    fd = os.open(target_path, flags, 0o600)
    return os.fdopen(fd, "a", encoding="utf-8")

class VSCodeFormatter(Formatter):
    name = "vscode"
    description = "Emits NDJSON events for VS Code Test Explorer"

    def __init__(self, stream_opener, config):
        super(VSCodeFormatter, self).__init__(stream_opener, config)
        self._step_queue = []
        self._scenario_executed_step = False
        self._active_step_impl = None
        self._current_feature = None
        self._current_rule = None
        self._feature_bg_step_keys = set()
        self._rule_bg_step_keys = set()
        self._scenario_bg_step_keys = set()
        self._events_fp = None
        events_file = os.environ.get("VSCODE_BEHAVE_EVENTS_FILE")
        if events_file:
            try:
                self._events_fp = _open_events_file_no_symlink(events_file)
            except OSError:
                self._events_fp = None
        try:
            import behave as _behave_pkg
            fw_ver = getattr(_behave_pkg, "__version__", None)
            if isinstance(fw_ver, str) and fw_ver.strip():
                self._emit("runner_meta", {"framework_version": fw_ver.strip()})
        except Exception:
            pass

    def step(self, step):
        self._step_queue.append(step)

    def _step_origin_info(self, step):
        step_line = getattr(step, 'line', None)
        step_name = getattr(step, 'name', '')
        key = (step_line, step_name)
        if key in self._rule_bg_step_keys or (step_line is not None and (step_line, None) in self._rule_bg_step_keys):
            return "rule_background", True
        if key in self._feature_bg_step_keys or (step_line is not None and (step_line, None) in self._feature_bg_step_keys):
            return "feature_background", True
        if key in self._scenario_bg_step_keys:
            return "feature_background", True
        return "scenario", False

    def _collect_bg_keys(self, background_obj):
        keys = set()
        bg_steps = getattr(background_obj, 'steps', None) if background_obj is not None else None
        if bg_steps:
            for st in bg_steps:
                st_line = getattr(st, 'line', None)
                st_name = getattr(st, 'name', '')
                keys.add((st_line, st_name))
                if st_line is not None:
                    keys.add((st_line, None))
        return keys

    def _finalize_current_scenario(self):
        if getattr(self, 'current_scenario', None):
            if self._scenario_executed_step and self._step_queue:
                for remaining_step in self._step_queue:
                    status_obj = getattr(remaining_step, 'status', 'untested')
                    status_name = status_obj.name if hasattr(status_obj, 'name') else str(status_obj)
                    if status_name == 'untested':
                        status_name = 'not_executed'
                    origin, is_bg = self._step_origin_info(remaining_step)
                    self._emit("step", {
                        "keyword": getattr(remaining_step, 'keyword', '').strip(),
                        "name": getattr(remaining_step, 'name', ''),
                        "line": getattr(remaining_step, 'line', None),
                        "status": status_name,
                        "duration": 0,
                        "origin": origin,
                        "is_background": is_bg
                    })

            error_msg = getattr(self.current_scenario, "error_message", None)
            if error_msg:
                error_msg = error_msg.strip()
            skip_reason = getattr(self.current_scenario, "skip_reason", None)
            if skip_reason:
                skip_reason = str(skip_reason).strip()
            self._emit("scenario_result", {
                "line": self.current_scenario.line,
                "status": self.current_scenario.status.name if hasattr(self.current_scenario.status, 'name') else str(self.current_scenario.status),
                "error_message": error_msg,
                "skip_reason": skip_reason,
                "context_snapshot": getattr(self, 'last_context_snapshot', None)
            })
            self.current_scenario = None
        self._step_queue = []
        self._scenario_executed_step = False
        self._active_step_impl = None

    def feature(self, feature):
        self._finalize_current_scenario()
        self._current_feature = feature
        self._current_rule = None
        self._feature_bg_step_keys = self._collect_bg_keys(getattr(feature, "background", None))
        self._rule_bg_step_keys = set()
        filename = getattr(feature, "filename", None)
        self._emit("feature", {
            "name": feature.name,
            "filename": os.path.abspath(filename) if filename else None,
            "line": feature.line
        })

    def rule(self, rule):
        self._finalize_current_scenario()
        self._current_rule = rule
        self._rule_bg_step_keys = self._collect_bg_keys(getattr(rule, "background", None))

    def scenario(self, scenario):
        self._finalize_current_scenario()
        self.current_scenario = scenario
        self.scenario_context = None
        self.last_context_snapshot = None
        sc_rule = getattr(scenario, "rule", None)
        if sc_rule is not None:
            self._rule_bg_step_keys = self._collect_bg_keys(getattr(sc_rule, "background", None))
        elif getattr(scenario, "parent", None) is self._current_feature:
            self._rule_bg_step_keys = set()
        sc_bg_steps = getattr(scenario, "background_steps", None) or []
        self._scenario_bg_step_keys = set(
            (getattr(st, 'line', None), getattr(st, 'name', '')) for st in sc_bg_steps
        )
        filename = getattr(scenario, "filename", None)
        self._emit("scenario", {
            "name": scenario.name,
            "filename": os.path.abspath(filename) if filename else None,
            "line": scenario.line
        })

    def match(self, match):
        self._scenario_executed_step = True
        self._active_step_impl = self._extract_match_location(match)
        if self._step_queue:
            current_step = self._step_queue[0]
            origin, is_bg = self._step_origin_info(current_step)
            payload = {
                "keyword": getattr(current_step, 'keyword', '').strip(),
                "name": current_step.name,
                "line": current_step.line,
                "origin": origin,
                "is_background": is_bg
            }
            if self._active_step_impl:
                payload["impl_file"], payload["impl_line"], impl_name, impl_pattern = self._active_step_impl
                if impl_name:
                    payload["impl_name"] = impl_name
                if impl_pattern:
                    payload["impl_pattern"] = impl_pattern
            self._emit("step_start", payload)

    def _extract_match_location(self, match):
        try:
            if not match:
                return None
            func = getattr(match, "func", None)
            impl_name = None
            if func is not None:
                impl_name = getattr(func, "__qualname__", None) or getattr(func, "__name__", None)
            impl_pattern = getattr(match, "pattern", None)
            if not impl_pattern:
                definition = getattr(match, "definition", None)
                impl_pattern = getattr(definition, "pattern", None) if definition else None
            if impl_pattern is not None:
                impl_pattern = str(impl_pattern).strip() or None

            loc = getattr(match, "location", None)
            filename = getattr(loc, "filename", None) if loc else None
            line = getattr(loc, "line", None) if loc else None
            if filename and not str(filename).startswith("<"):
                return (
                    os.path.abspath(str(filename)),
                    int(line) if isinstance(line, int) and line > 0 else 1,
                    impl_name,
                    impl_pattern,
                )
            if func is not None:
                src_file = inspect.getsourcefile(func)
                if src_file and not str(src_file).startswith("<"):
                    _, start_line = inspect.getsourcelines(func)
                    return (
                        os.path.abspath(str(src_file)),
                        int(start_line) if start_line and start_line > 0 else 1,
                        impl_name,
                        impl_pattern,
                    )
        except Exception:
            pass
        return None

    def result(self, step):
        self._scenario_executed_step = True
        if self._step_queue:
            self._step_queue.pop(0)

        if not getattr(self, 'scenario_context', None):
            self.scenario_context = self._get_context_from_stack()

        self.last_context_snapshot = self._build_context_snapshot()

        origin, is_bg = self._step_origin_info(step)
        data = {
            "keyword": getattr(step, 'keyword', '').strip(),
            "name": step.name,
            "line": getattr(step, 'line', None),
            "status": step.status.name if hasattr(step.status, 'name') else str(step.status),
            "duration": getattr(step, 'duration', 0),
            "origin": origin,
            "is_background": is_bg
        }
        if self._active_step_impl:
            data["impl_file"], data["impl_line"], impl_name, impl_pattern = self._active_step_impl
            if impl_name:
                data["impl_name"] = impl_name
            if impl_pattern:
                data["impl_pattern"] = impl_pattern
        self._active_step_impl = None
        
        if data["status"] in ["failed", "error", "hook_error", "undefined"]:
            if getattr(step, "location", None):
                filename = getattr(step.location, "filename", None)
                if filename:
                    data["error_file"] = os.path.abspath(filename)
                data["error_line"] = getattr(step.location, "line", None)

            exc = getattr(step, "exception", None)
            if exc is not None:
                data["exception_type"] = type(exc).__name__
                tb = getattr(step, "exc_traceback", None)
                if tb is not None:
                    try:
                        data["stack_trace"] = "".join(traceback.format_exception(type(exc), exc, tb)).strip()
                    except Exception:
                        pass
            
            error_msg = getattr(step, "error_message", None)
            if error_msg:
                data["error_message"] = f"Step: {step.name}\n{error_msg.strip()}"
            elif data["status"] == "undefined":
                data["error_message"] = f"Step is undefined: {step.name}"

        self._emit("step", data)

    def eof(self):
        self._finalize_current_scenario()
        self._emit("eof", {})

    def close(self):
        if getattr(self, '_events_fp', None):
            try:
                self._events_fp.flush()
                self._events_fp.close()
            except OSError:
                pass
            self._events_fp = None
        super(VSCodeFormatter, self).close()

    def _emit(self, event, data):
        payload = json.dumps({"event": event, "data": data})
        if getattr(self, '_events_fp', None):
            try:
                self._events_fp.write(f"{payload}\n")
                self._events_fp.flush()
                return
            except OSError:
                pass
        sys.stdout.write(f"\n##VSCODE_BEHAVE_EVENT:{payload}\n")
        sys.stdout.flush()

    def _get_context_from_stack(self):
        try:
            for frame_info in inspect.stack():
                frame = frame_info.frame
                if 'runner' in frame.f_locals:
                    runner = frame.f_locals['runner']
                    if hasattr(runner, 'context'):
                        return runner.context
        except Exception:
            pass
        return None

    def _build_context_snapshot(self):
        try:
            ctx = getattr(self, 'scenario_context', None)
            if not ctx:
                return None
            
            snapshot = {}
            ignore_keys = {'feature', 'scenario', 'tags', 'active_outline', 'aborted', 'failed', 'text', 'table', 'stdout_capture', 'stderr_capture', 'log_capture', 'exc_traceback', 'execute_steps', 'FAIL_ON_CLEANUP_ERRORS', 'LAYER_NAMES', 'config', 'cleanup_errors', 'fail_on_cleanup_errors'}
            
            keys = set()
            if hasattr(ctx, '_root') and isinstance(ctx._root, dict):
                keys.update(ctx._root.keys())
            if hasattr(ctx, '_origin') and isinstance(ctx._origin, dict):
                keys.update(ctx._origin.keys())
            if hasattr(ctx, '_stack') and isinstance(ctx._stack, list):
                for layer in ctx._stack:
                    if isinstance(layer, dict):
                        keys.update(layer.keys())

            for k in keys:
                if k.startswith('_') or k in ignore_keys or k.startswith('@'):
                    continue
                if _is_sensitive_context_key(k):
                    snapshot[k] = "<redacted>"
                    continue
                v = getattr(ctx, k, None)
                try:
                    snapshot[k] = _redact_text(str(v), _MAX_CONTEXT_VALUE_CHARS)
                except Exception:
                    snapshot[k] = "<unserializable>"
            return snapshot if snapshot else None
        except Exception:
            return None
