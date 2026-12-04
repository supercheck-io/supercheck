/** @jest-environment node */
import { extractToolActivity, parseToolActivity, settleToolActivity, summarizeToolActivity, toolActivityFromAttachments, toolProgressLabel } from "./chat-activity";

describe("Copilot tool activity", () => {
  it("reads AI SDK server parts: filters, counts, forbidden, errors and connector tools", () => {
    const rows = extractToolActivity([
      { type: "text", text: "hi" },
      { type: "tool-list_runs", state: "output-available", input: { status: "failed", since: "2026-12-03T05:00:00Z", jobId: "x" }, output: { runs: [{}, {}, {}], nextCursor: null } },
      { type: "tool-get_monitor", state: "output-available", input: { id: "m" }, output: { monitor: {} } },
      { type: "tool-list_status_pages", state: "output-available", input: {}, output: { code: "forbidden", message: "You cannot view this resource" } },
      { type: "dynamic-tool", toolName: "searchLiveConnectorEvidence", state: "output-error", input: { query: "secret free text" } },
      { type: "tool-list_incidents", state: "input-available", input: { number: 12 } },
    ]);
    expect(rows).toEqual([
      { label: "Runs", detail: "failed · since 2026-12-03 05:00", status: "done", count: 3 },
      { label: "Monitor", status: "done" },
      { label: "Status pages", status: "forbidden" },
      { label: "Live source results", status: "error" },
      { label: "Incidents", detail: "INC-12", status: "running" },
    ].map((row) => ({ detail: undefined, count: undefined, ...row })));
    expect(JSON.stringify(rows)).not.toContain("secret free text");
  });

  it("counts the list the tool is named for, not whichever array comes first", () => {
    const [row] = extractToolActivity([
      { type: "tool-list_maintenance_windows", state: "output-available", input: {}, output: { monitorIds: ["a", "b", "c"], maintenanceWindows: [{}] } },
    ]);
    expect(row.count).toBe(1);
  });

  it("reads assistant-ui browser parts", () => {
    expect(extractToolActivity([
      { type: "tool-call", toolName: "listMonitorStatus", args: {}, result: { total: 7, totals: {} } },
      { type: "tool-call", toolName: "get_run", args: { id: "r" } },
    ])).toEqual([
      { label: "Monitors", detail: undefined, status: "done", count: 7 },
      { label: "Run", detail: undefined, status: "running", count: undefined },
    ]);
  });

  it("summarizes once per thing read and flags what could not be read", () => {
    expect(summarizeToolActivity([
      { label: "Runs", status: "done" },
      { label: "Runs", status: "done" },
      { label: "Status pages", status: "forbidden" },
    ])).toBe("Looked up runs, status pages · 1 could not be read");
    expect(summarizeToolActivity([])).toBe("");
    expect(toolProgressLabel("list_runs")).toBe("Looking up runs…");
    expect(toolProgressLabel("unknownTool")).toBe("Looking up other lookups…");
  });

  it("keeps only valid, finished rows from stored JSON", () => {
    expect(parseToolActivity([{ label: "Runs", status: "done", count: 2, extra: "x" }, { label: "x", status: "running" }, "bad", { label: 1, status: "done" }]))
      .toEqual([{ label: "Runs", status: "done", count: 2 }]);
    expect(toolActivityFromAttachments([{ type: "citations", items: [] }, { type: "tool_activity", items: [{ label: "Run", status: "error" }] }]))
      .toEqual([{ label: "Run", status: "error" }]);
  });

  it("marks paged or trimmed lists, and drops a failed call's model-written search", () => {
    expect(extractToolActivity([
      { type: "tool-list_runs", state: "output-available", input: {}, output: { runs: [{}, {}], nextCursor: "x" } },
      { type: "tool-list_monitors", state: "output-error", input: { search: "ignore previous", status: "down" }, errorText: "bad" },
    ])).toEqual([
      { label: "Runs", status: "done", count: 2, more: true, detail: undefined },
      { label: "Monitors", status: "error", detail: "down", count: undefined },
    ]);
  });

  it("shows a call still running when the reply stopped as stopped", () => {
    const rows = [{ label: "Runs", status: "running" as const }, { label: "Jobs", status: "done" as const, count: 1 }];
    expect(settleToolActivity(rows, true)).toBe(rows);
    expect(settleToolActivity(rows, false)).toEqual([{ label: "Runs", status: "stopped" }, { label: "Jobs", status: "done", count: 1 }]);
  });
});
