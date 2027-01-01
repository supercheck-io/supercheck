import type { SreIncidentTimelineRefs } from "@/actions/sre-incident-lifecycle";
import { PAGING_SERVICE_NAMES } from "@/lib/notification-providers/constants";

export const HOLD_EXPIRED_REASON = "Checks were paused or in maintenance for too long.";

type Channel = { providerId?: unknown; type?: unknown; ok?: unknown };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const NAMED_CHANNELS = 3;

const listText = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? null));

/** Who a reminder or escalation reached: channel names when known (else counts), never addresses. */
function reachedText(data: Record<string, unknown>, refs?: Pick<SreIncidentTimelineRefs, "providers"> & Partial<Pick<SreIncidentTimelineRefs, "users">>) {
  const seen = new Set<string>();
  // A channel listed twice counts once.
  const reached = Array.isArray(data.channels)
    ? (data.channels as Channel[]).filter((channel) => {
        if (channel?.ok !== true) return false;
        if (typeof channel.providerId !== "string") return true;
        if (seen.has(channel.providerId)) return false;
        seen.add(channel.providerId);
        return true;
      })
    : [];
  // Own keys only, so an id such as "constructor" never resolves to an Object.prototype member.
  const nameOf = (id: unknown) => (refs && typeof id === "string" && Object.hasOwn(refs.providers, id) ? refs.providers[id] : null);
  // Quote a name that contains a comma so the list still reads as separate channels.
  const names = reached.flatMap((channel) => {
    const name = nameOf(channel.providerId);
    return name ? [name.includes(",") ? `"${name}"` : name] : [];
  });
  // A deleted channel has no name; it still counts towards "and N more".
  const more = reached.length - Math.min(names.length, NAMED_CHANNELS);
  const channels = names.length
    ? [...names.slice(0, NAMED_CHANNELS), ...(more > 0 ? [`${more} more`] : [])]
    : reached.length > 0
      ? [plural(reached.length, "channel")]
      : [];
  const emailed = typeof data.emailed === "number" ? data.emailed : 0;
  return listText([...channels, ...(emailed > 0 ? [`${emailed} ${emailed === 1 ? "person" : "people"} by email`] : [])]);
}

/** Title and body for an incident timeline `notification` event (reminder, escalation, failed page). */
export function describeNotificationEvent(
  data: Record<string, unknown>,
  refs?: Pick<SreIncidentTimelineRefs, "providers"> & Partial<Pick<SreIncidentTimelineRefs, "users">>,
): { title: string; body: string | null; warning: boolean } {
  // Given up after repeated failed sends: say so, rather than "sent" or "target removed".
  if (data.failed === true && (data.kind === "reminder" || data.kind === "escalation")) {
    const attempts = typeof data.attempts === "number" ? data.attempts : undefined;
    const what = data.kind === "reminder" ? `Reminder ${typeof data.n === "number" ? data.n : 1}` : "Escalation";
    return {
      title: `${what} could not be delivered`,
      body: `No channel confirmed it${attempts ? ` in ${attempts} attempts` : ""}; it was given up. Check the channels on the Notifications page.`,
      warning: true,
    };
  }
  if (data.kind === "reminder") {
    const n = typeof data.n === "number" ? data.n : 1;
    const of = typeof data.of === "number" ? data.of : n;
    const reached = reachedText(data, refs);
    return { title: `Reminder ${n} of ${of} sent`, body: reached ? `Sent to ${reached}` : "Nobody could be reached", warning: !reached };
  }
  if (data.kind === "escalation") {
    const reached = reachedText(data, refs);
    return data.reached === 0 || !reached
      ? { title: "Escalation not sent", body: "The escalation target was removed or could not be reached", warning: true }
      : { title: "Escalated", body: `Sent to ${reached}`, warning: false };
  }
  if (data.kind === "page_failed") {
    const vendor = (typeof data.preset === "string" && PAGING_SERVICE_NAMES[data.preset]) || "Paging service";
    const status = typeof data.status === "number" ? ` (HTTP ${data.status})` : "";
    const fallback =
      data.fallback === "policy_channels"
        ? "The incident was sent to the project's incident channels instead."
        : data.fallback === "admins"
          ? "Project owners and admins were emailed instead."
          : null;
    const key = data.terminal === true ? "Check the integration key." : null;
    return { title: `${vendor} page failed${status}`, body: [key, fallback].filter(Boolean).join(" ") || null, warning: true };
  }
  if (data.kind === "on_call") {
    const who = (typeof data.assigneeUserId === "string" && refs?.users?.[data.assigneeUserId]) || reachedText({ channels: Array.isArray(data.channels) ? data.channels.map((channel: Channel) => ({ ...channel, ok: true })) : [] }, refs);
    const emailed = typeof data.emailed === "number" ? data.emailed : 0;
    switch (data.state) {
      case "paged": return { title: `Paged ${who || "the on-call person"}`, body: `Step ${data.step}${data.again === true ? ". The incident opened again." : ""}`, warning: false };
      case "told_quietly": return { title: `Told ${who || "the on-call person"} without an alarm`, body: "It is failing again soon after they acknowledged it. It rings if it stays open.", warning: false };
      case "nobody": return { title: `Step ${data.step} reached nobody`, body: who ? `${who} cannot be paged for this project.` : "Nobody was on call.", warning: true };
      case "failed": return { title: `Page to ${who || "the on-call person"} could not be sent`, body: data.retrying === true ? "Supercheck keeps trying." : null, warning: true };
      case "call_failed": return { title: `${who || "The on-call person"} could not be called`, body: "The app alert and the email are not affected.", warning: true };
      case "escalated_now": return { title: "Moved to the next escalation step", body: null, warning: false };
      case "passed": return { title: `Page passed to ${who || "someone else"}`, body: null, warning: false };
      case "asked": return { title: `Asked ${who || "the person who acknowledged"} "Still working on this?"`, body: "Without an answer, paging starts again.", warning: false };
      case "paging_again": return { title: "Paging starts again", body: data.reason === "no_answer" ? `${who || "The person who acknowledged"} did not answer.` : `${who || "The person who acknowledged"} can no longer be paged for this project.`, warning: true };
      case "paging_held": return { title: "Paging paused", body: "Checks are paused or in maintenance.", warning: false };
      case "hold_expired": return { title: "Paging stopped", body: HOLD_EXPIRED_REASON, warning: false };
      // One person is on call: paging goes on with them.
      case "admins_told": return { title: "Nobody has acknowledged yet", body: emailed ? `Paging goes on. Emailing ${plural(emailed, "project admin")}.` : "Paging goes on. No project admin could be emailed.", warning: true };
      case "exhausted": return { title: "Nobody acknowledged the pages", body: emailed ? `Every step was tried. Emailing ${plural(emailed, "project admin")}.` : "Every step was tried, and no project admin could be emailed.", warning: true };
    }
  }
  if (data.kind === "fallback") {
    const reached = reachedText(data, refs);
    return { title: "Sent to incident channels", body: `The alert reached none of the check's own channels, so the incident went to ${reached ?? "the project's incident channels"}.`, warning: false };
  }
  if (data.kind === "delivery") {
    const reached = reachedText(data, refs);
    return { title: "Channels notified", body: reached ? `Sent to ${reached}` : null, warning: false };
  }
  return { title: "Notification", body: null, warning: false };
}
