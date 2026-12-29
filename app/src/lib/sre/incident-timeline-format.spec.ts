import { describeTimelineEvent, parsePostmortemTimeline } from "./incident-timeline-format";

describe("describeTimelineEvent notification rows", () => {
  const event = { eventType: "notification", eventData: { kind: "escalation", channels: [{ providerId: "p1", type: "slack", ok: true }], emailed: 0, reached: 1 } };

  it("names the channel from refs and falls back to a count without them", () => {
    expect(describeTimelineEvent(event, { users: {}, alerts: {}, providers: { p1: "#ops-alerts" } })).toEqual({ title: "Escalated", body: "Sent to #ops-alerts" });
    expect(describeTimelineEvent(event)).toEqual({ title: "Escalated", body: "Sent to 1 channel" });
  });
});

describe("describeTimelineEvent notes", () => {
  it("tells a note posted to the status page from an internal one", () => {
    expect(describeTimelineEvent({ eventType: "comment", eventData: { text: "Checking logs" } })).toEqual({ title: "Note", body: "Checking logs" });
    const title = "Note · Posted to status page";
    expect(describeTimelineEvent({ eventType: "comment", eventData: { text: "We are on it", postedToStatusPage: true } })).toEqual({ title, body: "We are on it" });
    // A post-mortem draft line with that title keeps the note's icon.
    expect(parsePostmortemTimeline(`- 4 Sep 2026, 05:46 UTC: ${title}: We are on it`)?.[0]).toMatchObject({ title, detail: "We are on it", event: { eventType: "comment" } });
  });
});

describe("describeTimelineEvent system rows", () => {
  it("names a skipped AI triage with its reason", () => {
    const event = { eventType: "state_change", eventData: { state: "triage_skipped", reason: "daily_limit", comment: "Daily AI usage limit reached." } };
    expect(describeTimelineEvent(event)).toEqual({ title: "AI triage skipped", body: "Daily AI usage limit reached." });
  });

  it("shows a severity raised by an alert as an edit", () => {
    const event = { eventType: "state_change", eventData: { state: "incident_updated", previous: { severity: "sev2" }, current: { severity: "sev1" }, comment: "Severity raised by a more severe alert" } };
    expect(describeTimelineEvent(event)).toEqual({ title: "Incident updated", body: "Severity: SEV2 → SEV1" });
  });
});

describe("parsePostmortemTimeline", () => {
  it("reads draft lines as moments and maps known titles back to their events", () => {
    const moments = parsePostmortemTimeline(
      [
        "- 4 Sep 2026, 05:46 UTC: AI investigation: Latency rose after **deploy 42**.",
        "- 13 Sep 2026, 16:34 UTC: AI triage failed: model timeout",
        "",
        "- 7 Nov 2026, 05:00 UTC: Acknowledged",
        "* 7 Nov 2026, 05:01 UTC: **Incident created**: by hand",
        "- 7 Nov 2026, 05:02 UTC: Rolled back the canary",
      ].join("\n"),
    );
    expect(moments).toEqual([
      { date: "4 Sep 2026", time: "05:46", title: "AI investigation", detail: "Latency rose after **deploy 42**.", event: { eventType: "ai_finding", eventData: { type: "sre_investigation" } } },
      // The longer title wins over its prefix "AI triage".
      { date: "13 Sep 2026", time: "16:34", title: "AI triage failed", detail: "model timeout", event: { eventType: "state_change", eventData: { state: "triage_failed" } } },
      { date: "7 Nov 2026", time: "05:00", title: "Acknowledged", detail: "", event: { eventType: "state_change", eventData: { state: "acknowledged" } } },
      { date: "7 Nov 2026", time: "05:01", title: "Incident created", detail: "by hand", event: { eventType: "state_change", eventData: { state: "manual_incident_created" } } },
      // An unknown title is kept as plain text.
      { date: "7 Nov 2026", time: "05:02", title: null, detail: "Rolled back the canary", event: null },
    ]);
  });

  it("names an AI finding about the outage before a reopen, and reads that name back from a draft", () => {
    const title = "AI investigation (before reopening)";
    expect(describeTimelineEvent({ eventType: "ai_finding", eventData: { type: "sre_investigation", summary: "Old cause.", beforeReopen: true } })).toEqual({ title, body: "Old cause." });
    expect(parsePostmortemTimeline(`- 4 Sep 2026, 05:46 UTC: ${title}: Old cause.`)).toEqual([
      expect.objectContaining({ title, detail: "Old cause.", event: { eventType: "ai_finding", eventData: { type: "sre_investigation" } } }),
    ]);
  });

  it("returns null when any line has another shape, or there is nothing", () => {
    expect(parsePostmortemTimeline("- 4 Sep 2026, 05:46 UTC: Resolved\nThe team rolled back.")).toBeNull();
    expect(parsePostmortemTimeline("- yesterday around noon: Resolved")).toBeNull();
    expect(parsePostmortemTimeline("  \n ")).toBeNull();
    expect(parsePostmortemTimeline("- 6 Oct 2026, 14:58 UTC:   ")).toBeNull();
  });

  it("reads ISO timestamps with a dash separator and infers the icon from the sentence", () => {
    const moments = parsePostmortemTimeline(
      [
        "- 2026-10-26T23:49:24Z \u2014 Incident created from alert history.",
        "- 2026-10-26T23:57:24Z \u2014 Incident acknowledged.",
        "- 2026-11-06T09:31:08Z \u2014 An AI finding recorded the assessment as inconclusive.",
        "- 2026-11-06T09:31:15Z - Incident resolved; cause remained undetermined.",
        "- 2026-11-06 09:40 UTC: Rolled back the canary",
      ].join("\n"),
    );
    expect(moments?.map((m) => [m.date, m.time, m.event?.eventData])).toEqual([
      ["26 Oct 2026", "23:49", { state: "manual_incident_created" }],
      ["26 Oct 2026", "23:57", { state: "acknowledged" }],
      ["6 Nov 2026", "09:31", { type: "sre_investigation" }],
      ["6 Nov 2026", "09:31", { state: "resolved" }],
      ["6 Nov 2026", "09:40", undefined],
    ]);
    expect(moments?.[0]?.detail).toBe("Incident created from alert history.");
  });

  it.each([
    ["a zone offset", "- 2026-10-26T23:49:24+02:00 \u2014 Resolved"],
    ["a negative offset", "- 2026-10-26T23:49:24-05:00 - Resolved"],
    ["fractional seconds with an offset", "- 2026-10-26T23:49:24.5+02:00: Resolved"],
    ["a named zone", "- 2026-10-26T23:49:24 CET \u2014 Resolved"],
    ["no zone at all", "- 2026-10-26 23:49 \u2014 Resolved"],
    ["an impossible day", "- 2026-02-31T10:00:00Z \u2014 Resolved"],
    ["an impossible time", "- 2026-10-26T25:99:00Z \u2014 Resolved"],
    ["an unknown month name", "- 6 Foo 2026, 14:58 UTC: Resolved"],
    ["a day past the month's end", "- 31 Apr 2026, 14:58 UTC: Resolved"],
  ])("shows the text as written for %s, never as UTC", (_name, line) => {
    expect(parsePostmortemTimeline(line)).toBeNull();
  });

  it("does not infer a reopened or created icon from incidental words", () => {
    const [returned, alert] = parsePostmortemTimeline(
      "- 2026-10-26T23:49:24Z \u2014 The service returned 500s\n- 2026-10-26T23:50:24Z \u2014 An alert triggered",
    )!;
    expect(returned!.event).toBeNull();
    expect(alert!.event?.eventData).toEqual({ state: "alert_correlated" });
  });

  it("accepts a UTC marker on a minute-precision ISO time", () => {
    expect(parsePostmortemTimeline("- 2026-11-06 09:40 UTC: Rolled back")?.[0]).toMatchObject({ date: "6 Nov 2026", time: "09:40" });
  });

  it("rejects an impossible month", () => {
    expect(parsePostmortemTimeline("- 2026-13-01T10:00:00Z \u2014 Resolved")).toBeNull();
  });
});
