/** @jest-environment node */
import { pagingGroups, timelineVisual } from "./incident-timeline-visual";

const page = (id: string, state: string, person?: string, extra: { actorUserId?: string } = {}) => ({
  id, eventType: "notification", actorUserId: extra.actorUserId ?? null, eventData: { kind: "on_call", state, ...(person ? { assigneeUserId: person } : {}) },
});

it("names an icon for each kind of event, and a dot for one it does not know", () => {
  const icon = (eventType: string, eventData: Record<string, unknown> | null) => timelineVisual({ eventType, eventData });
  expect(icon("comment", {})).toEqual({ icon: "message", tone: "blue" });
  expect(icon("ai_finding", { type: "sre_investigation" })).toEqual({ icon: "sparkles", tone: "violet" });
  expect(icon("ai_finding", { type: "sre_investigation_failed" })).toEqual({ icon: "warning", tone: "rose" });
  expect(icon("state_change", { state: "acknowledged" })).toEqual({ icon: "user-check", tone: "amber" });
  expect(icon("notification", { kind: "on_call", state: "failed" })).toEqual({ icon: "warning", tone: "amber" });
  expect(icon("notification", { kind: "on_call", state: "paged" })).toEqual({ icon: "bell", tone: "slate" });
  for (const state of ["something_new", "constructor"]) expect(icon("state_change", { state })).toEqual({ icon: "dot", tone: "slate" });
  expect(icon("tool_call", null)).toEqual({ icon: "dot", tone: "slate" });
});

it("joins neighbouring paging lines and counts people once", () => {
  const events = [page("6", "failed", "a"), page("5", "paged", "a"), page("4", "call_failed", "b"), page("3", "paged", "b"), page("2", "nobody"), page("1", "paged", "a")];
  const groups = pagingGroups(events);
  expect([...groups.keys()]).toEqual(["6", "5", "4", "3", "2", "1"]);
  expect(new Set(groups.values()).size).toBe(1);
  expect(groups.get("6")).toEqual({ id: "1", title: "Paged 2 people, 2 messages or calls could not be sent, 1 step had no one to page" });
});

it("never says that nobody was reached when only failures are noted", () => {
  const title = pagingGroups([page("3", "failed", "a"), page("2", "failed", "b"), page("1", "failed", "a")]).get("1")!.title;
  expect(title).toBe("3 messages or calls could not be sent");
});

it("breaks a group at what a person did and keeps the end of paging outside it", () => {
  const comment = { id: "c", eventType: "comment", actorUserId: "u", eventData: { text: "hi" } };
  const groups = pagingGroups([
    page("x", "exhausted"), page("9", "paged", "a"), page("8", "paged", "b"), page("7", "paged", "c"),
    comment, page("6", "paged", "a"), page("5", "paged", "b"), page("p", "passed", "b", { actorUserId: "u" }), page("4", "paged", "a"),
  ]);
  expect([...groups.keys()]).toEqual(["9", "8", "7"]);
  expect(groups.get("9")!.title).toBe("Paged 3 people");
});

it("counts channels as channels, and people told without an alarm apart", () => {
  const event = (id: string, eventData: Record<string, unknown>) => ({ id, eventType: "notification", actorUserId: null, eventData: { kind: "on_call", ...eventData } });
  const chat = (id: string, providerId: string) => event(id, { state: "paged", channels: [{ providerId }] });
  expect(pagingGroups([chat("3", "slack"), chat("2", "slack"), chat("1", "slack")]).get("1")!.title).toBe("Paged 1 channel");
  expect(pagingGroups([event("4", { state: "told_quietly", assigneeUserId: "a" }), chat("3", "slack"), chat("2", "teams"), event("1", { state: "paged", assigneeUserId: "a" })]).get("1")!.title)
    .toBe("Paged 1 person and 2 channels, told 1 person without an alarm");
});
