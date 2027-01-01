/** @jest-environment node */
jest.mock("@/lib/deletion/org-state");
jest.mock("@/utils/db", () => ({ db: { query: { monitors: { findFirst: jest.fn() } }, update: jest.fn(), transaction: jest.fn() } }));
jest.mock("@/lib/auth-context", () => {
  class AuthError extends Error {
    status = 401;
  }
  return {
    authErrorStatus: (e: { status?: number }) => (e?.status === 403 ? 403 : 401),
    requireAuthContext: jest.fn(async () => ({ userId: "user", project: { id: "p" }, isCliAuth: false })),
    isAuthError: (e: unknown) => e instanceof AuthError,
    AuthError,
  };
});
jest.mock("@/lib/rbac/middleware", () => ({ hasPermissionForUser: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
const monitorResumeBlockedResponse = jest.fn();
jest.mock("@/lib/execution/trial-interval-response", () => ({
  monitorResumeBlockedResponse: (...a: unknown[]) => monitorResumeBlockedResponse(...a),
  ensureSubscribedForResume: (...a: unknown[]) => ensureSubscribedForResume(...a),
  subscriptionDeniedResponse: (e: { denied?: boolean }) => (e?.denied ? Response.json({ error: "Trial ended" }, { status: 402 }) : null),
}));
const ensureSubscribedForResume = jest.fn();
const withResumeWithinPlan = jest.fn();
jest.mock("@/lib/middleware/plan-enforcement", () => ({
  ...jest.requireActual("@/lib/middleware/plan-enforcement"),
  withResumeWithinPlan: (...a: unknown[]) => withResumeWithinPlan(...a),
}));
const assertAgentMonitorRunnable = jest.fn();
jest.mock("@/lib/monitor-write", () => ({ ...jest.requireActual("@/lib/monitor-write"), assertAgentMonitorRunnable: (...a: unknown[]) => assertAgentMonitorRunnable(...a) }));
import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { db } from "@/utils/db";
import { requireAuthContext } from "@/lib/auth-context";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { logAuditEvent } from "@/lib/audit-logger";
import { PATCH } from "./route";

const patch = (status: string) =>
  PATCH(new NextRequest("http://localhost/api/monitors/m/status", { method: "PATCH", body: JSON.stringify({ status }) }), {
    params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000002" }),
  });

beforeEach(() => {
  jest.clearAllMocks();
  monitorResumeBlockedResponse.mockResolvedValue(null);
  // A resume runs its write on the plan-limit transaction; the stub hands it the mocked db transaction.
  withResumeWithinPlan.mockImplementation(async (_org: string, _resource: string, _id: string, write: (tx: unknown) => Promise<unknown>) => ({
    ok: true,
    value: await (db.transaction as jest.Mock)(write),
  }));
});

it.each([{ organizationId: null, projectId: "p" }, { organizationId: "org", projectId: null }])("does not mutate a monitor with missing scope", async (scope) => {
  jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "monitor", ...scope } as never);
  const response = await PATCH(new NextRequest("http://localhost/api/monitors/monitor/status", { method: "PATCH", body: JSON.stringify({ status: "paused" }) }), { params: Promise.resolve({ id: "monitor" }) });
  expect(response.status).toBe(404);
  expect(db.update).not.toHaveBeenCalled();
});

it("answers 404 for a CLI token scoped to another project, so it cannot tell the monitor exists", async () => {
  jest.mocked(requireAuthContext).mockResolvedValueOnce({ userId: "user", project: { id: "p" }, isCliAuth: true } as never);
  jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "other", status: "paused" } as never);
  expect((await patch("up")).status).toBe(404);
  expect(db.update).not.toHaveBeenCalled();
});

it("answers 404 and writes nothing for a monitor in another project (SC-434)", async () => {
  jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "other", status: "paused" } as never);
  expect((await patch("up")).status).toBe(404);
  expect(hasPermissionForUser).not.toHaveBeenCalled();
  expect(db.update).not.toHaveBeenCalled();
});

it("refuses to resume an agent-test monitor while workers are pending: 503 AGENT_WORKERS_PENDING, nothing written", async () => {
  const { ExecutionQueueError } = jest.requireActual("@/lib/execution-errors");
  jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "p", status: "paused" } as never);
  jest.mocked(hasPermissionForUser).mockResolvedValue(true);
  assertAgentMonitorRunnable.mockRejectedValueOnce(new ExecutionQueueError("agent_workers_pending", "pending"));
  const response = await patch("up");
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBeTruthy();
  expect((await response.json()).code).toBe("AGENT_WORKERS_PENDING");
  expect(db.update).not.toHaveBeenCalled();
  expect(db.transaction).not.toHaveBeenCalled();
});

it("does not gate a pause", async () => {
  jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "p", status: "up" } as never);
  jest.mocked(hasPermissionForUser).mockResolvedValue(true);
  await patch("paused").catch(() => undefined);
  expect(assertAgentMonitorRunnable).not.toHaveBeenCalled();
});

it("refuses to resume a paused monitor without a plan (c9)", async () => {
  jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "p", status: "paused" } as never);
  jest.mocked(hasPermissionForUser).mockResolvedValue(true);
  monitorResumeBlockedResponse.mockResolvedValue(Response.json({ error: "Active subscription required." }, { status: 402 }));
  const response = await patch("up");
  expect(response.status).toBe(402);
  expect(monitorResumeBlockedResponse).toHaveBeenCalledWith("org", "paused", { status: "up" });
  expect(db.update).not.toHaveBeenCalled();
});

const deleteScheduledMonitor = jest.fn(async (..._a: unknown[]) => true);
const scheduleMonitor = jest.fn(async () => "sched-new");
jest.mock("@/lib/monitor-scheduler", () => ({
  removeScheduledMonitor: (...a: unknown[]) => (deleteScheduledMonitor as jest.Mock)(...a),
  scheduleMonitor: (...a: unknown[]) => (scheduleMonitor as jest.Mock)(...a),
}));

describe("schedule is reconciled to the committed state", () => {
  beforeEach(() => {
    jest.mocked(hasPermissionForUser).mockResolvedValue(true);
    (db.update as jest.Mock).mockReturnValue({ set: jest.fn(() => ({ where: jest.fn() })) });
  });
  const base = { id: "m", organizationId: "org", projectId: "p", frequencyMinutes: 5, type: "website", target: "https://e.com", config: {}, enabled: true };
  // First transaction is the status write; a later one is the reconcile, which reads the committed row.
  const useDb = (written: object, committed: object) => {
    const tx = () => ({
      execute: jest.fn(),
      select: () => ({ from: () => ({ where: () => ({ for: async (mode: string) => (mode === "share" ? [{ id: "p" }] : [committed]) }) }) }),
      update: () => ({ set: jest.fn(() => ({ where: () => Object.assign(Promise.resolve(), { returning: async () => [written] }) })) }),
    });
    (db.transaction as jest.Mock).mockImplementation(async (cb: (t: unknown) => unknown) => cb(tx()));
  };
  const stored = (status: string, extra: object = {}) =>
    jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ ...base, status, scheduledJobId: "old", ...extra } as never);

  it("removes the schedule after a pause commits", async () => {
    stored("up");
    useDb({ ...base, status: "paused" }, { ...base, status: "paused", enabled: false, scheduledJobId: "old" });
    expect((await patch("paused")).status).toBe(200);
    expect(deleteScheduledMonitor).toHaveBeenCalledWith("old", expect.any(AbortSignal));
    expect(scheduleMonitor).not.toHaveBeenCalled();
  });

  it("schedules after a resume commits", async () => {
    stored("paused");
    useDb({ ...base, status: "pending" }, { ...base, status: "pending", scheduledJobId: null });
    expect((await patch("pending")).status).toBe(200);
    expect(scheduleMonitor).toHaveBeenCalledWith(expect.objectContaining({ monitorId: expect.any(String), frequencyMinutes: 5 }), expect.any(AbortSignal));
    expect(deleteScheduledMonitor).not.toHaveBeenCalled();
  });

  it("records the status a resume was stored with, not the one asked for", async () => {
    stored("paused");
    useDb({ ...base, status: "pending" }, { ...base, status: "pending", scheduledJobId: null });
    expect((await patch("up")).status).toBe(200);
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "monitor_resumed", metadata: expect.objectContaining({ previousStatus: "paused", newStatus: "pending" }) }));
  });

  it("follows the committed row when a concurrent resume committed after this pause", async () => {
    // This request paused, but a later resume already committed: the reconcile must schedule, not delete.
    stored("up");
    useDb({ ...base, status: "paused" }, { ...base, status: "up", scheduledJobId: null });
    expect((await patch("paused")).status).toBe(200);
    expect(scheduleMonitor).toHaveBeenCalledTimes(1);
    expect(deleteScheduledMonitor).not.toHaveBeenCalled();
  });

  it("follows the committed row when a concurrent pause committed after this resume", async () => {
    stored("paused");
    useDb({ ...base, status: "pending" }, { ...base, status: "paused", enabled: false, scheduledJobId: "x" });
    expect((await patch("pending")).status).toBe(200);
    expect(deleteScheduledMonitor).toHaveBeenCalledWith("x", expect.any(AbortSignal));
    expect(scheduleMonitor).not.toHaveBeenCalled();
  });

  it("a failed scheduler delete gives 503, keeps scheduledJobId, and a retry converges", async () => {
    stored("up");
    const clears: unknown[] = [];
    const committed = { ...base, status: "paused", enabled: false, scheduledJobId: "old" };
    (db.transaction as jest.Mock).mockImplementation(async (cb: (t: unknown) => unknown) => {
      const pending: unknown[] = [];
      const result = await cb({
        execute: jest.fn(),
        select: () => ({ from: () => ({ where: () => ({ for: async (mode: string) => (mode === "share" ? [{ id: "p" }] : [committed]) }) }) }),
        update: () => ({ set: jest.fn((v: unknown) => ({ where: () => { pending.push(v); return Object.assign(Promise.resolve(), { returning: async () => [{ ...base, status: "paused" }] }); } })) }),
      });
      clears.push(...pending.filter((v) => (v as { scheduledJobId?: unknown }).scheduledJobId === null));
      return result;
    });
    deleteScheduledMonitor.mockRejectedValueOnce(new Error("redis down"));
    const failed = await patch("paused");
    expect(failed.status).toBe(503);
    expect((await failed.json()).error).toMatch(/Retry/);
    expect(clears).toHaveLength(0); // scheduledJobId was not cleared
    // The first write committed, so the stored row now reads paused (still holding its job id).
    stored("paused");
    const retry = await patch("paused");
    expect(retry.status).toBe(200);
    expect(deleteScheduledMonitor).toHaveBeenLastCalledWith("old", expect.any(AbortSignal)); // job removed
    expect(clears).toHaveLength(1); // scheduledJobId cleared
  });

  it.each([
    ["delete", "paused", { status: "paused", enabled: false, scheduledJobId: "old" }, deleteScheduledMonitor],
    ["schedule", "up", { status: "up", scheduledJobId: null }, scheduleMonitor],
  ] as const)("a hung scheduler %s gives 503 within the deadline, keeps scheduledJobId, and a retry converges", async (_n, status, committedExtra, fn) => {
    stored(status);
    const clears: unknown[] = [];
    const committed = { ...base, ...committedExtra };
    (db.transaction as jest.Mock).mockImplementation(async (cb: (t: unknown) => unknown) => {
      const pending: unknown[] = [];
      const result = await cb({
        execute: jest.fn(),
        select: () => ({ from: () => ({ where: () => ({ for: async (mode: string) => (mode === "share" ? [{ id: "p" }] : [committed]) }) }) }),
        update: () => ({ set: jest.fn((v: unknown) => ({ where: () => { pending.push(v); return Object.assign(Promise.resolve(), { returning: async () => [{ ...base, status }] }); } })) }),
      });
      clears.push(...pending.filter((v) => "scheduledJobId" in (v as object)));
      return result;
    });
    let signal: AbortSignal | undefined;
    (fn as jest.Mock).mockImplementationOnce((...a: unknown[]) => {
      signal = a.find((x) => x instanceof AbortSignal) as AbortSignal;
      return new Promise(() => {}); // never settles
    });
    jest.useFakeTimers();
    try {
      let code: number | undefined;
      const pending = patch(status).then((r) => { code = r.status; });
      await jest.advanceTimersByTimeAsync(2499);
      expect(code).toBeUndefined(); // still within the deadline
      await jest.advanceTimersByTimeAsync(2);
      await pending;
      expect(code).toBe(503);
      expect(signal?.aborted).toBe(true); // the abandoned call is fenced from mutating the queue
    } finally {
      jest.useRealTimers();
    }
    // A failed removal keeps the job id; a failed schedule marks the monitor unscheduled so a retry repairs it.
    const afterFailure = fn === scheduleMonitor ? 1 : 0;
    expect(clears).toHaveLength(afterFailure);
    expect((await patch(status)).status).toBe(200); // retry converges
    expect(clears).toHaveLength(afterFailure + 1);
  });

  it("a hung fallback delete by monitor id (no job under scheduledJobId) also gives 503", async () => {
    stored("paused");
    useDb({ ...base, status: "paused" }, { ...base, status: "paused", enabled: false, scheduledJobId: "old" });
    deleteScheduledMonitor.mockResolvedValueOnce(false).mockImplementationOnce(() => new Promise(() => {}));
    jest.useFakeTimers();
    try {
      let code: number | undefined;
      const pending = patch("paused").then((r) => { code = r.status; });
      await jest.advanceTimersByTimeAsync(2501);
      await pending;
      expect(code).toBe(503);
    } finally {
      jest.useRealTimers();
    }
  });

  it("a DB statement timeout while clearing scheduledJobId gives 503, and the timeouts are set first", async () => {
    stored("paused");
    const executed: string[] = [];
    const committed = { ...base, status: "paused", enabled: false, scheduledJobId: "old" };
    let n = 0;
    (db.transaction as jest.Mock).mockImplementation(async (cb: (t: unknown) => unknown) =>
      cb({
        execute: jest.fn(async (q: { queryChunks: unknown[] }) => { executed.push(JSON.stringify(q.queryChunks)); }),
        select: () => ({ from: () => ({ where: () => ({ for: async (mode: string) => (mode === "share" ? [{ id: "p" }] : [committed]) }) }) }),
        update: () => ({
          set: () => ({
            where: () => {
              // First update is the status write; the second is the reconcile's scheduledJobId clear.
              if (++n === 2) return Promise.reject(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
              return Object.assign(Promise.resolve(), { returning: async () => [{ ...base, status: "paused" }] });
            },
          }),
        }),
      }),
    );
    const response = await patch("paused");
    expect(response.status).toBe(503);
    const reconcileStart = executed.findIndex((q) => q.includes("lock_timeout"));
    expect(executed[reconcileStart]).toContain("2s");
    expect(executed[reconcileStart + 1]).toContain("statement_timeout");
    expect(executed[reconcileStart + 2]).toContain("pg_advisory_xact_lock");
  });

  it("the paused path's two scheduler calls share one budget", async () => {
    stored("paused");
    useDb({ ...base, status: "paused" }, { ...base, status: "paused", enabled: false, scheduledJobId: "old" });
    // First call burns 2s and finds no job; the fallback then has only ~0.5s left and hangs.
    deleteScheduledMonitor
      .mockImplementationOnce(() => new Promise((r) => setTimeout(() => r(false), 2000)))
      .mockImplementationOnce(() => new Promise(() => {}));
    jest.useFakeTimers();
    try {
      let code: number | undefined;
      const pending = patch("paused").then((r) => { code = r.status; });
      await jest.advanceTimersByTimeAsync(2499);
      expect(code).toBeUndefined();
      await jest.advanceTimersByTimeAsync(2);
      await pending;
      expect(code).toBe(503); // 2.5s total, not 2s + 2s
    } finally {
      jest.useRealTimers();
    }
  });

  it("reconciles even when the pre-write read says the status did not change", async () => {
    // The request read "paused" and asks for "paused" while a concurrent resume committed: the row decides.
    stored("paused");
    useDb({ ...base, status: "paused" }, { ...base, status: "up", scheduledJobId: null });
    expect((await patch("paused")).status).toBe(200);
    expect(scheduleMonitor).toHaveBeenCalledTimes(1);
  });
});

it.each(["error", "maintenance", "bogus", ""])("rejects status %p before any lookup", async (status) => {
  const response = await patch(status);
  expect(response.status).toBe(400);
  expect(db.query.monitors.findFirst).not.toHaveBeenCalled();
});

it("keeps a 403 AuthError as 403", async () => {
  const { AuthError } = jest.requireMock("@/lib/auth-context");
  jest.mocked(requireAuthContext).mockRejectedValueOnce(Object.assign(new AuthError("no access"), { status: 403 }));
  expect((await patch("paused")).status).toBe(403);
});

it("answers 401 for an auth failure instead of 500 (c20)", async () => {
  const { AuthError } = jest.requireMock("@/lib/auth-context");
  jest.mocked(requireAuthContext).mockRejectedValueOnce(new AuthError("expired"));
  expect((await patch("paused")).status).toBe(401);
});

function lockedTx(liveProjects: unknown[], updated: unknown[] = []) {
  const wheres: string[] = [];
  const forShare = jest.fn(async () => liveProjects);
  const update = jest.fn(() => ({ set: () => ({ where: () => Object.assign(Promise.resolve(), { returning: async () => updated }) }) }));
  (db.transaction as jest.Mock).mockImplementation(async (cb: (tx: unknown) => unknown) =>
    cb({
      execute: jest.fn(),
      select: () => ({
        from: () => ({
          where: (condition: SQL) => {
            wheres.push(new PgDialect().sqlToQuery(condition).sql);
            return { for: forShare };
          },
        }),
      }),
      update,
    }),
  );
  return { wheres, forShare, update };
}

describe("locked status write", () => {
  beforeEach(() => {
    jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "p", status: "paused" } as never);
    jest.mocked(hasPermissionForUser).mockResolvedValue(true);
  });

  it("locks only a live project row before writing", async () => {
    const { wheres, forShare } = lockedTx([]);
    const response = await patch("up");
    expect(forShare).toHaveBeenCalledWith("share");
    expect(wheres[0]).toContain(`"projects"."status" <> $`);
    expect(response.status).toBe(404);
  });

  it("updates the monitor when its project is live", async () => {
    const { update } = lockedTx([{ id: "p" }], [{ id: "m", name: "M", organizationId: "org", projectId: "p", status: "up" }]);
    const response = await patch("up");
    expect(update).toHaveBeenCalled();
    expect(response.status).toBe(200);
  });
});

describe("resuming under the plan limit", () => {
  beforeEach(() => {
    jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "p", status: "paused" } as never);
    jest.mocked(hasPermissionForUser).mockResolvedValue(true);
  });

  it("answers 403 and does not write when the plan has no free slot", async () => {
    withResumeWithinPlan.mockResolvedValue({ ok: false, denied: { allowed: false, error: "Your plus plan allows 5 active monitors.", limit: 5, upgrade: "pro" } });
    const response = await patch("up");
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "plan_limit", limit: 5, upgrade: "pro" });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("answers 402 when a concurrent trial end made the monitor paused after the pre-lock read", async () => {
    withResumeWithinPlan.mockRejectedValue(Object.assign(new Error("Trial ended"), { denied: true }));
    const response = await patch("up");
    expect(response.status).toBe(402);
    const guard = withResumeWithinPlan.mock.calls[0][4] as (tx: unknown) => Promise<void>;
    // On the connection that holds the locks.
    const tx = {};
    await guard(tx);
    expect(ensureSubscribedForResume).toHaveBeenCalledWith("org", tx);
    expect(ensureSubscribedForResume.mock.calls[0][1]).toBe(tx);
  });

  it("answers 503 when the plan-limit lock is busy", async () => {
    withResumeWithinPlan.mockResolvedValue({ ok: false, busy: true });
    const response = await patch("up");
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("2");
  });

  it("uses the lock even when the monitor was read as active (a concurrent pause makes that read stale)", async () => {
    jest.mocked(db.query.monitors.findFirst).mockResolvedValue({ id: "m", organizationId: "org", projectId: "p", status: "up" } as never);
    lockedTx([{ id: "p" }], [{ id: "m", name: "M", organizationId: "org", projectId: "p", status: "up" }]);
    const response = await patch("up");
    expect(response.status).toBe(200);
    expect(withResumeWithinPlan).toHaveBeenCalledWith("org", "monitor", "00000000-0000-4000-8000-000000000002", expect.any(Function), expect.any(Function));
  });

  it("does not take a plan slot to pause", async () => {
    lockedTx([{ id: "p" }], [{ id: "m", name: "M", organizationId: "org", projectId: "p", status: "paused" }]);
    const response = await patch("paused");
    expect(response.status).toBe(200);
    expect(withResumeWithinPlan).not.toHaveBeenCalled();
  });
});
