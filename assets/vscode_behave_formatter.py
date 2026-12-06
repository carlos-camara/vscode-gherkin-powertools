import json
import os
import sys
import inspect
from behave.formatter.base import Formatter

class VSCodeFormatter(Formatter):
    name = "vscode"
    description = "Emits NDJSON events for VS Code Test Explorer"

    def __init__(self, stream_opener, config):
        super(VSCodeFormatter, self).__init__(stream_opener, config)
        self._step_queue = []
        self._scenario_executed_step = False
        self._events_fp = None
        events_file = os.environ.get("VSCODE_BEHAVE_EVENTS_FILE")
        if events_file:
            try:
                self._events_fp = open(events_file, "a", encoding="utf-8")
            except OSError:
                self._events_fp = None

    def step(self, step):
        self._step_queue.append(step)

    def _finalize_current_scenario(self):
        if getattr(self, 'current_scenario', None):
            if self._scenario_executed_step and self._step_queue:
                for remaining_step in self._step_queue:
                    status_obj = getattr(remaining_step, 'status', 'skipped')
                    status_name = status_obj.name if hasattr(status_obj, 'name') else str(status_obj)
                    if status_name in ('untested', 'skipped'):
                        status_name = 'skipped'
                    self._emit("step", {
                        "name": getattr(remaining_step, 'name', ''),
                        "line": getattr(remaining_step, 'line', None),
                        "status": status_name,
                        "duration": 0
                    })

            error_msg = getattr(self.current_scenario, "error_message", None)
            if error_msg:
                error_msg = error_msg.strip()
            self._emit("scenario_result", {
                "line": self.current_scenario.line,
                "status": self.current_scenario.status.name if hasattr(self.current_scenario.status, 'name') else str(self.current_scenario.status),
                "error_message": error_msg,
                "context_snapshot": getattr(self, 'last_context_snapshot', None)
            })
            self.current_scenario = None
        self._step_queue = []
        self._scenario_executed_step = False

    def feature(self, feature):
        self._finalize_current_scenario()
        self._emit("feature", {
            "name": feature.name,
            "filename": feature.filename,
            "line": feature.line
        })

    def scenario(self, scenario):
        self._finalize_current_scenario()
        self.current_scenario = scenario
        self.scenario_context = None
        self.last_context_snapshot = None
        self._emit("scenario", {
            "name": scenario.name,
            "filename": scenario.filename,
            "line": scenario.line
        })

    def match(self, match):
        self._scenario_executed_step = True
        if self._step_queue:
            current_step = self._step_queue[0]
            self._emit("step_start", {
                "name": current_step.name,
                "line": current_step.line
            })

    def result(self, step):
        self._scenario_executed_step = True
        if self._step_queue:
            self._step_queue.pop(0)

        if not getattr(self, 'scenario_context', None):
            self.scenario_context = self._get_context_from_stack()

        self.last_context_snapshot = self._build_context_snapshot()

        data = {
            "name": step.name,
            "line": getattr(step, 'line', None),
            "status": step.status.name if hasattr(step.status, 'name') else str(step.status),
            "duration": getattr(step, 'duration', 0)
        }
        
        if data["status"] in ["failed", "error", "hook_error", "undefined"]:
            if getattr(step, "location", None):
                import os
                filename = getattr(step.location, "filename", None)
                if filename:
                    data["error_file"] = os.path.abspath(filename)
                data["error_line"] = getattr(step.location, "line", None)
            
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
