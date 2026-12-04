/** @jest-environment node */
import { actionIdsFromAttachments, extractActionIds, parseActionIds } from "./chat-action-ids";

const a = "0190e2a4-0000-7000-8000-000000000001";
const b = "0190e2a4-0000-7000-8000-000000000002";

describe("chat action ids", () => {
  it("reads proposals from both part shapes and ignores other tools and failed proposals", () => {
    expect(extractActionIds([
      { type: "tool-propose_acknowledge_incident", state: "output-available", output: { actionId: a } },
      { type: "tool-call", toolName: "propose_end_maintenance_window", result: { actionId: b } },
      { type: "tool-list_runs", output: { actionId: "0190e2a4-0000-7000-8000-000000000003" } },
      { type: "tool-call", toolName: "propose_resolve_incident", result: { code: "forbidden", message: "no" } },
      { type: "text", text: a },
    ])).toEqual([a, b]);
  });

  it("keeps only unique uuids, at most five", () => {
    const many = Array.from({ length: 7 }, (_, i) => `0190e2a4-0000-7000-8000-00000000001${i}`);
    expect(parseActionIds([a, a, "not-an-id", 5, ...many])).toEqual([a, ...many.slice(0, 4)]);
    expect(parseActionIds("x")).toEqual([]);
  });

  it("reads the saved attachment", () => {
    expect(actionIdsFromAttachments([{ type: "citations", items: [] }, { type: "copilot_actions", ids: [b] }])).toEqual([b]);
    expect(actionIdsFromAttachments(null)).toEqual([]);
  });
});
