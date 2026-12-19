import json
import os
import sys
import inspect
import traceback
from behave.formatter.base import Formatter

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
                self._events_fp = open(events_file, "a", encoding="utf-8")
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
                v = getattr(ctx, k, None)
                try:
                    snapshot[k] = str(v)
                except Exception:
                    snapshot[k] = "<unserializable>"
            return snapshot if snapshot else None
        except Exception:
            return None
