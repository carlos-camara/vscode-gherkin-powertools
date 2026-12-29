# Triage Failures, Output & Capability Limits

Use the **Failures** tab and **Output** drawer to diagnose broken scenarios quickly while staying clear about what your execution adapter supports.

---

## Failures & Bounded Output

- **Similar Failure Groups:** Related failures are grouped automatically with contextual **Runtime Errors** and **Process Errors** filters so you can inspect shared causes, step trails, assertion details, and clickable stack trace frames.
- **Safe Bounded Output Drawer:** Search complete run output or selected scenario output without persisting sensitive logs to disk. When a run hits process or parser errors, the **Process Error** state links directly to **View Output**, **Diagnose Workspace**, and **Execution Settings**.

---

## Partial or Unsupported Framework Capabilities

The Execution Inspector consumes normalized framework-independent execution events and declares explicit adapter capabilities:

- **Limited telemetry:** If an adapter reports scenario status without step timings, row-level granularity, execution logs, or debugging, the sidebar displays **Capabilities: Limited** and the Inspector disables or explains unsupported actions cleanly instead of fabricating durations or crashing.
- **Before your first run:** Opening the Inspector before running tests displays an explicit **No Executions Recorded Yet** state with working **Open Testing View** and **Diagnose Workspace** shortcuts rather than a blank panel.
