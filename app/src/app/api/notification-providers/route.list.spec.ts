/** @jest-environment node */
const PROVIDER = "019a0000-0000-7000-8000-000000000001";
const OTHER = "019a0000-0000-7000-8000-000000000002";
const queue: unknown[][] = [];
const sanitize = jest.fn((_t: unknown, config: unknown, _o?: unknown) => ({ sanitizedConfig: config, maskedFields: [] }));
const node = (rows: unknown[]) => {
  const n: Record<string, unknown> = {};
  for (const m of ["from", "innerJoin", "where", "groupBy", "orderBy"]) n[m] = () => n;
  n.then = (resolve: (v: unknown[]) => unknown) => resolve(rows);
  return n;
};
jest.mock("@/utils/db", () => ({ db: { select: () => node(queue.shift() ?? []), execute: async () => queue.shift() ?? [] } }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: async () => ({ userId: "u", organizationId: "org-1", orgPendingDeletion: false, project: { id: "proj-1", userRole: "project_viewer" } }),
  isAuthError: () => false,
}));
jest.mock("@/lib/creators", () => ({ loadCreators: async () => () => ({}) }));
jest.mock("@/lib/notification-providers/crypto", () => ({
  decryptNotificationProviderConfig: (config: unknown) => config,
  sanitizeConfigForClient: (t: unknown, config: unknown, o?: unknown) => sanitize(t, config, o),
}));

const mget = jest.fn(async (..._keys: string[]) => [] as Array<string | null>);
jest.mock("@/lib/queue", () => ({ getRedisConnection: async () => ({ mget: (...k: string[]) => mget(...k) }) }));

import { GET } from "./route";

it("health ignores deliveries older than 7 days, but last used still shows them", async () => {
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  queue.push([{ id: PROVIDER, type: "webhook", config: {}, projectId: "proj-1" }], [{ provider: PROVIDER, status: "failed", sentAt: old, responseStatus: 500, terminal: false }]);
  const [row] = await (await GET()).json();
  expect(row.health).toEqual({ state: "unknown", at: null });
  expect(row.lastUsed).toBe(old.toISOString());
});

it("A21: each channel carries its health from the newest delivery; channels without one are unknown", async () => {
  const sentAt = new Date(Date.now() - 60_000);
  queue.push(
    [{ id: PROVIDER, type: "webhook", config: {}, projectId: "proj-1" }, { id: OTHER, type: "slack", config: {}, projectId: "proj-1" }],
    [{ provider: PROVIDER, status: "failed", sentAt, responseStatus: 401, terminal: true }],
  );
  const rows = await (await GET()).json();
  expect(rows.find((r: { id: string }) => r.id === PROVIDER).health).toEqual({ state: "auth_failed", at: sentAt.toISOString() });
  expect(rows.find((r: { id: string }) => r.id === OTHER).health).toEqual({ state: "unknown", at: null });
});

it("a newer successful test clears an auth-failed badge", async () => {
  const failedAt = new Date(Date.now() - 60 * 60_000);
  const testedAt = new Date(Date.now() - 60_000);
  queue.push([{ id: PROVIDER, type: "webhook", config: {}, projectId: "proj-1" }], [{ provider: PROVIDER, status: "failed", sentAt: failedAt, responseStatus: 401, terminal: true }]);
  mget.mockResolvedValueOnce([JSON.stringify({ ok: true, responseStatus: 202, at: testedAt.toISOString() })]);
  const [row] = await (await GET()).json();
  expect(row.health).toEqual({ state: "ok", at: testedAt.toISOString() });
});

it("tells the sanitiser that a project viewer cannot edit, so webhook templates are withheld", async () => {
  queue.push([{ id: PROVIDER, type: "webhook", config: {}, projectId: "proj-1" }], []);
  await GET();
  expect(sanitize).toHaveBeenLastCalledWith("webhook", {}, { canEdit: false });
});

it("each channel carries its newest test result and what sends to it", async () => {
  const testedAt = new Date(Date.now() - 60_000);
  queue.push(
    [{ id: PROVIDER, type: "webhook", config: {}, projectId: "proj-1" }, { id: OTHER, type: "slack", config: {}, projectId: "proj-1" }],
    [],
    [{ id: PROVIDER, n: 2 }],
    [{ id: PROVIDER, n: 1 }],
    [{ channelIds: [OTHER], escalateChannelId: PROVIDER }],
    [{ steps: [{ targetType: "channel", targetId: PROVIDER, waitMinutes: 5 }, { targetType: "user", targetId: OTHER, waitMinutes: 5 }] }],
  );
  mget.mockResolvedValueOnce([JSON.stringify({ ok: false, responseStatus: 401, at: testedAt.toISOString() }), null]);
  const rows = await (await GET()).json();
  const byId = (id: string) => rows.find((r: { id: string }) => r.id === id);
  expect(byId(PROVIDER).lastTest).toEqual({ state: "auth_failed", at: testedAt.toISOString() });
  expect(byId(PROVIDER).usage).toEqual({ monitors: 2, jobs: 1, policy: true, onCall: true });
  expect(byId(OTHER).lastTest).toBeNull();
  expect(byId(OTHER).usage).toEqual({ monitors: 0, jobs: 0, policy: true });
});

it("last used is the newer of the alert delivery and an incident-policy page", async () => {
  const alertAt = new Date(Date.now() - 60 * 60_000);
  const pagedAt = new Date(Date.now() - 60_000);
  queue.push(
    [{ id: PROVIDER, type: "webhook", config: {}, projectId: "proj-1" }],
    [{ provider: PROVIDER, status: "sent", sentAt: alertAt, responseStatus: 200, terminal: false }],
    [],
    [],
    [],
    [],
    [{ provider: PROVIDER, at: pagedAt }],
  );
  const [row] = await (await GET()).json();
  expect(row.lastUsed).toBe(pagedAt.toISOString());
});
