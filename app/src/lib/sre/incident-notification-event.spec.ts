import { describeNotificationEvent } from "./incident-notification-event";

describe("describeNotificationEvent", () => {
  it("describes a plain delivery to the incident channels", () => {
    expect(describeNotificationEvent({ kind: "delivery", channels: [{ providerId: "p", type: "slack", ok: true }] })).toEqual({ title: "Channels notified", body: "Sent to 1 channel", warning: false });
  });

  it("names reminders with counts, never addresses", () => {
    expect(describeNotificationEvent({ kind: "reminder", n: 2, of: 3, channels: [{ providerId: "p", type: "slack", ok: true }, { providerId: "q", type: "email", ok: false }], emailed: 1 })).toEqual({
      title: "Reminder 2 of 3 sent",
      body: "Sent to 1 channel and 1 person by email",
      warning: false,
    });
    expect(describeNotificationEvent({ kind: "reminder", channels: [], emailed: 2 }).body).toBe("Sent to 2 people by email");
    expect(describeNotificationEvent({ kind: "reminder", n: 1, of: 1, channels: [], emailed: 0 })).toMatchObject({ body: "Nobody could be reached", warning: true });
  });

  it("names escalations and a removed target", () => {
    expect(describeNotificationEvent({ kind: "escalation", channels: [{ ok: true }, { ok: true }], emailed: 0, reached: 2 })).toEqual({ title: "Escalated", body: "Sent to 2 channels", warning: false });
    expect(describeNotificationEvent({ kind: "escalation", reached: 0, channels: [], emailed: 0 })).toMatchObject({ title: "Escalation not sent", warning: true });
  });

  it("names reached channels from refs, at most three, then \"and N more\"", () => {
    const providers = { p1: "#ops-alerts", p2: "On-call", p3: "Pager", p4: "Ops email", p5: "Status" };
    const channels = (...ids: string[]) => ids.map((providerId) => ({ providerId, type: "slack", ok: true }));
    expect(describeNotificationEvent({ kind: "reminder", n: 2, of: 3, channels: [...channels("p1"), { providerId: "p2", ok: false }], emailed: 0 }, { providers })).toEqual({
      title: "Reminder 2 of 3 sent",
      body: "Sent to #ops-alerts",
      warning: false,
    });
    expect(describeNotificationEvent({ kind: "escalation", channels: channels("p1", "p2"), emailed: 1, reached: 3 }, { providers }).body).toBe("Sent to #ops-alerts, On-call and 1 person by email");
    expect(describeNotificationEvent({ kind: "escalation", channels: channels("p1", "p2", "p3", "p4", "p5"), emailed: 0, reached: 5 }, { providers }).body).toBe(
      "Sent to #ops-alerts, On-call, Pager and 2 more",
    );
    // A deleted channel has no name but still counts; with no names at all, fall back to counts.
    expect(describeNotificationEvent({ kind: "reminder", channels: channels("p1", "gone"), emailed: 2 }, { providers }).body).toBe("Sent to #ops-alerts, 1 more and 2 people by email");
    expect(describeNotificationEvent({ kind: "reminder", channels: channels("gone", "also-gone"), emailed: 0 }, { providers }).body).toBe("Sent to 2 channels");
    expect(describeNotificationEvent({ kind: "reminder", channels: channels("p1"), emailed: 0 }).body).toBe("Sent to 1 channel");
  });

  it("ignores inherited keys, lists a repeated channel once, and quotes names with commas", () => {
    const providers = { p1: "#ops", p2: "Ops, EU" };
    const channel = (providerId: string) => ({ providerId, type: "slack", ok: true });
    expect(describeNotificationEvent({ kind: "reminder", channels: [channel("constructor"), channel("__proto__")], emailed: 0 }, { providers }).body).toBe("Sent to 2 channels");
    expect(describeNotificationEvent({ kind: "reminder", channels: [channel("p1"), channel("p1")], emailed: 0 }, { providers }).body).toBe("Sent to #ops");
    expect(describeNotificationEvent({ kind: "escalation", channels: [channel("p1"), channel("p1")], emailed: 0, reached: 2 }).body).toBe("Sent to 1 channel");
    expect(describeNotificationEvent({ kind: "reminder", channels: [channel("p2"), channel("p1")], emailed: 0 }, { providers }).body).toBe('Sent to "Ops, EU" and #ops');
    // Non-string ids are never de-duplicated.
    expect(describeNotificationEvent({ kind: "reminder", channels: [{ providerId: 1, ok: true }, { providerId: 1, ok: true }], emailed: 0 }, { providers }).body).toBe("Sent to 2 channels");
  });

  it("names a failed page with the vendor, status and fallback", () => {
    expect(describeNotificationEvent({ kind: "page_failed", preset: "pagerduty", status: 503, fallback: "policy_channels" })).toEqual({
      title: "PagerDuty page failed (HTTP 503)",
      body: "The incident was sent to the project's incident channels instead.",
      warning: true,
    });
    expect(describeNotificationEvent({ kind: "page_failed", preset: "pagerduty", status: 401, terminal: true, fallback: "admins" }).body).toBe(
      "Check the integration key. Project owners and admins were emailed instead.",
    );
    expect(describeNotificationEvent({ kind: "page_failed", preset: "unknown", fallback: "none" })).toEqual({ title: "Paging service page failed", body: null, warning: true });
    expect(describeNotificationEvent({ kind: "other" })).toEqual({ title: "Notification", body: null, warning: false });
    expect(describeNotificationEvent({ kind: "fallback", channels: [{ providerId: "p1", ok: true }] }, { providers: { p1: "#ops" } })).toEqual({
      title: "Sent to incident channels",
      body: "The alert reached none of the check's own channels, so the incident went to #ops.",
      warning: false,
    });
  });
});

it("reports a given-up reminder or escalation as undelivered, not sent or removed", () => {
  expect(describeNotificationEvent({ kind: "reminder", n: 2, of: 3, failed: true, attempts: 5, reached: 0 })).toEqual({
    title: "Reminder 2 could not be delivered",
    body: "No channel confirmed it in 5 attempts; it was given up. Check the channels on the Notifications page.",
    warning: true,
  });
  expect(describeNotificationEvent({ kind: "escalation", failed: true, reached: 0 }).title).toBe("Escalation could not be delivered");
});

describe("on-call events", () => {
  const refs = { providers: { c1: "Ops chat" }, users: { u1: "Sam" } };
  it.each([
    [{ state: "paged", step: 2, assigneeUserId: "u1" }, "Paged Sam", "Step 2", false],
    [{ state: "paged", step: 1, channels: [{ providerId: "c1" }] }, "Paged Ops chat", "Step 1", false],
    [{ state: "paged", step: 1, assigneeUserId: "gone" }, "Paged the on-call person", "Step 1", false],
    [{ state: "nobody", step: 1 }, "Step 1 reached nobody", "Nobody was on call.", true],
    [{ state: "nobody", step: 1, assigneeUserId: "u1" }, "Step 1 reached nobody", "Sam cannot be paged for this project.", true],
    [{ state: "call_failed", assigneeUserId: "u1" }, "Sam could not be called", "The app alert and the email are not affected.", true],
    [{ state: "failed", retrying: false, assigneeUserId: "u1" }, "Page to Sam could not be sent", null, true],
    [{ state: "failed", retrying: true, assigneeUserId: "u1" }, "Page to Sam could not be sent", "Supercheck keeps trying.", true],
    [{ state: "escalated_now" }, "Moved to the next escalation step", null, false],
    [{ state: "passed", assigneeUserId: "u1" }, "Page passed to Sam", null, false],
    [{ state: "told_quietly" }, "Told the on-call person without an alarm", "It is failing again soon after they acknowledged it. It rings if it stays open.", false],
    [{ state: "paged", step: 1, again: true }, "Paged the on-call person", "Step 1. The incident opened again.", false],
    [{ state: "asked", assigneeUserId: "u1" }, 'Asked Sam "Still working on this?"', "Without an answer, paging starts again.", false],
    [{ state: "paging_again", reason: "no_answer", assigneeUserId: "u1" }, "Paging starts again", "Sam did not answer.", true],
    [{ state: "paging_again" }, "Paging starts again", "The person who acknowledged can no longer be paged for this project.", true],
    [{ state: "paging_held" }, "Paging paused", "Checks are paused or in maintenance.", false],
    [{ state: "hold_expired" }, "Paging stopped", "Checks were paused or in maintenance for too long.", false],
    [{ state: "admins_told", emailed: 2 }, "Nobody has acknowledged yet", "Paging goes on. Emailing 2 project admins.", true],
    [{ state: "admins_told", emailed: 0 }, "Nobody has acknowledged yet", "Paging goes on. No project admin could be emailed.", true],
    [{ state: "exhausted", emailed: 2 }, "Nobody acknowledged the pages", "Every step was tried. Emailing 2 project admins.", true],
    [{ state: "exhausted", emailed: 0 }, "Nobody acknowledged the pages", "Every step was tried, and no project admin could be emailed.", true],
  ])("%j", (data, title, body, warning) => {
    expect(describeNotificationEvent({ kind: "on_call", ...data }, refs)).toEqual({ title, body, warning });
  });
});
