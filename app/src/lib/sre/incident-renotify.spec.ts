/** @jest-environment node */
const incr = jest.fn();
const get = jest.fn();
const expire = jest.fn();
const getRedisConnection = jest.fn();
jest.mock("@/lib/queue", () => ({ getRedisConnection: () => getRedisConnection(), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn() }));
const mockHeld = jest.fn();
jest.mock("@/lib/sre/incident-maintenance", () => ({ incidentHeldForMaintenance: (...a: unknown[]) => mockHeld(...a) }));
const mockAssignable = jest.fn();
jest.mock("./incident-lifecycle", () => ({ isAssignableUser: (...a: unknown[]) => mockAssignable(...a), incidentChecksSwitchedOff: async () => false }));
jest.mock("@/lib/notification-providers/crypto", () => ({
  decryptNotificationProviderConfig: (config: { broken?: boolean }) => {
    if (config.broken) throw new Error("bad envelope");
    return config;
  },
}));
jest.mock("@/sre/lib/incident-sweep", () => ({ sweepSreIncidents: jest.fn() }));

import { ORG_SENDS_PER_HOUR, allowOrgIncidentSend, recordOrgIncidentSend, renotifyUnacknowledgedIncidents, resetHeldIncidentsForTest } from "./incident-renotify";

const counts = new Map<string, number>();
beforeEach(() => {
  counts.clear();
  resetHeldIncidentsForTest();
  incr.mockReset().mockImplementation(async (key: string) => {
    counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts.get(key);
  });
  get.mockReset().mockImplementation(async (key: string) => (counts.has(key) ? String(counts.get(key)) : null));
  expire.mockReset().mockResolvedValue(1);
  getRedisConnection.mockReset().mockResolvedValue({ incr, expire, get });
});

it("A8: allows 30 delivered reminders per organization per hour, then holds; another org is unaffected", async () => {
  const now = new Date("2026-11-14T10:15:00Z");
  for (let i = 0; i < ORG_SENDS_PER_HOUR; i++) {
    expect(await allowOrgIncidentSend("org-a", now)).toBe(true);
    await recordOrgIncidentSend("org-a", now);
  }
  expect(await allowOrgIncidentSend("org-a", now)).toBe(false);
  expect(await allowOrgIncidentSend("org-b", now)).toBe(true);
  // The key expires after two hours; it is set once, on the first send of the hour.
  expect(expire.mock.calls.filter(([key]) => String(key).includes("org-a"))).toEqual([[expect.any(String), 7200]]);
  // A new hour starts a new count.
  expect(await allowOrgIncidentSend("org-a", new Date("2026-11-14T11:00:00Z"))).toBe(true);
});

it("A8: checking the cap does not use it up (only delivered sends count)", async () => {
  const now = new Date("2026-11-14T10:15:00Z");
  for (let i = 0; i < 100; i++) await allowOrgIncidentSend("org-a", now);
  expect(await allowOrgIncidentSend("org-a", now)).toBe(true);
  expect(incr).not.toHaveBeenCalled();
});

it("A8: keeps the cap across failed reads and recovery without counting successful writes twice", async () => {
  const now = new Date("2026-11-14T13:15:00Z");
  for (let i = 0; i < ORG_SENDS_PER_HOUR - 1; i++) {
    get.mockRejectedValueOnce(new Error("read timeout"));
    expect(await allowOrgIncidentSend("org-a", now)).toBe(true);
    await recordOrgIncidentSend("org-a", now);
  }
  expect(await allowOrgIncidentSend("org-a", now)).toBe(true);
  await recordOrgIncidentSend("org-a", now);
  get.mockRejectedValue(new Error("read timeout"));
  expect(await allowOrgIncidentSend("org-a", now)).toBe(false);
  expect(await allowOrgIncidentSend("org-b", now)).toBe(true);
  expect(await allowOrgIncidentSend("org-a", new Date("2026-11-14T14:00:00Z"))).toBe(true);
});

it("A8: keeps the cap when Redis answers reads but refuses writes", async () => {
  incr.mockRejectedValue(new Error("READONLY"));
  const now = new Date("2026-11-14T13:15:00Z");
  for (let i = 0; i < ORG_SENDS_PER_HOUR; i++) {
    expect(await allowOrgIncidentSend("org-a", now)).toBe(true);
    await recordOrgIncidentSend("org-a", now);
  }
  expect(await allowOrgIncidentSend("org-a", now)).toBe(false);
});

it("A8: still sends, but keeps the cap, while Redis is unavailable", async () => {
  getRedisConnection.mockRejectedValue(new Error("down"));
  const now = new Date("2026-11-14T10:15:00Z");
  for (let i = 0; i < ORG_SENDS_PER_HOUR; i++) {
    expect(await allowOrgIncidentSend("org-a", now)).toBe(true);
    await recordOrgIncidentSend("org-a", now);
  }
  expect(await allowOrgIncidentSend("org-a", now)).toBe(false);
  expect(await allowOrgIncidentSend("org-b", now)).toBe(true);
  expect(await allowOrgIncidentSend("org-a", new Date("2026-11-14T11:00:00Z"))).toBe(true);
});

describe("renotifyUnacknowledgedIncidents branching (SQL is covered by the .db specs)", () => {
  const { db } = jest.requireMock("@/utils/db") as { db: Record<string, unknown> };
  const { notifyIncidentEvent } = jest.requireMock("@/lib/sre/incident-notifier") as { notifyIncidentEvent: jest.Mock };
  const { PgDialect } = jest.requireActual("drizzle-orm/pg-core");
  // Claims are told apart by their SQL, so the order of the two loops does not matter to the tests.
  const reminderClaims: unknown[][] = [];
  const escalationClaims: unknown[][] = [];
  /** Rows matched by the outcome write; empty when the claim was lost. */
  let settled: unknown[] = [];
  const claimSql: string[] = [];
  const claimParams: unknown[][] = [];
  const updates: Array<Record<string, unknown>> = [];
  const inserts: Array<Record<string, unknown>> = [];
  let channelRows: unknown[] = [];
  const reminder = (over: Record<string, unknown> = {}) => ({ id: "i1", organization_id: "org-a", project_id: "p1", n: 2, attempt: 1, period: null, max: 3, ...over });
  const escalation = (over: Record<string, unknown> = {}) => ({ id: "e1", organization_id: "org-a", project_id: "p1", escalate_channel_id: "c1", escalate_user_id: null, attempt: 1, period: null, ...over });
  const now = new Date("2026-11-14T10:00:00Z");
  const reminderSent = { renotifiedAt: now, renotifyCount: 2, renotifyFailures: 0, renotifyRetryAt: null };
  const escalationSent = { escalatedAt: now, escalateFailures: 0, escalateRetryAt: null };

  beforeEach(() => {
    reminderClaims.length = 0;
    escalationClaims.length = 0;
    claimSql.length = 0;
    claimParams.length = 0;
    updates.length = 0;
    inserts.length = 0;
    channelRows = [{ type: "slack", config: {}, projectId: "p1" }];
    settled = [{ id: "claimed" }];
    db.execute = jest.fn(async (query: unknown) => {
      const { sql: text, params } = new PgDialect().sqlToQuery(query);
      claimSql.push(text);
      claimParams.push(params);
      return (text.includes("SET escalate_retry_at") ? escalationClaims : reminderClaims).shift() ?? [];
    });
    db.transaction = (run: (tx: unknown) => unknown) => run(db);
    db.update = jest.fn(() => ({ set: (values: Record<string, unknown>) => { updates.push(values); return { where: () => ({ returning: async () => settled }) }; } }));
    db.insert = jest.fn(() => ({ values: (row: Record<string, unknown>) => { inserts.push(row); return Promise.resolve(); } }));
    db.select = jest.fn(() => ({ from: () => ({ where: () => ({ limit: async () => channelRows }) }) }));
    notifyIncidentEvent.mockReset().mockResolvedValue(true);
    mockHeld.mockReset().mockResolvedValue(false);
    resetHeldIncidentsForTest();
  });

  it("claims escalations before reminders", async () => {
    await renotifyUnacknowledgedIncidents(now);
    expect(claimSql[0]).toContain("SET escalate_retry_at");
  });

  it("sends a claimed reminder with its number and per-reminder dedupe key, and counts it", async () => {
    reminderClaims.push([reminder()]);
    expect(await renotifyUnacknowledgedIncidents(now)).toBe(1);
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "unacknowledged", reminder: { n: 2, of: 3 }, dedupeDiscriminator: `renotify:${now.getTime()}` }));
    expect(updates).toEqual([reminderSent]);
    expect(incr).toHaveBeenCalledWith(expect.stringContaining("renotify:org:org-a"));
  });

  it("a failed reminder goes back with a 2-minute backoff and does not count against the cap", async () => {
    reminderClaims.push([reminder()]);
    notifyIncidentEvent.mockResolvedValueOnce(false);
    const stats = { failed: 0 };
    await renotifyUnacknowledgedIncidents(now, stats);
    expect(stats.failed).toBe(1);
    // Not counted as sent: the reminder keeps its number for the retry.
    expect(updates).toEqual([{ renotifyFailures: 1, renotifyRetryAt: new Date(now.getTime() + 2 * 60_000) }]);
    expect(incr).not.toHaveBeenCalled();
  });

  it("backs off longer each time and gives up after 5 failures with a timeline note", async () => {
    reminderClaims.push([reminder({ attempt: 4 })]);
    notifyIncidentEvent.mockResolvedValueOnce(false);
    await renotifyUnacknowledgedIncidents(now);
    expect(updates[0]).toMatchObject({ renotifyFailures: 4, renotifyRetryAt: new Date(now.getTime() + 16 * 60_000) });

    updates.length = 0;
    reminderClaims.push([reminder({ attempt: 5 })]);
    notifyIncidentEvent.mockResolvedValueOnce(false);
    await renotifyUnacknowledgedIncidents(now);
    // The reminder is used up; failures are cleared for the next one.
    expect(updates).toEqual([reminderSent]);
    expect(inserts).toEqual([expect.objectContaining({ eventData: expect.objectContaining({ kind: "reminder", n: 2, failed: true, attempts: 5, reached: 0 }) })]);
  });

  it("a send skipped on purpose (acknowledged meanwhile) does not use the org cap", async () => {
    reminderClaims.push([reminder()]);
    notifyIncidentEvent.mockImplementationOnce(async (input: { report?: { skipped?: boolean } }) => {
      if (input.report) input.report.skipped = true;
      return true;
    });
    await renotifyUnacknowledgedIncidents(now);
    expect(incr).not.toHaveBeenCalled();
    expect(updates).toEqual([reminderSent]);
  });

  it("a retry keeps the page's id, so a phone that already rang does not ring again; the next page has another", async () => {
    const pageIds = async (claims: Array<Record<string, unknown>>, queue: unknown[][], row: (over: Record<string, unknown>) => unknown) => {
      notifyIncidentEvent.mockClear();
      for (const over of claims) {
        queue.push([row(over)]);
        await renotifyUnacknowledgedIncidents(now);
      }
      return notifyIncidentEvent.mock.calls.map(([input]) => input.pageId);
    };
    const reopened = "2026-11-14 09:00:00.123456+00";
    const [first, retry, next, afterReopen] = await pageIds([{ n: 1 }, { n: 1, attempt: 2 }, { n: 2 }, { n: 1, period: reopened }], reminderClaims, reminder);
    expect(first).toEqual(expect.any(String));
    expect(retry).toBe(first);
    expect(new Set([first, next, afterReopen]).size).toBe(3);
    const [escalated, again, escalatedAfterReopen] = await pageIds([{}, { attempt: 2 }, { period: reopened }], escalationClaims, escalation);
    expect(escalated).toEqual(expect.any(String));
    expect(again).toBe(escalated);
    expect(escalatedAfterReopen).not.toBe(escalated);
  });

  it("clears the failure count after a successful retry", async () => {
    reminderClaims.push([reminder({ attempt: 3 })]);
    await renotifyUnacknowledgedIncidents(now);
    expect(updates).toEqual([reminderSent]);
  });

  it("releases without sending while held for maintenance or over the org cap, without counting an attempt", async () => {
    mockHeld.mockResolvedValueOnce(true);
    reminderClaims.push([reminder()]);
    await renotifyUnacknowledgedIncidents(now);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
    expect(updates).toEqual([{ renotifyFailures: 0, renotifyRetryAt: null }]);

    updates.length = 0;
    for (let i = 0; i < ORG_SENDS_PER_HOUR; i++) await recordOrgIncidentSend("org-a", now);
    reminderClaims.push([reminder()]);
    escalationClaims.push([escalation()]);
    // Reminders are capped; escalations are not.
    expect(await renotifyUnacknowledgedIncidents(now)).toBe(1);
    expect(notifyIncidentEvent).toHaveBeenCalledTimes(1);
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "escalated" }));
    expect(updates).toEqual([escalationSent, { renotifyFailures: 0, renotifyRetryAt: null }]);
    // The capped org is left out of the next claim.
    expect(claimParams.at(-1)).toContain("org-a");
  });

  it("skips incidents found held for maintenance in later ticks for a few minutes, then rechecks them", async () => {
    mockHeld.mockResolvedValueOnce(true);
    reminderClaims.push([reminder()]);
    await renotifyUnacknowledgedIncidents(now);
    claimParams.length = 0;
    await renotifyUnacknowledgedIncidents(new Date(now.getTime() + 60_000));
    expect(claimParams.every((params) => params.includes("i1"))).toBe(true);
    claimParams.length = 0;
    await renotifyUnacknowledgedIncidents(new Date(now.getTime() + 6 * 60_000));
    expect(claimParams.some((params) => params.includes("i1"))).toBe(false);
  });

  it("escalates to a usable channel, with no hourly limit", async () => {
    escalationClaims.push([escalation()]);
    expect(await renotifyUnacknowledgedIncidents(now)).toBe(1);
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ event: "escalated", targets: { providerIds: ["c1"] } }));
    expect(updates).toEqual([escalationSent]);
    expect(get).not.toHaveBeenCalled();
    expect(incr).not.toHaveBeenCalled();
  });

  it("holds an escalation for maintenance: nothing sent, nothing used", async () => {
    mockHeld.mockResolvedValueOnce(true);
    escalationClaims.push([escalation()]);
    expect(await renotifyUnacknowledgedIncidents(now)).toBe(0);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
    expect(updates).toEqual([{ escalateFailures: 0, escalateRetryAt: null }]);
  });

  it("dates each claim from its own moment: a tick that runs for minutes must not hand out claims that already ran out", async () => {
    jest.useFakeTimers({ now });
    try {
      escalationClaims.push([escalation()], [escalation({ id: "e2" })]);
      notifyIncidentEvent.mockImplementationOnce(async () => {
        jest.setSystemTime(now.getTime() + 10 * 60_000);
        return true;
      });
      await renotifyUnacknowledgedIncidents();
      const lease = (params: unknown[]) => new Date(String(params.at(-1))).getTime() - now.getTime();
      expect(claimParams.slice(0, 2).map(lease)).toEqual([5 * 60_000, 15 * 60_000]);
      const keys = notifyIncidentEvent.mock.calls.map(([input]) => input.dedupeDiscriminator);
      expect(keys).toEqual([`escalate:${now.getTime()}`, `escalate:${now.getTime() + 10 * 60_000}`]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("counts the wait before a retry from when the send failed, so a slow failure does not go again at once", async () => {
    jest.useFakeTimers({ now });
    try {
      escalationClaims.push([escalation()]);
      notifyIncidentEvent.mockImplementationOnce(async () => {
        jest.setSystemTime(now.getTime() + 3 * 60_000);
        return false;
      });
      await renotifyUnacknowledgedIncidents();
      expect(updates).toEqual([{ escalateFailures: 1, escalateRetryAt: new Date(now.getTime() + 5 * 60_000) }]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("gives up without sending when five attempts never finished", async () => {
    escalationClaims.push([escalation({ attempt: 6 })]);
    const stats = { failed: 0 };
    await renotifyUnacknowledgedIncidents(now, stats);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
    expect(updates).toEqual([escalationSent]);
    expect(stats.failed).toBe(1);
    expect(inserts).toEqual([expect.objectContaining({ eventData: expect.objectContaining({ kind: "escalation", failed: true, attempts: 5 }) })]);
  });

  it.each([
    ["a last failed try", () => notifyIncidentEvent.mockResolvedValueOnce(false), escalation({ attempt: 5 })],
    ["a removed target", () => { channelRows = []; }, escalation()],
  ])("writes no timeline note for %s when a reopen took the incident back meanwhile", async (_name, arrange, row) => {
    arrange();
    settled = [];
    escalationClaims.push([row]);
    await renotifyUnacknowledgedIncidents(now);
    expect(inserts).toEqual([]);
  });

  it("escalates to a member who can act", async () => {
    mockAssignable.mockResolvedValueOnce(true);
    escalationClaims.push([escalation({ escalate_channel_id: null, escalate_user_id: "u1" })]);
    await renotifyUnacknowledgedIncidents(now);
    expect(notifyIncidentEvent).toHaveBeenCalledWith(expect.objectContaining({ targets: { userIds: ["u1"] } }));
  });

  it.each([
    ["a deleted channel", () => { channelRows = []; }, escalation()],
    ["a paging preset", () => { channelRows = [{ type: "webhook", config: { preset: "pagerduty" }, projectId: "p1" }]; }, escalation()],
    ["an unreadable channel config", () => { channelRows = [{ type: "slack", config: { broken: true }, projectId: "p1" }]; }, escalation()],
    ["a removed member", () => { mockAssignable.mockResolvedValueOnce(false); }, escalation({ escalate_channel_id: null, escalate_user_id: "u1" })],
    ["no target at all", () => undefined, escalation({ escalate_channel_id: null })],
  ])("treats %s as terminal: noted once, not tried again", async (_name, arrange, row) => {
    arrange();
    escalationClaims.push([row]);
    await renotifyUnacknowledgedIncidents(now);
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
    expect(updates).toEqual([escalationSent]);
    expect(inserts).toEqual([expect.objectContaining({ eventType: "notification", eventData: expect.objectContaining({ kind: "escalation", reached: 0 }) })]);
  });

  it("a failed escalation is retried with backoff and given up after 5 failures", async () => {
    escalationClaims.push([escalation()]);
    notifyIncidentEvent.mockRejectedValueOnce(new Error("down"));
    const stats = { failed: 0 };
    await renotifyUnacknowledgedIncidents(now, stats);
    expect(stats.failed).toBe(1);
    expect(updates).toEqual([{ escalateFailures: 1, escalateRetryAt: new Date(now.getTime() + 2 * 60_000) }]);

    updates.length = 0;
    escalationClaims.push([escalation({ attempt: 5 })]);
    notifyIncidentEvent.mockResolvedValueOnce(false);
    await renotifyUnacknowledgedIncidents(now);
    expect(updates).toEqual([escalationSent]);
    expect(inserts).toEqual([expect.objectContaining({ eventData: expect.objectContaining({ kind: "escalation", failed: true, attempts: 5 }) })]);
  });

  it("releases an escalation, without counting an attempt, when the target lookup throws", async () => {
    db.select = jest.fn(() => { throw new Error("db down"); });
    escalationClaims.push([escalation()]);
    await renotifyUnacknowledgedIncidents(now);
    expect(updates).toEqual([{ escalateFailures: 0, escalateRetryAt: null }]);
  });
});
