/** @jest-environment node */

const selectQueue: unknown[][] = [];
const chains: Array<Record<string, jest.Mock>> = [];
function chain(result: unknown[]) {
  const node: Record<string, unknown> = {};
  chains.push(node as Record<string, jest.Mock>);
  for (const name of ["from", "where", "limit", "leftJoin", "innerJoin", "orderBy"]) node[name] = jest.fn(() => node);
  node.then = (resolve: (value: unknown[]) => unknown) => resolve(result);
  node.catch = () => node;
  return node;
}
const inserted: Array<Record<string, unknown>> = [];
jest.mock("@/utils/db", () => ({
  db: {
    select: jest.fn(() => chain(selectQueue.shift() ?? [])),
    insert: jest.fn(() => ({ values: (row: Record<string, unknown>) => { inserted.push(row); return Promise.resolve(); } })),
  },
}));

const redisSet = jest.fn();
const redisEval = jest.fn();
// Pass-through, so a test can see the bound of a time-scoped query.
const mockGte = jest.fn();
jest.mock("drizzle-orm", () => {
  const actual = jest.requireActual("drizzle-orm");
  return { ...actual, gte: (...args: unknown[]) => (mockGte(...args), actual.gte(...args)) };
});
const mockInMaintenance = jest.fn(async () => false);
jest.mock("@/lib/maintenance/predicate", () => ({ isMonitorInMaintenance: () => mockInMaintenance() }));
let redisStatus = "ready";
jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(async () => ({ get status() { return redisStatus; }, set: redisSet, eval: redisEval })),
}));
const sendEmailToMultiple = jest.fn().mockResolvedValue({ sentCount: 1, failedAddresses: [], errors: {} });
jest.mock("@/lib/email-service", () => ({ EmailService: { getInstance: () => ({ sendEmailToMultiple }) } }));
const fetchPublicEndpoint = jest.fn().mockResolvedValue({ ok: true });
jest.mock("@/lib/sre/connectors/pinned-fetch", () => ({
  fetchPublicEndpoint: (...args: unknown[]) => fetchPublicEndpoint(...args),
  fetchChannelWebhookEndpoint: (...args: unknown[]) => fetchPublicEndpoint(...args),
}));
jest.mock("@/lib/notification-providers/crypto", () => ({
  decryptNotificationProviderConfig: jest.fn((config: { envelope?: Record<string, unknown> }) => config.envelope ?? config),
}));
const renderIncidentUpdateEmail = jest.fn();
jest.mock("@/lib/email-renderer", () => ({ renderIncidentUpdateEmail: (...args: unknown[]) => renderIncidentUpdateEmail(...args) }));
const mockEnqueuePush = jest.fn();
jest.mock("@/lib/mobile/push-queue", () => ({ enqueueIncidentPush: (...args: unknown[]) => mockEnqueuePush(...args) }));
const mockWarn = jest.fn();
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ warn: (...a: unknown[]) => mockWarn(...a) }) }));

let mockAssignable = [{ id: "assignee" }, { id: "actor" }, { id: "commander" }, { id: "previous" }];
const mockIsAssignable = jest.fn(async (_org: string, _project: string, id: string) => mockAssignable.some((row) => row.id === id));
jest.mock("./incident-lifecycle", () => ({ isAssignableUser: (...a: [string, string, string]) => mockIsAssignable(...a) }));

const mockPolicy = jest.fn();
const mockPolicyProviders = jest.fn();
jest.mock("./notification-policy", () => ({
  isPagingWebhook: jest.requireActual("./notification-policy").isPagingWebhook,
  getNotificationPolicy: (...a: unknown[]) => mockPolicy(...a),
  listPolicyProviders: (...a: unknown[]) => mockPolicyProviders(...a),
}));
const mockWatchers = jest.fn();
const mockAdmins = jest.fn();
jest.mock("./incident-watchers", () => ({
  listWatchers: (...a: unknown[]) => mockWatchers(...a),
  listProjectAdmins: (...a: unknown[]) => mockAdmins(...a),
}));

const mockRunbooks = jest.fn();
jest.mock("./incident-runbooks", () => ({ listIncidentRunbooks: (...a: unknown[]) => mockRunbooks(...a) }));

import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { buildIncidentUrl, notifyIncidentEvent, type IncidentFallback } from "./incident-notifier";

const base = {
  organizationId: "org-1",
  projectId: "project-1",
  incidentId: "inc-1",
  event: "assigned" as const,
  actorUserId: "actor",
  assigneeUserId: "assignee",
};
const people = [
  { id: "assignee", name: "Ada", email: "ada@example.com" },
  { id: "actor", name: "Grace", email: "grace@example.com" },
];
const incident = { id: "inc-1", number: 7, title: "Checkout down", severity: "sev2", status: "triggered", assigneeUserId: "assignee", serviceName: "checkout-api" };

beforeEach(() => {
  jest.clearAllMocks();
  selectQueue.length = 0;
  inserted.length = 0;
  mockAssignable = [{ id: "assignee" }, { id: "actor" }, { id: "commander" }, { id: "previous" }];
  redisSet.mockResolvedValue("OK");
  mockPolicy.mockResolvedValue({ channelIds: [], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: null, autoInvestigateOnOpen: false });
  mockPolicyProviders.mockResolvedValue([]);
  mockWatchers.mockResolvedValue([]);
  mockAdmins.mockResolvedValue([]);
  mockRunbooks.mockResolvedValue([]);
  // Default: template fails, so the plain fallback email is what most tests check.
  renderIncidentUpdateEmail.mockRejectedValue(new Error("render unavailable"));
  process.env.NEXT_PUBLIC_APP_URL = "https://app.example.com/";
});

it("builds a link back to the incident page", () => {
  expect(buildIncidentUrl("inc-1")).toBe("https://app.example.com/incidents/inc-1");
});

it("sends nothing when the same incident event was already announced", async () => {
  redisSet.mockResolvedValue(null);
  await notifyIncidentEvent(base);
  expect(redisSet).toHaveBeenCalledWith(expect.stringContaining("inc-1:assigned"), expect.any(String), "EX", 600, "NX");
  expect(sendEmailToMultiple).not.toHaveBeenCalled();
  expect(fetchPublicEndpoint).not.toHaveBeenCalled();
});

it("emails the new assignee directly with a link, without raw evidence", async () => {
  selectQueue.push([incident], people, []);
  await notifyIncidentEvent({ ...base, detail: "Root cause: bad deploy" });
  expect(sendEmailToMultiple).toHaveBeenCalledTimes(1);
  const mail = sendEmailToMultiple.mock.calls[0][0];
  expect(mail.recipients).toEqual(["ada@example.com"]);
  expect(mail.text).toContain("https://app.example.com/incidents/inc-1");
  expect(mail.text).toContain("Incident #7 assigned");
  expect(mail.text).toContain("Owner: Ada");
  expect(mail.text).toContain("Updated by: Grace");
  expect(mail.subject).toBe("[SEV2] #7 Checkout down: Incident assigned to Ada");
});

it("redacts credentials in the incident title before it reaches email", async () => {
  selectQueue.push([{ ...incident, title: "Down https://user:hunter2@db.example.com sk_live_abcdefgh1234" }], people, []);
  await notifyIncidentEvent(base);
  const mail = sendEmailToMultiple.mock.calls[0][0];
  expect(mail.subject).not.toContain("hunter2");
  expect(mail.subject).not.toContain("sk_live_abcdefgh1234");
  expect(mail.text).not.toContain("hunter2");
});

it("renders the incident email template for direct email", async () => {
  renderIncidentUpdateEmail.mockResolvedValueOnce({ subject: "[SEV2] Incident assigned: #7 x", html: "<html>tpl</html>", text: "tpl" });
  selectQueue.push([incident], people, []);
  await notifyIncidentEvent({ ...base, detail: "Root cause: bad deploy" });
  expect(renderIncidentUpdateEmail).toHaveBeenCalledWith(
    expect.objectContaining({ event: "assigned", incidentNumber: 7, incidentUrl: "https://app.example.com/incidents/inc-1", detail: "Root cause: bad deploy", actorName: "Grace", assigneeName: "Ada" }),
  );
  expect(sendEmailToMultiple.mock.calls[0][0]).toEqual(
    expect.objectContaining({ recipients: ["ada@example.com"], subject: "[SEV2] Incident assigned: #7 x", html: "<html>tpl</html>" }),
  );
});

it("a created email explains the trigger alert (redacted), its service and the alert's time", async () => {
  renderIncidentUpdateEmail.mockResolvedValueOnce({ subject: "s", html: "h", text: "t" });
  const firedAt = new Date("2026-11-23T10:15:00Z");
  selectQueue.push(
    [{ ...incident, serviceName: null, triggerTitle: "Monitor Down - Checkout", triggerDescription: 'Monitor "Checkout" is down. GET https://user:hunter2@api.example.com failed', triggerFiredAt: firedAt, triggerServiceName: "Payments" }],
    people,
    [],
  );
  await notifyIncidentEvent({ ...base, event: "created", actorUserId: null });
  const props = renderIncidentUpdateEmail.mock.calls[0][0];
  expect(props.detail).toContain('Monitor "Checkout" is down.');
  expect(props.detail).not.toContain("hunter2");
  expect(props.serviceName).toBe("Payments");
  expect(props.occurredAt).toEqual(firedAt);
});

it("reads the trigger's text and time from the link snapshot first, not the shared alert row later failures update", async () => {
  selectQueue.push([incident], people, []);
  await notifyIncidentEvent({ ...base, event: "created", actorUserId: null });
  const { db } = jest.requireMock("@/utils/db") as { db: { select: jest.Mock } };
  const fields = db.select.mock.calls[0][0] as Record<string, unknown>;
  const dialect = new (jest.requireActual("drizzle-orm/pg-core").PgDialect)();
  for (const [key, snapshot] of [["triggerTitle", "alert_title"], ["triggerDescription", "alert_description"], ["triggerFiredAt", "alert_fired_at"]]) {
    const query = dialect.sqlToQuery(fields[key]).sql as string;
    expect(query).toMatch(new RegExp(`^coalesce\\("sre_incident_alerts"."${snapshot}", "sre_alert_events"`));
  }
});

it("uses the event time, not the render time, for other events", async () => {
  renderIncidentUpdateEmail.mockResolvedValueOnce({ subject: "s", html: "h", text: "t" });
  selectQueue.push([{ ...incident, triggerFiredAt: new Date("2020-01-01T00:00:00Z"), triggerDescription: "old alert" }], people, []);
  const before = Date.now();
  await notifyIncidentEvent(base);
  const props = renderIncidentUpdateEmail.mock.calls[0][0];
  expect(props.occurredAt.getTime()).toBeGreaterThanOrEqual(before);
  expect(props.detail).toBeUndefined();
});

it("names the trigger alert's service when the incident has no primary service", async () => {
  renderIncidentUpdateEmail.mockResolvedValueOnce({ subject: "s", html: "h", text: "t" });
  selectQueue.push([{ ...incident, serviceName: null, triggerServiceName: "Payments" }], people, []);
  await notifyIncidentEvent(base);
  expect(renderIncidentUpdateEmail.mock.calls[0][0].serviceName).toBe("Payments");
});

it("does not email the actor about their own assignment", async () => {
  selectQueue.push([incident], people, []);
  await notifyIncidentEvent({ ...base, assigneeUserId: "actor" });
  expect(sendEmailToMultiple).not.toHaveBeenCalled();
});

describe("participant emails", () => {
  const participants = [
    ...people,
    { id: "commander", name: "Lin", email: "lin@example.com" },
    { id: "previous", name: "Bo", email: "bo@example.com" },
  ];

  it("emails the owner and commander when someone else acknowledges", async () => {
    selectQueue.push([{ ...incident, commanderUserId: "commander" }], participants, []);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).toEqual(["ada@example.com", "lin@example.com"]);
  });

  it("tells the previous owner on a reassignment", async () => {
    selectQueue.push([incident], participants, []);
    await notifyIncidentEvent({ ...base, previousAssigneeUserId: "previous" });
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).toEqual(["ada@example.com", "bo@example.com"]);
  });

  it("skips people who can no longer act on the incident", async () => {
    mockAssignable = [{ id: "actor" }];
    selectQueue.push([incident], participants, []);
    await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
  });

  it("throttles automatic resolve emails like reopen, but not a person's resolve", async () => {
    redisSet.mockImplementation(async (key: string) => (key.includes("incident-email") ? null : "OK"));
    selectQueue.push([incident], participants, []);
    await notifyIncidentEvent({ ...base, event: "resolved", automatic: true, actorUserId: null, assigneeUserId: null });
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
    selectQueue.push([incident], participants, []);
    await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
    expect(sendEmailToMultiple).toHaveBeenCalledTimes(1);
  });

  it("releases the throttle claim when the email send fails, so the next event can still email", async () => {
    sendEmailToMultiple.mockResolvedValueOnce({ sentCount: 0, failedAddresses: ["ada@example.com"], errors: {} });
    selectQueue.push([incident], participants, []);
    await notifyIncidentEvent({ ...base, event: "reopened", actorUserId: null, assigneeUserId: null });
    expect(redisEval).toHaveBeenCalledWith(expect.stringContaining("get"), 1, "supercheck:sre:incident-email:inc-1:reopened:assignee", expect.any(String));
  });

  it("frees both claims when Redis goes away during the send, for the client to run once it is back", async () => {
    try {
      sendEmailToMultiple.mockImplementationOnce(async () => {
        redisStatus = "reconnecting";
        return { sentCount: 0, failedAddresses: ["ada@example.com"], errors: {} };
      });
      redisEval.mockReturnValueOnce(new Promise(() => {})).mockReturnValueOnce(new Promise(() => {}));
      selectQueue.push([incident], participants, []);
      await expect(notifyIncidentEvent({ ...base, event: "reopened", actorUserId: null, assigneeUserId: null })).resolves.toBe(false);
      await new Promise(setImmediate);
      expect(redisEval).toHaveBeenCalledWith(expect.stringContaining("get"), 1, "supercheck:sre:incident-email:inc-1:reopened:assignee", expect.any(String));
      expect(redisEval).toHaveBeenCalledTimes(2);
    } finally {
      redisStatus = "ready";
    }
  });

  it("still posts to channels when the participant lookup fails", async () => {
    mockIsAssignable.mockRejectedValueOnce(new Error("db down"));
    selectQueue.push(
      [incident],
      participants,
      [{ sourceType: "monitor", sourceId: "mon-1" }],
      [{ id: "p1", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } } }],
    );
    await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  });

  it("emails a participant about a flapping reopen at most once per window", async () => {
    redisSet.mockImplementation(async (key: string) => (key.includes("incident-email") ? null : "OK"));
    selectQueue.push([incident], participants, []);
    await notifyIncidentEvent({ ...base, event: "reopened", actorUserId: null, assigneeUserId: null });
    expect(redisSet).toHaveBeenCalledWith("supercheck:sre:incident-email:inc-1:reopened:assignee", expect.any(String), "EX", 600, "NX");
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
  });
});

it("posts to providers linked to the triggering monitor and skips invalid configs", async () => {
  selectQueue.push(
    [incident],
    people,
    [{ sourceType: "monitor", sourceId: "mon-1" }],
    [
      { id: "p1", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } } },
      { id: "p2", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "http://169.254.169.254/latest" } } },
    ],
  );
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  expect(decryptNotificationProviderConfig).toHaveBeenCalledWith(expect.anything(), "project-1");
  expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  const [url, init] = fetchPublicEndpoint.mock.calls[0];
  expect(url).toBe("https://hooks.slack.com/services/T/B/x");
  const body = JSON.parse(init.body);
  expect(body.text).toBe("Incident resolved by Grace: #7 Checkout down");
  expect(body.attachments[0]).toMatchObject({ title_link: "https://app.example.com/incidents/inc-1", footer: "Supercheck" });
  expect(body.attachments[0].fields).toEqual(expect.arrayContaining([{ title: "Owner", value: "Ada", short: true }]));
});

it("sends no provider messages for manual incidents (no trigger alert)", async () => {
  selectQueue.push([incident], people, []);
  await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
  expect(fetchPublicEndpoint).not.toHaveBeenCalled();
});

describe("chat payloads", () => {
  const source = [{ sourceType: "monitor", sourceId: "mon-1" }];
  const send = async (provider: Record<string, unknown>, title = "Checkout down") => {
    selectQueue.push([{ ...incident, title }], people, source, [{ id: "p1", projectId: "project-1", ...provider }]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    return JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body);
  };

  it("sends Teams an Adaptive Card with facts and an open button", async () => {
    const body = await send({ type: "teams", config: { envelope: { teamsWebhookUrl: "https://example.webhook.office.com/x" } } });
    const card = body.attachments[0];
    expect(card.contentType).toBe("application/vnd.microsoft.card.adaptive");
    expect(card.content.body[0].text).toBe("Incident acknowledged by Grace");
    expect(card.content.body[3].facts).toEqual(expect.arrayContaining([{ title: "Severity", value: "SEV2 High" }]));
    expect(card.content.actions[0]).toMatchObject({ type: "Action.OpenUrl", url: "https://app.example.com/incidents/inc-1" });
  });

  it("does not count a Teams 200 that reports a failed delivery as reached", async () => {
    fetchPublicEndpoint.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "Webhook message delivery failed with error: Microsoft Teams endpoint returned HTTP error 410",
    });
    selectQueue.push([incident], people, source, [{ id: "p1", projectId: "project-1", type: "teams", config: { envelope: { teamsWebhookUrl: "https://example.webhook.office.com/x" } } }]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    expect(mockWarn).toHaveBeenCalledWith(expect.objectContaining({ providerId: "p1", error: expect.stringContaining("did not accept") }), "Incident notification delivery failed");
  });

  it("counts a Teams 200 with a \"1\" body or a 202 with no body as reached", async () => {
    for (const [status, text] of [[200, "1"], [202, ""]] as const) {
      mockWarn.mockClear();
      fetchPublicEndpoint.mockResolvedValueOnce({ ok: true, status, headers: { get: () => null }, text: async () => text });
      selectQueue.push([incident], people, source, [{ id: "p1", projectId: "project-1", type: "teams", config: { envelope: { teamsWebhookUrl: "https://example.webhook.office.com/x" } } }]);
      await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
      expect(mockWarn).not.toHaveBeenCalledWith(expect.anything(), "Incident notification delivery failed");
    }
  });

  const channel = {
    slack: { type: "slack", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/x" } } },
    teams: { type: "teams", config: { envelope: { teamsWebhookUrl: "https://example.webhook.office.com/x" } } },
    discord: { type: "discord", config: { envelope: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } } },
    telegram: { type: "telegram", config: { envelope: { botToken: "1:abc", chatId: "2" } } },
    webhook: { type: "webhook", config: { envelope: { url: "https://example.com/hook" } } },
  };
  const links = [{ name: "Orders <!channel>", url: "https://wiki.example.com/a_(b)?x=1&y=2|z" }, { name: "Checkout", url: "https://wiki.example.com/c" }];

  it("links each check's runbook on every chat channel, escaped for that channel", async () => {
    mockRunbooks.mockResolvedValue(links);
    const slack = await send(channel.slack);
    expect(slack.attachments[1]).toMatchObject({ text: "<https://wiki.example.com/a_%28b%29?x=1&amp;y=2%7Cz|Open runbook: Orders &lt;!channel&gt;>\n<https://wiki.example.com/c|Open runbook: Checkout>", mrkdwn_in: ["text"] });
    fetchPublicEndpoint.mockClear();
    const teams = await send(channel.teams);
    expect(teams.attachments[0].content.actions.slice(1)).toEqual(links.map((link) => ({ type: "Action.OpenUrl", title: `Open runbook: ${link.name}`, url: link.url })));
    fetchPublicEndpoint.mockClear();
    const discord = await send(channel.discord);
    expect(discord.embeds[0].fields.at(-1)).toEqual({ name: "Runbook", value: "[Open runbook: Checkout](https://wiki.example.com/c)", inline: false });
    expect(discord.embeds[0].fields.at(-2).value).toContain("(https://wiki.example.com/a_%28b%29?x=1&y=2%7Cz)");
    fetchPublicEndpoint.mockClear();
    const telegram = await send(channel.telegram);
    expect(telegram.text).toContain(`\nOpen runbook: Checkout: ${links[1].url}`);
    fetchPublicEndpoint.mockClear();
    const webhook = await send(channel.webhook);
    expect(webhook.runbooks).toEqual(links);
  });

  it("keeps a single runbook link whole when Telegram clips a long message", async () => {
    mockRunbooks.mockResolvedValue([{ name: "Checkout", url: `https://wiki.example.com/${"a".repeat(400)}` }]);
    const body = await send(channel.telegram, "x".repeat(300));
    expect(body.text.length).toBeLessThanOrEqual(4096);
    expect(body.text).toMatch(/\nOpen runbook: https:\/\/wiki\.example\.com\/a{400}$/);
  });

  it("asks for no runbook once the incident is resolved", async () => {
    selectQueue.push([incident], people, source, []);
    await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
    expect(mockRunbooks).not.toHaveBeenCalled();
  });

  it("sends Discord an embed that cannot mention everyone", async () => {
    const body = await send({ type: "discord", config: { envelope: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } } }, "@everyone down");
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.embeds[0]).toMatchObject({ title: "#7 @everyone down", url: "https://app.example.com/incidents/inc-1", footer: { text: "Supercheck" } });
  });

  it("escapes markdown in Teams and Discord incident text", async () => {
    const title = "[click](https://evil.example) *bold*";
    const teams = await send({ type: "teams", config: { envelope: { teamsWebhookUrl: "https://example.webhook.office.com/x" } } }, title);
    expect(teams.attachments[0].content.body[1].text).toBe("#7 \\[click\\]\\(https://evil.example\\) \\*bold\\*");
    fetchPublicEndpoint.mockClear();
    selectQueue.length = 0;
    const discord = await send({ type: "discord", config: { envelope: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } } }, title);
    expect(discord.embeds[0].title).toBe("#7 \\[click\\]\\(https://evil.example\\) \\*bold\\*");
  });

  it("escapes line-leading # in the Discord description", async () => {
    selectQueue.push([incident], people, source, [{ id: "p1", projectId: "project-1", type: "discord", config: { envelope: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } } }]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null, detail: "# heading" });
    expect(JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body).embeds[0].description).toBe("\\# heading");
  });

  it("escapes Slack control sequences in incident text", async () => {
    const body = await send({ type: "slack", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } } }, "<!channel> down");
    expect(body.text).not.toContain("<!channel>");
    expect(body.attachments[0].title).toBe("#7 &lt;!channel&gt; down");
  });
});

it("still posts to channels when the assignee email fails", async () => {
  renderIncidentUpdateEmail.mockResolvedValueOnce({ subject: "s", html: "h", text: "t" });
  sendEmailToMultiple.mockResolvedValueOnce({ sentCount: 0, failedAddresses: ["ada@example.com"], errors: {} });
  selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1" }], [
    { id: "p1", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } } },
  ]);
  await notifyIncidentEvent({ ...base, event: "assigned" });
  expect(sendEmailToMultiple).toHaveBeenCalledTimes(1);
  expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
});

it("does not send an email channel's copy to someone who just got the same message directly", async () => {
  const team = [{ id: "assignee", name: "Ada", email: "ada@acme.io" }, people[1]];
  const channel = (emails: string) => [{ id: "p1", type: "email", projectId: "project-1", config: { envelope: { emails } } }];
  const sentTo = () => sendEmailToMultiple.mock.calls.map(([mail]) => mail.recipients);
  const source = [{ sourceType: "monitor", sourceId: "mon-1" }];
  selectQueue.push([incident], team, source, channel("Ada@acme.io, ops@acme.io"));
  await notifyIncidentEvent(base);
  expect(sentTo()).toEqual([["ada@acme.io"], ["ops@acme.io"]]);

  sendEmailToMultiple.mockClear();
  selectQueue.length = 0;
  selectQueue.push([incident], team, source, channel("ada@acme.io"));
  await notifyIncidentEvent(base);
  expect(sentTo()).toEqual([["ada@acme.io"]]);

  // Their own copy failed, so the channel's is the only one they can get.
  sendEmailToMultiple.mockClear();
  sendEmailToMultiple.mockResolvedValueOnce({ sentCount: 0, failedAddresses: ["ada@acme.io"], errors: {} });
  selectQueue.length = 0;
  selectQueue.push([incident], team, source, channel("ada@acme.io"));
  await notifyIncidentEvent(base);
  expect(sentTo()).toEqual([["ada@acme.io"], ["ada@acme.io"]]);
});

it("still posts to channels when the name lookup fails", async () => {
  selectQueue.push([incident]);
  const { db } = jest.requireMock("@/utils/db") as { db: { select: jest.Mock } };
  const failing = chain([]);
  failing.catch = (handler: (error: Error) => unknown) => Promise.resolve(handler(new Error("db down")));
  db.select.mockImplementationOnce(() => chain(selectQueue.shift() ?? [])).mockImplementationOnce(() => failing);
  selectQueue.push([{ sourceType: "monitor", sourceId: "mon-1" }], [
    { id: "p1", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } } },
  ]);
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body).text).toBe("Incident resolved: #7 Checkout down");
});

it("sends to a Telegram channel saved with white space around its token and chat ID", async () => {
  selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1" }], [
    { id: "p1", type: "telegram", projectId: "project-1", config: { envelope: { botToken: " 123:abc\n", chatId: " -100 " } } },
  ]);
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  expect(fetchPublicEndpoint.mock.calls[0][0]).toBe("https://api.telegram.org/bot123:abc/sendMessage");
  expect(JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body).chat_id).toBe("-100");
});

it("keeps the incident link when Telegram text is clipped", async () => {
  selectQueue.push([{ ...incident, title: "x".repeat(5000) }], people, [{ sourceType: "monitor", sourceId: "mon-1" }], [
    { id: "p1", type: "telegram", projectId: "project-1", config: { envelope: { botToken: "123:abc", chatId: "-100" } } },
  ]);
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  const { text } = JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body);
  expect(text.length).toBeLessThanOrEqual(4096);
  expect(text.endsWith("https://app.example.com/incidents/inc-1")).toBe(true);
});

it("never throws when delivery fails", async () => {
  fetchPublicEndpoint.mockRejectedValueOnce(new Error("boom"));
  selectQueue.push([incident], people, [{ sourceType: "job", sourceId: "job-1" }], [{ id: "p1", type: "discord", config: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } }]);
  await expect(notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null })).resolves.toBe(true);
  expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  expect(mockWarn).toHaveBeenCalledWith(expect.objectContaining({ error: "boom" }), "Incident notification delivery failed");
});

it("logs a delivery failure when the endpoint answers with a non-2xx status", async () => {
  fetchPublicEndpoint.mockResolvedValueOnce({ ok: false, status: 404 });
  selectQueue.push([incident], people, [{ sourceType: "job", sourceId: "job-1" }], [{ id: "p1", type: "discord", config: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } }]);
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  expect(mockWarn).toHaveBeenCalledWith(expect.objectContaining({ error: "HTTP 404" }), "Incident notification delivery failed");
});

describe("a channel that is busy for a moment", () => {
  const url = "https://discord.com/api/webhooks/1/x";
  const busy = { ok: false, status: 429, headers: new Headers({ "retry-after": "2" }) };
  const resolved = { ...base, event: "resolved" as const, assigneeUserId: null };
  const channels = (...hooks: string[]) => selectQueue.push([{ ...incident, assigneeUserId: null }], people, [{ sourceType: "job", sourceId: "job-1" }],
    hooks.map((discordWebhookUrl, i) => ({ id: `p${i}`, type: "discord", config: { discordWebhookUrl } })));
  const urls = () => fetchPublicEndpoint.mock.calls.map(([to]) => to);

  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    fetchPublicEndpoint.mockReset().mockResolvedValue({ ok: true });
  });

  it("gets the message after the wait it asked for, and the other channel gets it once", async () => {
    fetchPublicEndpoint.mockImplementationOnce(async () => busy);
    channels(url, `${url}2`);
    const result = notifyIncidentEvent(resolved);
    await jest.advanceTimersByTimeAsync(1_900);
    expect(urls()).toEqual([url, `${url}2`]);
    await jest.advanceTimersByTimeAsync(200);
    await expect(result).resolves.toBe(true);
    expect(urls()).toEqual([url, `${url}2`, url]);
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it("is given up after three tries, and a later event may try again", async () => {
    fetchPublicEndpoint.mockResolvedValue({ ok: false, status: 500 });
    channels(url);
    const result = notifyIncidentEvent(resolved);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toBe(false);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(3);
    expect(redisEval).toHaveBeenCalled();
  });

  it("never waits longer than ten seconds", async () => {
    fetchPublicEndpoint.mockResolvedValueOnce({ ...busy, headers: new Headers({ "retry-after": "3600" }) });
    channels(url);
    const result = notifyIncidentEvent(resolved);
    await jest.advanceTimersByTimeAsync(10_100);
    await expect(result).resolves.toBe(true);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(2);
  });

  it.each([["a refusal", async () => ({ ok: false, status: 400 })], ["a dropped connection, which may have taken the message", async () => { throw new Error("socket hang up"); }]])("is not tried again after %s", async (_why, answer) => {
    fetchPublicEndpoint.mockImplementation(answer);
    channels(url);
    const result = notifyIncidentEvent(resolved);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(result).resolves.toBe(false);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  });
});

it("never cuts an emoji in half in a message that is too long", async () => {
  const configs: [string, Record<string, string>][] = [
    ["slack", { webhookUrl: "https://hooks.slack.com/services/T/B/x" }],
    ["discord", { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" }],
    ["teams", { teamsWebhookUrl: "https://example.webhook.office.com/x" }],
    ["telegram", { botToken: "123:abc", chatId: "-100" }],
    ["webhook", { url: "https://hooks.example.com/x" }],
  ];
  // Both parities, so each limit falls inside an emoji once.
  for (const start of ["", "x"]) {
    selectQueue.push([{ ...incident, title: start + "\u{1F525}".repeat(4000) }], people, [{ sourceType: "monitor", sourceId: "mon-1" }],
      configs.map(([type, config]) => ({ id: type, type, projectId: "project-1", config })));
    await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null, detail: start + "\u{1F525}".repeat(400) });
  }
  const bodies = fetchPublicEndpoint.mock.calls.map(([, init]) => init.body as string);
  expect(bodies).toHaveLength(configs.length * 2);
  // JSON writes a lone half as an escape; a whole emoji is written as itself.
  expect(bodies.filter((body) => /\\ud[89a-f]/i.test(body))).toEqual([]);
  expect(sendEmailToMultiple.mock.calls.every(([mail]) => mail.subject.isWellFormed() && mail.text.isWellFormed())).toBe(true);
});

it("still sends when Redis accepts the connection but never answers", async () => {
  jest.useFakeTimers();
  try {
    redisSet.mockReturnValue(new Promise(() => {}));
    selectQueue.push([incident], people, []);
    const result = notifyIncidentEvent(base);
    await jest.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toBe(true);
    expect(sendEmailToMultiple).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it("a reopen email still goes out, and is released on failure, when Redis never answers", async () => {
  jest.useFakeTimers();
  try {
    redisSet.mockReturnValue(new Promise(() => {}));
    redisEval.mockReturnValue(new Promise(() => {}));
    sendEmailToMultiple.mockResolvedValueOnce({ sentCount: 0, failedAddresses: ["ada@example.com"], errors: {} });
    selectQueue.push([incident], people, []);
    const result = notifyIncidentEvent({ ...base, event: "reopened", automatic: true });
    await jest.advanceTimersByTimeAsync(20_000);
    await expect(result).resolves.toBe(false);
    expect(sendEmailToMultiple).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

it("fails open on dedupe when Redis is unavailable", async () => {
  redisSet.mockRejectedValue(new Error("redis down"));
  selectQueue.push([incident], people, []);
  await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null });
  expect(selectQueue).toHaveLength(0);
});

it("sends Telegram incident messages as plain text", async () => {
  selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1" }], [{ id: "p1", type: "telegram", projectId: "project-1", config: { envelope: { botToken: "123:abc", chatId: "-100" } } }]);
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  const [url, init] = fetchPublicEndpoint.mock.calls[0];
  expect(url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
  const body = JSON.parse(init.body);
  expect(body.chat_id).toBe("-100");
  expect(body.parse_mode).toBeUndefined();
  expect(body.text).toContain("https://app.example.com/incidents/inc-1");
});

it("skips webhooks that use a preset or body template but still sends plain webhooks", async () => {
  selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1" }], [
    { id: "w1", type: "webhook", projectId: "project-1", config: { envelope: { url: "https://example.com/a", bodyTemplate: "{\"x\":1}" } } },
    { id: "w2", type: "webhook", projectId: "project-1", config: { envelope: { url: "https://example.com/b", preset: "pagerduty" } } },
    { id: "w3", type: "webhook", projectId: "project-1", config: { envelope: { url: "https://example.com/c", preset: "custom" } } },
  ]);
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  expect(fetchPublicEndpoint.mock.calls[0][0]).toBe("https://example.com/c");
});

it("sends a plain webhook the fixed incident JSON with its custom headers", async () => {
  selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1" }], [
    { id: "w1", type: "webhook", projectId: "project-1", config: { envelope: { url: "https://example.com/hook", headers: { "X-Token": "t" } } } },
  ]);
  await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null });
  const [url, init] = fetchPublicEndpoint.mock.calls[0];
  expect(url).toBe("https://example.com/hook");
  expect(init.headers).toMatchObject({ "Content-Type": "application/json" });
  expect(JSON.parse(init.body)).toMatchObject({
    event: "incident.resolved",
    title: expect.any(String),
    url: "https://app.example.com/incidents/inc-1",
  });
});

describe("one message per event for alert-triggered incidents", () => {
  const provider = { id: "p1", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } } };
  const source = [{ sourceType: "monitor", sourceId: "mon-1" }];
  const run = (input: Record<string, unknown>, delivered: Array<{ status: string }> = [{ status: "sent" }]) => {
    selectQueue.push([incident], people, source);
    if (input.event === "resolved" && input.automatic) selectQueue.push([{ config: { enabled: true, alertOnRecovery: true } }], []);
    if (input.event === "created") selectQueue.push(delivered);
    selectQueue.push([provider]);
    return notifyIncidentEvent({ ...base, assigneeUserId: null, ...input } as never);
  };

  it.each([
    ["recovered", {}],
    ["reopened", { automatic: true }],
    ["resolved", { automatic: true }],
  ])("skips channel posts for %s %j", async (event, extra) => {
    await run({ event, ...extra });
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it.each([
    ["recovery alerts off", { enabled: true, alertOnRecovery: false }],
    ["alerts off", { enabled: false, alertOnRecovery: true }],
  ])("an automatic resolve posts to the monitor's channels when %s", async (_label, config) => {
    selectQueue.push([incident], people, source, [{ config }], [], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    expect(fetchPublicEndpoint.mock.calls.map(([url]) => url)).toEqual([expect.stringContaining("hooks.slack.com")]);
  });

  it("an automatic resolve of a job posts when alert on success is off, and not when it is on", async () => {
    const jobSource = [{ sourceType: "job", sourceId: "job-1" }];
    selectQueue.push([incident], people, jobSource, [{ config: { enabled: true, alertOnRecovery: true, alertOnSuccess: false } }], [], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
    fetchPublicEndpoint.mockClear();
    selectQueue.push([incident], people, jobSource, [{ config: { enabled: true, alertOnSuccess: true } }], [], [provider]);
    await notifyIncidentEvent({ ...base, incidentId: "inc-2", assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  const policyId = "018f0000-0000-7000-8000-0000000000f1";
  const policyChannel = { id: policyId, type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/policy" } } };
  const fallbackRow = [{ data: { kind: "fallback", channels: [{ providerId: policyId, type: "slack", ok: true }] } }];

  it("an automatic resolve reaches the channels that got the opening page as a fallback", async () => {
    mockPolicyProviders.mockResolvedValue([policyChannel]);
    selectQueue.push([incident], people, source, [{ config: { enabled: true, alertOnRecovery: false } }], fallbackRow, [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    expect(mockPolicyProviders).toHaveBeenCalledWith(base.organizationId, base.projectId, [policyId]);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(2);
  });

  it("with recovery alerts on, the resolve goes only to the recorded fallback channels", async () => {
    mockPolicyProviders.mockResolvedValue([policyChannel]);
    selectQueue.push([incident], people, source, [{ config: { enabled: true, alertOnRecovery: true } }], fallbackRow, [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    // The worker's recovery covers the monitor's own channel.
    expect(fetchPublicEndpoint.mock.calls.map(([url]) => url)).toEqual([expect.stringContaining("/policy")]);
  });

  it.each([
    ["acknowledged", {}],
    ["assigned", {}],
    ["ai_finding", { actorUserId: null }],
    ["resolved", {}],
    ["reopened", {}],
  ])("%s reaches the channels that got the opening page as a fallback", async (event, extra) => {
    mockGte.mockClear();
    mockPolicyProviders.mockResolvedValue([policyChannel]);
    // The monitor has no channels of its own. An earlier reopen must not hide the opening page.
    selectQueue.push([{ ...incident, reopenedAt: new Date("2026-12-16T10:00:00Z") }], people, source, [], fallbackRow);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event, ...extra } as never);
    expect(mockPolicyProviders).toHaveBeenCalledWith(base.organizationId, base.projectId, [policyId]);
    expect(fetchPublicEndpoint.mock.calls.map(([url]) => url)).toEqual([expect.stringContaining("/policy")]);
    expect(mockGte).not.toHaveBeenCalled();
  });

  it("records a manual reopen sent to fallback channels, so a later automatic resolve reaches them", async () => {
    mockPolicyProviders.mockResolvedValue([policyChannel]);
    selectQueue.push([incident], people, source, [provider], fallbackRow);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "reopened" } as never);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(2);
    // A delivery, not a "reached nobody" fallback: the monitor's own channel got this message.
    const eventData = { kind: "delivery", channels: [{ providerId: "p1", type: "slack", ok: true }, { providerId: policyId, type: "slack", ok: true, fallback: true }] };
    expect(inserted.map((row) => row.eventData)).toEqual([eventData]);

    // The resolve reads that row back: only the marked channel counts as a fallback.
    mockPolicyProviders.mockClear();
    selectQueue.push([incident], people, source, [{ config: { enabled: true, alertOnRecovery: true } }], [{ data: eventData }], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    expect(mockPolicyProviders.mock.calls.map((call) => call[2])).toEqual([[policyId]]);
  });

  it("looks up every channel told about earlier openings, more than one policy can hold", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `018f0000-0000-7000-8000-0000000001${String(i).padStart(2, "0")}`);
    mockPolicyProviders.mockResolvedValue([]);
    selectQueue.push([incident], people, source, [], ids.map((providerId) => ({ data: { kind: "fallback", channels: [{ providerId }] } })));
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved" } as never);
    expect(mockPolicyProviders.mock.calls.map((call) => call[2])).toEqual([ids.slice(0, 10), ids.slice(10)]);
  });

  it("reads only fallback rows since the last reopen", async () => {
    mockGte.mockClear();
    const reopenedAt = new Date("2026-12-16T10:00:00Z");
    selectQueue.push([{ ...incident, reopenedAt }], people, source, [{ config: { enabled: true, alertOnRecovery: true } }], [], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    expect(mockGte).toHaveBeenCalledWith(expect.anything(), reopenedAt);
    // Nothing recorded for this cycle and the worker covers the monitor's own channels: no post.
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("an automatic resolve during maintenance posts nothing, like the worker's muted recovery", async () => {
    mockInMaintenance.mockResolvedValueOnce(true);
    selectQueue.push([incident], people, source, [{ config: { enabled: true, alertOnRecovery: false } }], [], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "resolved", automatic: true, actorUserId: null } as never);
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("skips channel posts for created when the alert was delivered", async () => {
    await run({ event: "created" });
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("checks delivery of the triggering alert type only, not any alert for the source", async () => {
    chains.length = 0;
    selectQueue.push([incident], people, [{ ...source[0], dedupKey: "project-1:monitor:mon-1:monitor_failure" }], [], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "created" } as never);
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const params = chains
      .filter((node) => node.where.mock.calls.length)
      .map((node) => new PgDialect().sqlToQuery(node.where.mock.calls[0][0]).params)
      .find((p: unknown[]) => p.includes("monitor_failure"));
    expect(params).toBeDefined();
    expect(params).not.toContain("ssl_expiring");
  });

  it("bounds the delivery check by the incident's own trigger time when it has no alert row (INC-11)", async () => {
    chains.length = 0;
    const firedAt = new Date("2026-01-01T10:00:00.000Z");
    selectQueue.push([incident], people, [{ ...source[0], dedupKey: "project-1:monitor:mon-1:monitor_failure", firedAt }], [], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "created" } as never);
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const params = chains
      .filter((node) => node.where.mock.calls.length)
      .map((node) => new PgDialect().sqlToQuery(node.where.mock.calls[0][0]).params)
      .find((p: unknown[]) => p.includes("monitor_failure"));
    // Not "any delivery in the last 15 minutes": only rows sent since this incident's trigger fired.
    expect(params).toContainEqual(firedAt.toISOString());
  });

  it("bounds a reopen's delivery check by the reopening alert's fire time, not the later reopen time (INC-11)", async () => {
    chains.length = 0;
    const lastAlertAt = new Date("2026-01-01T10:00:00.000Z");
    const reopenedAt = new Date("2026-01-01T10:00:05.000Z");
    const firedAt = new Date("2026-01-01T08:00:00.000Z");
    // The reopening alert row (sent at 10:00:02, between the two) is not found by id: the bound must still include it.
    selectQueue.push([{ ...incident, lastAlertAt, reopenedAt }], people, [{ ...source[0], dedupKey: "project-1:monitor:mon-1:monitor_failure", firedAt }], [], [], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "reopened", automatic: true, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000aa" } as never);
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const params = chains
      .filter((node) => node.where.mock.calls.length)
      .map((node) => new PgDialect().sqlToQuery(node.where.mock.calls[0][0]).params)
      .find((p: unknown[]) => p.includes("monitor_failure"));
    expect(params).toContainEqual(lastAlertAt.toISOString());
    expect(params).not.toContainEqual(reopenedAt.toISOString());
  });

  it.each([
    ["the check that failed, not the one that opened the incident", { monitorId: "mon-2", outageKey: "o-9", runId: null }, "mon-2", "mon-1", /"outage_key" = /],
    ["every channel told about that failure, also just before this row, but not about an earlier one", { monitorId: "mon-1", outageKey: null, runId: null, observedAt: new Date("2026-01-01T10:00:00.000Z"), sentAt: new Date("2026-01-01T10:00:09.000Z") }, "2026-01-01T10:00:00.000Z", "2026-01-01T10:00:09.000Z", /"observed_at" = /],
  ])("judges a new outage's delivery by %s", async (_, row, looksAt, notAt, exactly) => {
    chains.length = 0;
    selectQueue.push([incident], people, [{ ...source[0], dedupKey: "project-1:monitor:mon-1:monitor_failure" }], [row], [{ status: "sent" }], [provider]);
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "reopened", automatic: true, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000aa", triggerAlertType: "monitor_failure" } as never);
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    const { sql, params } = chains
      .filter((node) => node.where.mock.calls.length)
      .map((node) => new PgDialect().sqlToQuery(node.where.mock.calls[0][0]))
      .find((query) => query.params.includes("monitor_failure"))!;
    expect(sql).toMatch(exactly);
    expect(params).toContainEqual(looksAt);
    expect(params).not.toContainEqual(notAt);
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("posts created to channels when every alert delivery failed", async () => {
    await run({ event: "created" }, [{ status: "failed" }]);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["assigned", {}],
    ["acknowledged", {}],
    ["ai_finding", {}],
    ["resolved", {}],
    ["reopened", {}],
  ])("still posts channels for %s", async (event, extra) => {
    await run({ event, ...extra });
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
  });

  it("an AI finding states the finding in email only, redacted and bounded; chat gets the confidence label", async () => {
    renderIncidentUpdateEmail.mockResolvedValueOnce({ subject: "s", html: "h", text: "t" });
    const email = { id: "p2", type: "email", projectId: "project-1", config: { envelope: { emails: "oncall@example.com" } } };
    selectQueue.push([incident], people, source, [provider, email]);
    const finding = `Bad deploy\n broke  auth via https://user:hunter2@db.example.com. ${"x".repeat(400)}`;
    await notifyIncidentEvent({ ...base, assigneeUserId: null, event: "ai_finding", detail: "AI confidence: High", emailDetail: `AI confidence: High. ${finding}` });
    const props = renderIncidentUpdateEmail.mock.calls[0][0];
    expect(props.detail).toMatch(/^AI confidence: High\. Bad deploy broke auth via /);
    expect(props.detail).not.toContain("hunter2");
    expect(props.detail.length).toBeLessThanOrEqual(300);
    const chat = JSON.stringify(fetchPublicEndpoint.mock.calls.map((call: unknown[]) => call[1]));
    expect(chat).toContain("AI confidence: High");
    expect(chat).not.toContain("Bad deploy");
  });

  it("still emails the assignee when channels are skipped", async () => {
    selectQueue.push([incident], people, source);
    await notifyIncidentEvent({ ...base, event: "recovered", assigneeUserId: "assignee", actorUserId: null });
    expect(sendEmailToMultiple.mock.calls[0][0].text).toContain("recovered");
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });
});

describe("event dedupe key release", () => {
  const discord = { id: "p1", type: "discord", projectId: "project-1", config: { envelope: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } } };
  const source = [{ sourceType: "monitor", sourceId: "mon-1" }];

  it("releases the key when every provider failed", async () => {
    fetchPublicEndpoint.mockResolvedValueOnce({ ok: false, status: 400 });
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, source, [discord]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    const token = redisSet.mock.calls[0][1];
    expect(redisEval).toHaveBeenCalledWith(expect.stringContaining("redis.call('get'"), 1, expect.stringContaining("incident-notify:inc-1:acknowledged"), token);
  });

  it("releases only with the claim token so another owner's key survives", async () => {
    fetchPublicEndpoint.mockResolvedValueOnce({ ok: false, status: 400 });
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, source, [discord]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    const [script, , , token] = redisEval.mock.calls[0];
    expect(script).toContain("== ARGV[1]");
    expect(token).toBe(redisSet.mock.calls[0][1]);
    expect(token).not.toBe("1");
  });

  it("keeps the key when every provider failed but a participant email already went out", async () => {
    fetchPublicEndpoint.mockResolvedValueOnce({ ok: false, status: 400 });
    selectQueue.push([incident], people, source, [discord]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: "assignee", actorUserId: null });
    expect(sendEmailToMultiple).toHaveBeenCalled();
    expect(redisEval).not.toHaveBeenCalled();
  });

  it("retries the release when Redis errors, so a failed reminder is not suppressed for the dedupe window", async () => {
    redisEval.mockRejectedValueOnce(new Error("redis down")).mockResolvedValueOnce(1);
    fetchPublicEndpoint.mockResolvedValueOnce({ ok: false, status: 400 });
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, source, [discord]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    // The first attempt throws; a later one succeeds (compare-and-delete is safe to repeat).
    expect(redisEval.mock.calls.length).toBeGreaterThanOrEqual(2);
    await expect(redisEval.mock.results[1].value).resolves.toBe(1);
  });

  it("keeps the key when a provider succeeded or there were none", async () => {
    selectQueue.push([incident], people, source, [discord]);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    selectQueue.push([incident], people, source, []);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    expect(redisEval).not.toHaveBeenCalled();
  });
});

describe("commander_set", () => {
  const commander = { id: "commander", name: "Cam", email: "cam@example.com" };
  const input = { ...base, event: "commander_set" as const, assigneeUserId: null, commanderUserId: "commander" };

  it("emails only the new commander and posts nothing to channels", async () => {
    mockWatchers.mockResolvedValue([{ id: "viewer", name: "Vi", email: "vi@example.com" }]);
    selectQueue.push([{ ...incident, commanderUserId: "commander" }], [...people, commander]);
    expect(await notifyIncidentEvent(input)).toBe(true);
    expect(sendEmailToMultiple).toHaveBeenCalledTimes(1);
    expect(sendEmailToMultiple.mock.calls[0][0]).toMatchObject({ recipients: ["cam@example.com"], subject: expect.stringContaining("You are now incident commander") });
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("emails each commander when the commander changes twice within the dedupe window", async () => {
    const second = { id: "second", name: "Sam", email: "sam@example.com" };
    mockAssignable = [...mockAssignable, { id: "second" }];
    const claimed = new Set<string>();
    redisSet.mockImplementation(async (key: string) => (claimed.has(key) ? null : (claimed.add(key), "OK")));
    selectQueue.push([{ ...incident, commanderUserId: "commander" }], [...people, commander]);
    await notifyIncidentEvent(input);
    selectQueue.push([{ ...incident, commanderUserId: "second" }], [...people, second]);
    await notifyIncidentEvent({ ...input, commanderUserId: "second" });
    expect(sendEmailToMultiple.mock.calls.map(([mail]) => mail.recipients)).toEqual([["cam@example.com"], ["sam@example.com"]]);
  });

  it("sends nothing to someone who made themselves commander or who can no longer act", async () => {
    selectQueue.push([{ ...incident, commanderUserId: "actor" }], people);
    await notifyIncidentEvent({ ...input, commanderUserId: "actor" });
    mockAssignable = [];
    selectQueue.push([{ ...incident, commanderUserId: "commander" }], [...people, commander]);
    await notifyIncidentEvent(input);
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
  });
});

describe("watchers, policy and fallback", () => {
  const slack = { id: "p9", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/T/B/x" } } };

  it("emails watchers (not the actor) on a note and never posts it to channels", async () => {
    mockWatchers.mockResolvedValue([
      { id: "viewer", name: "Vi", email: "vi@example.com" },
      { id: "actor", name: "Grace", email: "grace@example.com" },
    ]);
    selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1" }], [slack]);
    await notifyIncidentEvent({ ...base, event: "commented", detail: "Rolled back the deploy", assigneeUserId: null });
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).toEqual(expect.arrayContaining(["vi@example.com"]));
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).not.toContain("grace@example.com");
    expect(sendEmailToMultiple.mock.calls[0][0].text).toContain("Rolled back the deploy");
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("sends a watcher at most one note email per window, with a 5 minute claim", async () => {
    mockWatchers.mockResolvedValue([{ id: "viewer", name: "Vi", email: "vi@example.com" }]);
    redisSet.mockImplementation(async (key: string) => (key.includes("incident-email") ? null : "OK"));
    selectQueue.push([incident], people, []);
    await notifyIncidentEvent({ ...base, event: "commented", assigneeUserId: null, detail: "x" });
    expect(redisSet).toHaveBeenCalledWith("supercheck:sre:incident-email:inc-1:commented:viewer", expect.any(String), "EX", 300, "NX");
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
  });

  it("emails watchers on a severity change", async () => {
    mockWatchers.mockResolvedValue([{ id: "viewer", name: "Vi", email: "vi@example.com" }]);
    selectQueue.push([incident], people, []);
    await notifyIncidentEvent({ ...base, event: "severity_changed", assigneeUserId: null, detail: "SEV3 to SEV1" });
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).toContain("vi@example.com");
  });

  it("does not look up watchers for lifecycle events", async () => {
    selectQueue.push([incident], people, []);
    await notifyIncidentEvent({ ...base, event: "acknowledged", assigneeUserId: null });
    expect(mockWatchers).not.toHaveBeenCalled();
  });

  it("posts a manual incident to the project's Default policy channels", async () => {
    mockPolicy.mockResolvedValue({ channelIds: ["p9"], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: null, autoInvestigateOnOpen: false });
    mockPolicyProviders.mockResolvedValue([slack]);
    selectQueue.push([incident], people, []);
    await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null });
    expect(mockPolicyProviders).toHaveBeenCalledWith("org-1", "project-1", ["p9"]);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
    // Recorded, so a channel used only by the policy shows "Last used".
    expect(inserted).toEqual([expect.objectContaining({ eventType: "notification", eventData: { kind: "delivery", channels: [{ providerId: "p9", type: "slack", ok: true }] } })]);
  });

  afterEach(() => {
    sendEmailToMultiple.mockReset().mockResolvedValue({ sentCount: 1, failedAddresses: [], errors: {} });
  });

  it("does not report participant or admin email as sent when every address was skipped", async () => {
    sendEmailToMultiple.mockResolvedValue({ sentCount: 0, failedAddresses: [], errors: {}, skippedAddresses: ["x"] });
    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, []);
    const report: { fallback?: string } = {};
    const ok = await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null, actorUserId: null, report } as never);
    expect(sendEmailToMultiple).toHaveBeenCalled();
    expect(ok).toBe(false);
    expect(report.fallback).not.toBe("admins");
  });

  it("counts an email channel as delivered when only one of its addresses fails, so the others do not get it again", async () => {
    mockPolicy.mockResolvedValue({ channelIds: ["p9"], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: null, autoInvestigateOnOpen: false });
    mockPolicyProviders.mockResolvedValue([{ id: "p9", type: "email", projectId: "project-1", config: { emails: "ops@example.com,gone@example.com" } }]);
    sendEmailToMultiple
      .mockResolvedValueOnce({ sentCount: 1, failedAddresses: ["gone@example.com"], errors: {} })
      .mockResolvedValue({ sentCount: 0, failedAddresses: ["gone@example.com"], errors: {} });
    selectQueue.push([{ ...incident, assigneeUserId: null }], [], []);
    expect(await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null, actorUserId: null })).toBe(true);
    expect(JSON.stringify(inserted)).toContain('"ok":true');
    // The connection may only have dropped, so the failed address is tried once more, and nobody else.
    expect(sendEmailToMultiple.mock.calls.map(([mail]) => mail.recipients)).toEqual([["ops@example.com", "gone@example.com"], ["gone@example.com"]]);
  });

  it.each(["participant", "watcher", "admin"])("lets the next event email a %s whose address failed, and nobody who got this one", async (who) => {
    const failed = `${who}@example.com`;
    sendEmailToMultiple.mockImplementation(async ({ recipients }: { recipients: string[] }) => ({
      sentCount: recipients.filter((r) => r !== failed).length,
      failedAddresses: recipients.filter((r) => r === failed),
      errors: {},
    }));
    if (who === "admin") {
      mockAdmins.mockResolvedValue([{ id: "admin", email: failed }, { id: "other", email: "other@example.com" }]);
      // Reopened by a monitor whose own alert reached nobody.
      selectQueue.push([{ ...incident, assigneeUserId: null }], [{ sourceType: "monitor", sourceId: "mon-1", dedupKey: "monitor:mon-1:monitor_failure" }], [{ outageKey: "o-3", runId: null }], [], []);
      await notifyIncidentEvent({ ...base, event: "reopened", automatic: true, actorUserId: null, assigneeUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a3" });
    } else {
      mockWatchers.mockResolvedValue([{ id: "watcher", email: "watcher@example.com" }]);
      selectQueue.push([incident], [{ id: "assignee", name: "Ada", email: "participant@example.com" }], []);
      await notifyIncidentEvent({ ...base, event: "commented", actorUserId: null, assigneeUserId: null });
    }
    await new Promise(setImmediate);
    const id = who === "participant" ? "assignee" : who;
    const released = redisEval.mock.calls.filter(([, , key]) => key.includes("incident-email"));
    expect(released.map(([, , key]) => key)).toEqual([expect.stringMatching(new RegExp(`:${id}$`))]);
    // With the value this call stored, so a later call's claim is left alone.
    const stored = redisSet.mock.calls.find(([key]) => key === released[0][2])![1];
    expect(released[0][3]).toBe(stored);
    expect(stored).not.toBe("1");
  });

  it("does not record an email channel as delivered when every address was skipped", async () => {
    mockPolicy.mockResolvedValue({ channelIds: ["p9"], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: null, autoInvestigateOnOpen: false });
    mockPolicyProviders.mockResolvedValue([{ id: "p9", type: "email", projectId: "project-1", config: { emails: "ops@example.com" } }]);
    sendEmailToMultiple.mockImplementation(async ({ recipients }: { recipients: string[] }) =>
      recipients.includes("ops@example.com")
        ? { sentCount: 0, failedAddresses: [], errors: {}, skippedAddresses: recipients }
        : { sentCount: recipients.length, failedAddresses: [], errors: {}, skippedAddresses: [] });
    selectQueue.push([incident], people, []);
    await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null });
    expect(sendEmailToMultiple.mock.calls.some(([mail]) => mail.recipients.includes("ops@example.com"))).toBe(true);
    expect(JSON.stringify(inserted)).not.toContain('"ok":true');
  });

  it("sends the re-notify step to policy channels, not the monitor's own channels", async () => {
    mockPolicy.mockResolvedValue({ channelIds: ["p9"], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: 15, autoInvestigateOnOpen: false });
    mockPolicyProviders.mockResolvedValue([slack]);
    selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1" }]);
    await notifyIncidentEvent({ ...base, event: "unacknowledged", actorUserId: null, assigneeUserId: null });
    expect(mockPolicyProviders).toHaveBeenCalled();
    expect(JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body).text).toContain("Incident still needs acknowledging: #7");
  });

  it("emails project owners and admins for an unassigned incident with no channels", async () => {
    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, []);
    await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null, actorUserId: null });
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).toEqual(["ops@example.com"]);
  });

  it("emails project owners and admins when the re-notify has nobody else to reach", async () => {
    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, []);
    await notifyIncidentEvent({ ...base, event: "unacknowledged", assigneeUserId: null, actorUserId: null });
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).toEqual(["ops@example.com"]);
  });

  it("does not use the admin fallback when a channel will be notified or the incident has an owner", async () => {
    mockPolicyProviders.mockResolvedValue([slack]);
    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, []);
    await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null, actorUserId: null });
    expect(mockAdmins).not.toHaveBeenCalled();
    selectQueue.push([incident], people, []);
    mockPolicyProviders.mockResolvedValue([]);
    await notifyIncidentEvent({ ...base, incidentId: "inc-2", event: "created", assigneeUserId: "assignee", actorUserId: null });
    expect(mockAdmins).not.toHaveBeenCalled();
  });
});

describe("delivery outcome and recipients", () => {
  const discord = { id: "p1", type: "discord", projectId: "project-1", config: { envelope: { discordWebhookUrl: "https://discord.com/api/webhooks/1/x" } } };

  it("reports false when every send failed, so a caller can retry", async () => {
    mockAssignable = [];
    fetchPublicEndpoint.mockRejectedValueOnce(new Error("boom"));
    selectQueue.push([incident], people, [{ sourceType: "job", sourceId: "job-1" }], [discord]);
    expect(await notifyIncidentEvent({ ...base, event: "resolved", assigneeUserId: null })).toBe(false);
  });

  it("skips the unacknowledged reminder once the incident is acknowledged or resolved", async () => {
    selectQueue.push([{ ...incident, acknowledgedAt: new Date() }]);
    expect(await notifyIncidentEvent({ ...base, event: "unacknowledged", actorUserId: null })).toBe(true);
    selectQueue.push([{ ...incident, status: "resolved" }]);
    expect(await notifyIncidentEvent({ ...base, incidentId: "inc-2", event: "unacknowledged", actorUserId: null })).toBe(true);
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("emails admins when the only policy channel is a webhook that cannot carry incident messages", async () => {
    mockPolicyProviders.mockResolvedValue([{ id: "w1", type: "webhook", projectId: "project-1", config: { envelope: { url: "https://example.com/h", preset: "pagerduty" } } }]);
    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    selectQueue.push([{ ...incident, assigneeUserId: null }], people, []);
    await notifyIncidentEvent({ ...base, event: "created", assigneeUserId: null, actorUserId: null });
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
    expect(sendEmailToMultiple.mock.calls[0][0].recipients).toEqual(["ops@example.com"]);
  });

  it("emails admins when the assignee can no longer act and no channel is set", async () => {
    mockAssignable = [];
    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    selectQueue.push([incident], people, []);
    await notifyIncidentEvent({ ...base, event: "unacknowledged", assigneeUserId: null, actorUserId: null });
    expect(sendEmailToMultiple.mock.calls.flatMap((call) => call[0].recipients)).toContain("ops@example.com");
  });

  it("sends watcher mail in batches of 20 instead of dropping the rest", async () => {
    mockWatchers.mockResolvedValue(Array.from({ length: 45 }, (_, i) => ({ id: `w${i}`, name: `W${i}`, email: `w${i}@example.com` })));
    selectQueue.push([incident], people, []);
    await notifyIncidentEvent({ ...base, event: "commented", assigneeUserId: null, detail: "x" });
    const recipients = sendEmailToMultiple.mock.calls.map((call) => call[0].recipients);
    expect(recipients.map((batch: string[]) => batch.length)).toEqual([20, 20, 6]);
    expect(recipients.flat()).toContain("w44@example.com");
  });
});

describe("reminders, escalation and paging fallback", () => {
  const slack = { id: "s1", type: "slack", projectId: "project-1", config: { envelope: { webhookUrl: "https://hooks.slack.com/services/x" } } };
  const pagerduty = { id: "pd1", type: "webhook", projectId: "project-1", config: { envelope: { url: "https://events.pagerduty.com/v2/enqueue", preset: "pagerduty" } } };
  const opsPolicy = { channelIds: ["s1", "pd1"], emailServiceOwnersOnSev12: false, renotifyUnackedMinutes: 15, autoInvestigateOnOpen: false };

  it("A10/A11: a reminder skips paging presets without counting them as failures and records the reminder, no addresses", async () => {
    mockPolicy.mockResolvedValue(opsPolicy);
    mockPolicyProviders.mockResolvedValue([slack, pagerduty]);
    selectQueue.push([incident], people, []);
    expect(await notifyIncidentEvent({ ...base, event: "unacknowledged", actorUserId: null, reminder: { n: 2, of: 3 } })).toBe(true);
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
    expect(fetchPublicEndpoint.mock.calls[0][0]).toContain("hooks.slack.com");
    expect(mockWarn).not.toHaveBeenCalledWith(expect.anything(), "Incident notification delivery failed");
    expect(inserted).toEqual([expect.objectContaining({
      incidentId: "inc-1", eventType: "notification", actorType: "system",
      eventData: { kind: "reminder", n: 2, of: 3, channels: [{ providerId: "s1", type: "slack", ok: true }], emailed: 1, reached: 2 },
    })]);
    expect(JSON.stringify(inserted)).not.toMatch(/@example\.com|hooks\.slack\.com/);
  });

  it("A10: a reminder whose only channel is a preset is not a failed send", async () => {
    mockPolicy.mockResolvedValue({ ...opsPolicy, channelIds: ["pd1"] });
    mockPolicyProviders.mockResolvedValue([pagerduty]);
    selectQueue.push([incident], people, []);
    expect(await notifyIncidentEvent({ ...base, event: "unacknowledged", actorUserId: null, assigneeUserId: null })).toBe(true);
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("does not record a reminder that failed everywhere (it is released and retried)", async () => {
    mockAssignable = [];
    mockPolicyProviders.mockResolvedValue([slack]);
    fetchPublicEndpoint.mockRejectedValueOnce(new Error("down"));
    selectQueue.push([incident], people, []);
    expect(await notifyIncidentEvent({ ...base, event: "unacknowledged", actorUserId: null, assigneeUserId: null })).toBe(false);
    expect(inserted).toEqual([]);
  });

  it("A9: escalation goes only to the target channel, never the owner, and is recorded", async () => {
    mockPolicyProviders.mockResolvedValue([slack]);
    selectQueue.push([incident], people, []);
    expect(await notifyIncidentEvent({ ...base, event: "escalated", actorUserId: null, assigneeUserId: null, targets: { providerIds: ["s1"] } })).toBe(true);
    expect(mockPolicyProviders).toHaveBeenCalledWith("org-1", "project-1", ["s1"]);
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
    expect(JSON.parse(fetchPublicEndpoint.mock.calls[0][1].body).text).toContain("Incident escalated");
    expect(inserted[0].eventData).toEqual({ kind: "escalation", channels: [{ providerId: "s1", type: "slack", ok: true }], emailed: 0, reached: 1 });
  });

  it("A9: escalation emails a member target who can act; a removed member gets nothing", async () => {
    const escalatee = { id: "018f0000-0000-7000-8000-0000000000e1", name: "Priya", email: "priya@example.com" };
    mockAssignable = [{ id: escalatee.id }];
    selectQueue.push([incident], people, [escalatee]);
    expect(await notifyIncidentEvent({ ...base, event: "escalated", actorUserId: null, assigneeUserId: null, targets: { userIds: [escalatee.id] }, pageId: "opened:1" })).toBe(true);
    expect(mockEnqueuePush).toHaveBeenLastCalledWith(expect.objectContaining({ event: "escalated", escalatedToUserIds: [escalatee.id] }), "opened:1");
    expect(sendEmailToMultiple.mock.calls.flatMap((call) => call[0].recipients)).toEqual(["priya@example.com"]);
    expect(inserted[0].eventData).toEqual({ kind: "escalation", channels: [], emailed: 1, reached: 1 });

    sendEmailToMultiple.mockClear();
    inserted.length = 0;
    mockAssignable = [];
    selectQueue.push([incident], people, [escalatee]);
    expect(await notifyIncidentEvent({ ...base, incidentId: "inc-2", event: "escalated", actorUserId: null, assigneeUserId: null, targets: { userIds: [escalatee.id] } })).toBe(false);
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("a reminder or escalation claimed before a person lowered the severity is not sent", async () => {
    selectQueue.push([{ ...incident, renotifyStoppedAt: new Date() }]);
    expect(await notifyIncidentEvent({ ...base, event: "unacknowledged", actorUserId: null })).toBe(true);
    selectQueue.push([{ ...incident, renotifyStoppedAt: new Date() }]);
    expect(await notifyIncidentEvent({ ...base, incidentId: "inc-2", event: "escalated", targets: { providerIds: ["s1"] } })).toBe(true);
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
  });

  it("an automatic reopen whose page reached nobody falls back to the policy channels", async () => {
    mockPolicy.mockResolvedValue({ ...opsPolicy, channelIds: ["s1"] });
    mockPolicyProviders.mockResolvedValue([slack]);
    const report: { fallback?: IncidentFallback } = {};
    selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1", dedupKey: "monitor:mon-1:monitor_failure" }], [{ outageKey: "o-2", runId: null }], [{ status: "failed" }], [pagerduty]);
    await notifyIncidentEvent({ ...base, event: "reopened", automatic: true, actorUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a2", report });
    expect(fetchPublicEndpoint.mock.calls.map(([url]) => url)).toEqual([expect.stringContaining("hooks.slack.com")]);
    expect(report.fallback).toBe("policy_channels");
    // Recorded, so the automatic resolve reaches the same channels.
    expect(inserted).toContainEqual(expect.objectContaining({ eventData: { kind: "fallback", channels: [{ providerId: "s1", type: "slack", ok: true }] } }));
  });

  it.each([
    ["reaches the policy channels", [], 1],
    ["stays silent when the worker's own alert was delivered", [{ status: "sent" }], 0],
  ])("an automatic reopen by a job failure without an alert row %s", async (_label, delivered, posts) => {
    mockPolicy.mockResolvedValue({ ...opsPolicy, channelIds: ["s1"] });
    mockPolicyProviders.mockResolvedValue([slack]);
    selectQueue.push([incident], people, [{ sourceType: "job", sourceId: "job-1", dedupKey: "project-1:job:job-1:job_failed" }], delivered, []);
    await notifyIncidentEvent({ ...base, event: "reopened", automatic: true, actorUserId: null, triggerAlertType: "job_failed" });
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(posts);
  });

  it("judges a reopen's delivery by the reopening alert's type, not the type that opened the incident", async () => {
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    chains.length = 0;
    selectQueue.push([incident], people, [{ sourceType: "job", sourceId: "job-1", dedupKey: "project-1:job:job-1:job_failed" }], [{ outageKey: null, runId: "run-2" }], [{ status: "sent" }]);
    await notifyIncidentEvent({ ...base, event: "reopened", automatic: true, actorUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a2", triggerAlertType: "job_timeout" });
    const { params } = chains
      .flatMap((node) => node.where.mock.calls.map(([where]) => new PgDialect().sqlToQuery(where)))
      .find((query: { sql: string }) => query.sql.includes('"alert_history"."type" in'));
    expect(params).toContain("job_timeout");
    expect(params).not.toContain("job_failed");
  });

  it("an automatic reopen whose page was delivered sends no channel message", async () => {
    mockPolicyProviders.mockResolvedValue([slack]);
    selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1", dedupKey: "monitor:mon-1:monitor_failure" }], [{ outageKey: "o-2", runId: null }], [{ status: "sent" }]);
    await notifyIncidentEvent({ ...base, event: "reopened", automatic: true, actorUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a2" });
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });

  it("reports a skipped send to the caller, and throttles admin fallback emails on automatic reopens", async () => {
    const report: { skipped?: boolean } = {};
    selectQueue.push([{ ...incident, acknowledgedAt: new Date() }]);
    await notifyIncidentEvent({ ...base, event: "unacknowledged", actorUserId: null, report });
    expect(report.skipped).toBe(true);

    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    const reopen = { ...base, event: "reopened" as const, automatic: true, actorUserId: null, assigneeUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a3" };
    const queueReopen = () => selectQueue.push([{ ...incident, assigneeUserId: null }], [{ sourceType: "monitor", sourceId: "mon-1", dedupKey: "monitor:mon-1:monitor_failure" }], [{ outageKey: "o-3", runId: null }], [], [pagerduty]);
    queueReopen();
    await notifyIncidentEvent(reopen);
    expect(sendEmailToMultiple.mock.calls.flatMap((call) => call[0].recipients)).toEqual(["ops@example.com"]);
    // Within the window the same admin is not emailed again for the next reopen.
    sendEmailToMultiple.mockClear();
    redisSet.mockImplementation(async (key: string) => (key.includes("incident-email") ? null : "OK"));
    queueReopen();
    await notifyIncidentEvent({ ...reopen, dedupeDiscriminator: "second" });
    expect(sendEmailToMultiple).not.toHaveBeenCalled();
    // One that reached nobody (address skipped as undeliverable) frees the admin's claim, without waiting for Redis.
    redisSet.mockResolvedValue("OK");
    redisEval.mockReturnValueOnce(new Promise(() => {}));
    sendEmailToMultiple.mockResolvedValueOnce({ sentCount: 0, failedAddresses: [], errors: {} });
    queueReopen();
    await expect(notifyIncidentEvent({ ...reopen, dedupeDiscriminator: "third" })).resolves.toBe(false);
    expect(redisEval).toHaveBeenCalledWith(expect.stringContaining("get"), 1, "supercheck:sre:incident-email:inc-1:reopened:admin", expect.any(String));
  });

  it("escalation is skipped once the incident is acknowledged or resolved", async () => {
    selectQueue.push([{ ...incident, acknowledgedAt: new Date() }]);
    expect(await notifyIncidentEvent({ ...base, event: "escalated", targets: { providerIds: ["s1"] } })).toBe(true);
    selectQueue.push([{ ...incident, status: "resolved" }]);
    expect(await notifyIncidentEvent({ ...base, incidentId: "inc-2", event: "escalated", targets: { providerIds: ["s1"] } })).toBe(true);
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("A18: when the monitor's page was not delivered, `created` also goes to the policy channels", async () => {
    mockPolicy.mockResolvedValue({ ...opsPolicy, channelIds: ["s1"] });
    mockPolicyProviders.mockResolvedValue([slack]);
    const report: { fallback?: IncidentFallback } = {};
    // incident, people, trigger source, trigger alert row (outage key), delivered rows for that outage (none sent), monitor channels (preset only)
    selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1", dedupKey: "monitor:mon-1:monitor_failure" }], [{ outageKey: "o-1", runId: null }], [{ status: "failed" }], [pagerduty]);
    await notifyIncidentEvent({ ...base, event: "created", actorUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a1", report });
    expect(fetchPublicEndpoint).toHaveBeenCalledTimes(1);
    expect(fetchPublicEndpoint.mock.calls[0][0]).toContain("hooks.slack.com");
    expect(report.fallback).toBe("policy_channels");
  });

  it("A18: with no policy channel either, owners and admins are emailed and the fallback says so", async () => {
    mockAdmins.mockResolvedValue([{ id: "admin", name: "Ops", email: "ops@example.com" }]);
    const report: { fallback?: IncidentFallback } = {};
    // Nobody is named, so there is no people lookup.
    selectQueue.push([{ ...incident, assigneeUserId: null }], [{ sourceType: "monitor", sourceId: "mon-1", dedupKey: "monitor:mon-1:monitor_failure" }], [{ outageKey: "o-1", runId: null }], [], [pagerduty]);
    await notifyIncidentEvent({ ...base, event: "created", actorUserId: null, assigneeUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a1", report });
    expect(sendEmailToMultiple.mock.calls.flatMap((call) => call[0].recipients)).toEqual(["ops@example.com"]);
    expect(report.fallback).toBe("admins");
  });

  it("judges delivery by the trigger's own outage, so a delivery from an earlier outage does not hide a failed page", async () => {
    const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
    selectQueue.push([incident], people, [{ sourceType: "monitor", sourceId: "mon-1", dedupKey: "monitor:mon-1:monitor_failure" }], [{ outageKey: "o-1", runId: null }], [{ status: "sent" }]);
    await notifyIncidentEvent({ ...base, event: "created", actorUserId: null, triggerAlertHistoryId: "018f0000-0000-7000-8000-0000000000a1" });
    const deliveredWhere = chains
      .flatMap((node) => node.where.mock.calls.map(([where]) => new PgDialect().sqlToQuery(where)))
      .find((query: { sql: string }) => query.sql.includes('"alert_history"."type" in'));
    expect(deliveredWhere.sql).toContain('"outage_key" = $');
    expect(deliveredWhere.params).toContain("o-1");
    expect(fetchPublicEndpoint).not.toHaveBeenCalled();
  });
});
