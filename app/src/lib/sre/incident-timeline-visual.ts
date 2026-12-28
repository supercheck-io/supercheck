import { describeNotificationEvent } from "@/lib/sre/incident-notification-event";

/** Names, not components: the web page and the phone app each draw them with their own icon set. */
export type TimelineIcon =
  | "activity" | "arrows" | "bell" | "check" | "dot" | "heart" | "message" | "pencil" | "reopen" | "siren" | "sparkles" | "user-check" | "warning";
export type TimelineTone = "amber" | "blue" | "emerald" | "rose" | "slate" | "violet";
export type TimelineVisual = { icon: TimelineIcon; tone: TimelineTone };
type TimelineEvent = { eventType: string; eventData: Record<string, unknown> | null };

const STATE_VISUAL: Record<string, TimelineVisual> = {
  acknowledged: { icon: "user-check", tone: "amber" },
  still_on_it: { icon: "user-check", tone: "amber" },
  resolved: { icon: "check", tone: "emerald" },
  recovered: { icon: "heart", tone: "emerald" },
  source_recovered: { icon: "heart", tone: "slate" },
  reopened: { icon: "reopen", tone: "rose" },
  failure_returned: { icon: "reopen", tone: "rose" },
  assigned: { icon: "arrows", tone: "slate" },
  commander_changed: { icon: "arrows", tone: "slate" },
  alert_correlated: { icon: "bell", tone: "amber" },
  incident_updated: { icon: "pencil", tone: "slate" },
  manual_incident_created: { icon: "siren", tone: "rose" },
  resources_affected: { icon: "activity", tone: "slate" },
  status_page_post_failed: { icon: "warning", tone: "rose" },
  paging_suppressed_maintenance: { icon: "bell", tone: "slate" },
  created_from_alert_history: { icon: "siren", tone: "rose" },
  created_from_background_alert_triage: { icon: "siren", tone: "rose" },
  triage_failed: { icon: "warning", tone: "rose" },
  triage_skipped: { icon: "warning", tone: "amber" },
};

/** Icon and colour for a timeline row, so the kind of event reads before its text. */
export function timelineVisual(event: TimelineEvent): TimelineVisual {
  const data = event.eventData ?? {};
  if (event.eventType === "comment") return { icon: "message", tone: "blue" };
  if (event.eventType === "ai_finding") {
    return typeof data.type === "string" && data.type.endsWith("_failed") ? { icon: "warning", tone: "rose" } : { icon: "sparkles", tone: "violet" };
  }
  if (event.eventType === "notification") {
    return describeNotificationEvent(data).warning ? { icon: "warning", tone: "amber" } : { icon: "bell", tone: "slate" };
  }
  // Own keys only: the state is stored text.
  if (event.eventType === "state_change" && typeof data.state === "string" && Object.hasOwn(STATE_VISUAL, data.state)) return STATE_VISUAL[data.state]!;
  return { icon: "dot", tone: "slate" };
}

const FAILED = new Set(["failed", "call_failed"]);
/** Automatic steps that repeat. What a person did, the question to them, and how paging ended stay lines of their own. */
const REPEATED = new Set(["paged", "told_quietly", ...FAILED, "nobody"]);
const GROUP_FROM = 3;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Neighbouring paging lines, joined under one title, so one outage does not fill the timeline. The title counts what
 * was sent and what was not. It never says that nobody was reached: only failed calls and emails are noted here, and an
 * app alert to the same person may have arrived. Returns the group of each event that is in one.
 */
export function pagingGroups(events: Array<TimelineEvent & { id: string; actorUserId: string | null }>): Map<string, { id: string; title: string }> {
  const groups = new Map<string, { id: string; title: string }>();
  let run: Array<{ id: string; state: string; data: Record<string, unknown> }> = [];
  const close = () => {
    if (run.length >= GROUP_FROM) {
      const paged = run.filter(({ state }) => state === "paged").map(({ data }) => data);
      const people = new Set(paged.map((data) => data.assigneeUserId).filter(Boolean)).size;
      const channels = new Set(paged.flatMap((data) => (Array.isArray(data.channels) ? data.channels : [])).map((channel) => channel?.providerId)).size;
      const sentTo = [people && count(people, "person", "people"), channels && count(channels, "channel", "channels")].filter(Boolean).join(" and ");
      const quiet = new Set(run.filter(({ state }) => state === "told_quietly").map(({ data, id }) => data.assigneeUserId ?? id)).size;
      const failed = run.filter(({ state }) => FAILED.has(state)).length;
      const nobody = run.filter(({ state }) => state === "nobody").length;
      const title = [
        sentTo && `paged ${sentTo}`,
        quiet && `told ${count(quiet, "person", "people")} without an alarm`,
        failed && `${count(failed, "message or call", "messages or calls")} could not be sent`,
        nobody && `${count(nobody, "step", "steps")} had no one to page`,
      ].filter(Boolean).join(", ");
      // The oldest line names the group, so it stays the same group while newer ones join it.
      const group = { id: run.at(-1)!.id, title: title.charAt(0).toUpperCase() + title.slice(1) };
      for (const { id } of run) groups.set(id, group);
    }
    run = [];
  };
  for (const { id, eventType, eventData, actorUserId } of events) {
    const state = eventData?.state;
    if (eventType === "notification" && !actorUserId && eventData?.kind === "on_call" && typeof state === "string" && REPEATED.has(state)) run.push({ id, state, data: eventData });
    else close();
  }
  close();
  return groups;
}
