/** @jest-environment node */

jest.mock("@/utils/db", () => ({ db: { select: jest.fn(), update: jest.fn(), query: { member: { findFirst: jest.fn() } }, transaction: jest.fn() } }));
jest.mock("@/lib/rbac/super-admin", () => ({ isSuperAdmin: jest.fn() }));
jest.mock("@/lib/auth-context", () => ({
  requireAuthContext: jest.fn().mockResolvedValue({ userId: "user-1", project: { id: "project" } }),
  isAuthError: jest.fn(),
}));
jest.mock("@/lib/queue", () => ({ getCapacityQueues: jest.fn(), assertExecutionQueueReady: jest.fn() }));
jest.mock("@/lib/cancellation-service", () => ({
  RUN_CANCELLATION_MARKER: "Cancellation requested by user",
  setCancellationSignal: jest.fn(),
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/capacity-manager", () => ({ getCapacityManager: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ canCancelRunInProject: jest.fn() }));

import { NextRequest } from "next/server";
import { db } from "@/utils/db";
import { setCancellationSignal } from "@/lib/cancellation-service";
import { isSuperAdmin } from "@/lib/rbac/super-admin";
import { requireAuthContext } from "@/lib/auth-context";
import { canCancelRunInProject } from "@/lib/rbac/middleware";
import { getCapacityQueues as getQueues, assertExecutionQueueReady } from "@/lib/queue";
import { logAuditEvent } from "@/lib/audit-logger";
import { getCapacityManager } from "@/lib/capacity-manager";
import { POST } from "./route";

describe("cancel run authorization", () => {
  it("returns 404 without signaling Redis when ownership cannot be established", async () => {
    (db.select as jest.Mock).mockReturnValue({
      from: jest.fn().mockReturnValue({
        leftJoin: jest.fn().mockReturnValue({
          where: jest.fn().mockReturnValue({
            limit: jest.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });

    const response = await POST(
      new NextRequest("http://localhost/api/runs/missing/cancel", {
        method: "POST",
      }),
      { params: Promise.resolve({ runId: "missing" }) },
    );

    expect(response.status).toBe(404);
    expect(setCancellationSignal).not.toHaveBeenCalled();
  });
});


it.each([false, true])("tenant membership gate respects super-admin=%s", async (superAdmin) => {
  jest.clearAllMocks();
  (isSuperAdmin as jest.Mock).mockResolvedValue(superAdmin);
  (canCancelRunInProject as jest.Mock).mockResolvedValue(true);
  (db.query.member.findFirst as jest.Mock).mockResolvedValue(null);
  (db.select as jest.Mock).mockReturnValue({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [{ jobId: "job", jobOrganizationId: "org", jobProjectId: "project", runStatus: "passed" }] }) }) }) });
  const response = await POST(new NextRequest("http://localhost/api/runs/4f87e7cf-200f-5ec1-8ce4-3edcb1590232/cancel", { method: "POST" }), { params: Promise.resolve({ runId: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232" }) });
  // A non-member gets the same 404 as a missing run (no existence oracle).
  expect(response.status).toBe(superAdmin ? 400 : 404);
  // A super admin reaches the ordinary terminal-run status check, without signaling it.
  expect(setCancellationSignal).not.toHaveBeenCalled();
  if (superAdmin) expect(db.query.member.findFirst).not.toHaveBeenCalled();
});

it("denies a project-scoped CLI token for another project's run, even for a super admin", async () => {
  jest.clearAllMocks();
  (requireAuthContext as jest.Mock).mockResolvedValueOnce({ userId: "user-1", isCliAuth: true, project: { id: "other-project" } });
  (isSuperAdmin as jest.Mock).mockResolvedValue(true);
  (canCancelRunInProject as jest.Mock).mockResolvedValue(true);
  (db.select as jest.Mock).mockReturnValue({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [{ jobId: "job", jobOrganizationId: "org", jobProjectId: "project", runStatus: "running" }] }) }) }) });
  const response = await POST(new NextRequest("http://localhost/api/runs/4f87e7cf-200f-5ec1-8ce4-3edcb1590232/cancel", { method: "POST" }), { params: Promise.resolve({ runId: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232" }) });
  expect(response.status).toBe(403);
  expect(setCancellationSignal).not.toHaveBeenCalled();
});

it("answers 404 to a session whose active project is not the run's, even for a super admin (SC-434)", async () => {
  jest.clearAllMocks();
  (requireAuthContext as jest.Mock).mockResolvedValueOnce({ userId: "user-1", isCliAuth: false, project: { id: "other-project" } });
  (isSuperAdmin as jest.Mock).mockResolvedValue(true);
  (canCancelRunInProject as jest.Mock).mockResolvedValue(true);
  (db.select as jest.Mock).mockReturnValue({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [{ jobId: "job", jobOrganizationId: "org", jobProjectId: "project", runStatus: "running" }] }) }) }) });
  const response = await POST(new NextRequest("http://localhost/api/runs/4f87e7cf-200f-5ec1-8ce4-3edcb1590232/cancel", { method: "POST" }), { params: Promise.resolve({ runId: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232" }) });
  expect(response.status).toBe(404);
  expect(canCancelRunInProject).not.toHaveBeenCalled();
  expect(setCancellationSignal).not.toHaveBeenCalled();
});

describe("cancellation drain", () => {
  const run = { runId: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", jobId: "job", jobOrganizationId: "org", jobProjectId: "project", runStatus: "running" };
  const set = jest.fn();
  const returning = jest.fn();
  const markerSet = jest.fn();
  const markerWhere = jest.fn();
  beforeEach(() => {
    jest.clearAllMocks();
    (requireAuthContext as jest.Mock).mockResolvedValue({ userId: "user-1", project: { id: "project" } });
    (isSuperAdmin as jest.Mock).mockResolvedValue(true);
    (canCancelRunInProject as jest.Mock).mockResolvedValue(true);
    (db.select as jest.Mock).mockReturnValue({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [run] }) }) }) });
    run.runStatus = "running";
    returning.mockResolvedValue([{ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232" }]);
    set.mockReturnValue({ where: jest.fn().mockReturnValue({ returning }) });
    (db.transaction as jest.Mock).mockImplementation(async callback => callback({ update: () => ({ set }) }));
    markerWhere.mockReset().mockResolvedValue(undefined);
    (db.update as jest.Mock).mockReturnValue({ set: markerSet.mockReturnValue({ where: markerWhere }) });
    (getCapacityManager as jest.Mock).mockResolvedValue({ removeFromQueuedSet: jest.fn().mockResolvedValue(false), releaseRunningSlot: jest.fn() });
  });
  async function cancel() {
    return POST(new NextRequest("http://localhost/api/runs/4f87e7cf-200f-5ec1-8ce4-3edcb1590232/cancel", { method: "POST" }), { params: Promise.resolve({ runId: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232" }) });
  }
  it("keeps an active worker nonterminal until its final report writes drain", async () => {
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", remove: async () => { throw new Error("Job is locked"); } }) } }, k6Queues: {} });
    const response = await cancel();
    expect(response.status).toBe(200);
    expect(setCancellationSignal).toHaveBeenCalledWith("4f87e7cf-200f-5ec1-8ce4-3edcb1590232");
    expect(set).toHaveBeenCalledWith({ errorDetails: "Cancellation requested by user" });
    expect(await response.json()).toMatchObject({ queueRemoved: false, cancellationComplete: false, message: "Cancellation requested; waiting for execution to stop" });
  });
  it("finalizes a run the app already marked running when its waiting job was never picked up", async () => {
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", remove: async () => undefined }) } }, k6Queues: {} });
    const response = await cancel();
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
    expect(await response.json()).toMatchObject({ message: "Run cancelled successfully", cancellationComplete: true, queueRemoved: true });
  });
  it("finalizes a run still waiting in the capacity queue", async () => {
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => null } }, k6Queues: {} });
    (getCapacityManager as jest.Mock).mockResolvedValue({ removeFromQueuedSet: jest.fn().mockResolvedValue(true), releaseRunningSlot: jest.fn() });
    const response = await cancel();
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
    expect(await response.json()).toMatchObject({ message: "Run cancelled successfully", queueRemoved: true });
  });
  it("treats a repeated cancel of an already cancelled run as a no-op", async () => {
    Object.assign(run, { runStatus: "error", runErrorDetails: "Cancellation requested by user" });
    const response = await cancel();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true, message: "Run cancelled successfully" });
    expect(setCancellationSignal).not.toHaveBeenCalled();
    expect(logAuditEvent).not.toHaveBeenCalled();
    delete (run as Record<string, unknown>).runErrorDetails;
  });
  it("persists the marker before touching the queue, and refuses (without removing anything) if it cannot", async () => {
    const remove = jest.fn();
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", remove }) } }, k6Queues: {} });
    markerWhere.mockRejectedValueOnce(new Error("db down"));
    const response = await cancel();
    expect(response.status).toBe(503);
    expect(remove).not.toHaveBeenCalled();
    expect(markerSet).toHaveBeenCalledWith({ errorDetails: "Cancellation requested by user" });
  });
  it("leaves a job a worker already handed back in the queue for the worker to finish", async () => {
    const remove = jest.fn();
    const releaseRunningSlot = jest.fn();
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", processedOn: Date.now(), remove }) } }, k6Queues: {} });
    (getCapacityManager as jest.Mock).mockResolvedValue({ removeFromQueuedSet: jest.fn().mockResolvedValue(false), releaseRunningSlot });
    const response = await cancel();
    expect(remove).not.toHaveBeenCalled();
    expect(releaseRunningSlot).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    expect(await response.json()).toMatchObject({ queueRemoved: false, message: "Cancellation requested; waiting for execution to stop" });
  });
  it("still marks the run when the worker signal cannot be persisted, and says a retry is needed to stop it", async () => {
    (setCancellationSignal as jest.Mock).mockRejectedValueOnce(new Error("Redis unavailable"));
    const response = await cancel();
    expect(response.status).toBe(202);
    expect(set).toHaveBeenCalledWith({ errorDetails: "Cancellation requested by user" });
    // A live job may still exist, so the run is not finalized on a guess.
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    expect(getQueues).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({ success: true, signalSent: false, message: expect.stringContaining("retry") });
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ signalSent: false, cancellationComplete: false }) }));
  });
  it("sends the signal on a retry once Redis is back, although the run already carries the marker", async () => {
    Object.assign(run, { runErrorDetails: "Cancellation requested by user" });
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "active", remove: async () => { throw new Error("Job is locked"); } }) } }, k6Queues: {} });
    const response = await cancel();
    delete (run as Record<string, unknown>).runErrorDetails;
    expect(response.status).toBe(200);
    expect(setCancellationSignal).toHaveBeenCalledWith("4f87e7cf-200f-5ec1-8ce4-3edcb1590232");
  });
  it("finalizes the first cancel of a run that no queue holds, since nothing will ever finish it", async () => {
    // The run is "running" in the database but its job is in neither BullMQ nor the capacity queue (it was
    // removed, finished, or never reached a queue). The stalled-run sweep would take about 80 minutes.
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => null } }, k6Queues: {} });
    const response = await cancel();
    expect(response.status).toBe(200);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
    expect(await response.json()).toMatchObject({ message: "Run cancelled successfully" });
  });
  it.each(["completed", "failed"])("treats a job that already %s in the queue as no job, and finalizes the run", async state => {
    const remove = jest.fn();
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", processedOn: Date.now(), getState: async () => state, remove }) } }, k6Queues: {} });
    const response = await cancel();
    // BullMQ keeps finished jobs, with processedOn set. That must not read as "a worker is still on it".
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
    expect(await response.json()).toMatchObject({ message: "Run cancelled successfully" });
    expect(remove).not.toHaveBeenCalled();
  });
  it("treats a finished k6 job the same way", async () => {
    (getQueues as jest.Mock).mockResolvedValue({
      playwrightQueues: { global: { getJob: async () => null } },
      k6Queues: { eu: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", processedOn: Date.now(), getState: async () => "failed", remove: jest.fn() }) } },
    });
    const response = await cancel();
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    expect(await response.json()).toMatchObject({ message: "Run cancelled successfully" });
  });
  describe("a k6 run", () => {
    const releaseRunningSlot = jest.fn();
    const k6Job = (remove: () => Promise<void>) => {
      (getCapacityManager as jest.Mock).mockResolvedValue({ removeFromQueuedSet: jest.fn().mockResolvedValue(false), releaseRunningSlot });
      (getQueues as jest.Mock).mockResolvedValue({
        playwrightQueues: { global: { getJob: async () => null } },
        k6Queues: { us: { getJob: async () => null }, eu: { getJob: async () => ({ id: run.runId, getState: async () => "waiting", remove }) } },
      });
    };

    it("is taken out of its region's queue and ended when no worker picked it up", async () => {
      const remove = jest.fn().mockResolvedValue(undefined);
      k6Job(remove);
      const response = await cancel();
      expect(remove).toHaveBeenCalledTimes(1);
      expect(releaseRunningSlot).toHaveBeenCalledWith("org", run.runId);
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
      expect(await response.json()).toMatchObject({ jobType: "k6", queueRemoved: true, cancellationComplete: true });
    });

    it.each([["Job run is locked by another worker", "k6"], ["redis timeout", "unknown"]])("is not ended, and keeps its slot, when the removal fails with %j", async (message, jobType) => {
      k6Job(async () => { throw new Error(message); });
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(releaseRunningSlot).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(await response.json()).toMatchObject({ jobType, queueRemoved: false, cancellationComplete: false });
    });
  });
  it("leaves an active job to its worker", async () => {
    const remove = jest.fn();
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", processedOn: Date.now(), getState: async () => "active", remove }) } }, k6Queues: {} });
    const response = await cancel();
    expect(remove).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    expect(await response.json()).toMatchObject({ message: "Cancellation requested; waiting for execution to stop" });
  });
  describe("which queues are searched", () => {
    it("includes disabled regions that still hold running work, so their run is not reported cancelled while it executes", async () => {
      // getCapacityQueues() lists k6 queues of regions that were disabled while work drains; getQueues() does not.
      const remove = jest.fn();
      (getQueues as jest.Mock).mockResolvedValue({
        playwrightQueues: { global: { getJob: async () => null } },
        k6Queues: { "retired-eu": { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", processedOn: Date.now(), getState: async () => "active", remove }) } },
      });
      const response = await cancel();
      expect(remove).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(await response.json()).toMatchObject({ jobType: "k6", message: "Cancellation requested; waiting for execution to stop" });
    });
  });

  describe("how a found job is read", () => {
    const findJob = (job: Record<string, unknown>) =>
      (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", ...job }) } }, k6Queues: {} });

    it.each(["delayed", "prioritized", "waiting-children"])(
      "removes a %s job no worker ever picked up, and finalizes",
      async state => {
        const remove = jest.fn().mockResolvedValue(undefined);
        findJob({ getState: async () => state, remove });
        const response = await cancel();
        expect(remove).toHaveBeenCalled();
        expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
        expect(await response.json()).toMatchObject({ queueRemoved: true, message: "Run cancelled successfully" });
      },
    );

    it.each(["delayed", "prioritized", "waiting", "unknown"])(
      "leaves a %s job a worker already picked up to that worker",
      async state => {
        const remove = jest.fn();
        findJob({ processedOn: Date.now(), getState: async () => state, remove });
        const response = await cancel();
        expect(remove).not.toHaveBeenCalled();
        expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
        expect(await response.json()).toMatchObject({ message: "Cancellation requested; waiting for execution to stop" });
      },
    );

    it("treats a job a worker locks between the state read and the removal as running", async () => {
      // getState said 'waiting', but the worker took the lock before remove(): BullMQ refuses with "locked".
      findJob({ getState: async () => "waiting", remove: async () => { throw new Error("Job run is locked by another worker"); } });
      const response = await cancel();
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(await response.json()).toMatchObject({ queueRemoved: false, message: "Cancellation requested; waiting for execution to stop" });
    });

    it("does not finalize when the job state cannot be read", async () => {
      findJob({ getState: async () => { throw new Error("redis timeout"); }, remove: jest.fn() });
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    });

    it("does not finalize when a k6 queue cannot be searched", async () => {
      (getQueues as jest.Mock).mockResolvedValue({
        playwrightQueues: { global: { getJob: async () => null } },
        k6Queues: { eu: { getJob: async () => { throw new Error("redis timeout"); } } },
      });
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    });
  });

  describe("capacity slots", () => {
    it("releases the slot of an unstarted job it removed", async () => {
      const releaseRunningSlot = jest.fn();
      (getCapacityManager as jest.Mock).mockResolvedValue({ removeFromQueuedSet: jest.fn().mockResolvedValue(false), releaseRunningSlot });
      (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", remove: async () => undefined }) } }, k6Queues: {} });
      await cancel();
      expect(releaseRunningSlot).toHaveBeenCalledWith("org", "4f87e7cf-200f-5ec1-8ce4-3edcb1590232");
    });

    it.each([
      ["a job that already finished", () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", processedOn: Date.now(), getState: async () => "failed", remove: jest.fn() })],
      ["no job anywhere", () => null],
    ])("does not release a slot for %s: its own completion already did, or it never held one", async (_name, job) => {
      const releaseRunningSlot = jest.fn();
      (getCapacityManager as jest.Mock).mockResolvedValue({ removeFromQueuedSet: jest.fn().mockResolvedValue(false), releaseRunningSlot });
      (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => job() } }, k6Queues: {} });
      const response = await cancel();
      expect(releaseRunningSlot).not.toHaveBeenCalled();
      expect(await response.json()).toMatchObject({ message: "Run cancelled successfully" });
    });
  });

  describe("when the queue cannot be inspected", () => {
    // The signal and marker are committed, so the run is being cancelled; but a live job may still exist,
    // so the run must not be finalized on a guess, and the caller must not be told the cancel failed.
    it("does not fail the request or finalize when the queues cannot be reached", async () => {
      (getQueues as jest.Mock).mockRejectedValue(new Error("redis down"));
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(set).toHaveBeenCalledWith({ errorDetails: "Cancellation requested by user" });
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(await response.json()).toMatchObject({ message: "Cancellation requested; waiting for execution to stop" });
    });
    it("marks the run without signaling, and without a second Redis wait, when Redis is down", async () => {
      (assertExecutionQueueReady as jest.Mock).mockRejectedValueOnce(new Error("queue_unavailable"));
      const response = await cancel();
      expect(response.status).toBe(202);
      expect(setCancellationSignal).not.toHaveBeenCalled();
      expect(markerSet).toHaveBeenCalledWith({ errorDetails: "Cancellation requested by user" });
      expect(assertExecutionQueueReady).toHaveBeenCalledTimes(1);
      expect(getQueues).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(await response.json()).toMatchObject({ signalSent: false });
    });
    it("skips the queues fast when Redis drops after the signal, still answering 200 with the DB marker", async () => {
      (assertExecutionQueueReady as jest.Mock)
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("queue_unavailable"));
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(getQueues).not.toHaveBeenCalled();
      expect(set).toHaveBeenCalledWith({ errorDetails: "Cancellation requested by user" });
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(await response.json()).toMatchObject({ message: "Cancellation requested; waiting for execution to stop" });
    });
    it("does not finalize when the lookup of a job fails", async () => {
      (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => { throw new Error("timeout"); } } }, k6Queues: {} });
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    });
    it("does not finalize when the capacity queue cannot be checked", async () => {
      (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => null } }, k6Queues: {} });
      (getCapacityManager as jest.Mock).mockResolvedValue({ removeFromQueuedSet: jest.fn().mockRejectedValue(new Error("redis down")), releaseRunningSlot: jest.fn() });
      const response = await cancel();
      expect(response.status).toBe(200);
      expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
      expect(await response.json()).toMatchObject({ message: "Cancellation requested; waiting for execution to stop" });
    });
  });
  it("finalizes on retry when an earlier attempt removed the job and wrote the marker but did not finish", async () => {
    Object.assign(run, { runErrorDetails: "Cancellation requested by user" });
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => null } }, k6Queues: {} });
    const response = await cancel();
    delete (run as Record<string, unknown>).runErrorDetails;
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
    expect(await response.json()).toMatchObject({ message: "Run cancelled successfully" });
  });
  it("keeps a running callback protected when its unlocked queue entry was removed", async () => {
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", processedOn: Date.now(), remove: async () => undefined }) } }, k6Queues: {} });
    const response = await cancel();
    expect(set).toHaveBeenCalledWith({ errorDetails: "Cancellation requested by user" });
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
    expect(await response.json()).toMatchObject({ message: "Cancellation requested; waiting for execution to stop" });
  });
  it("does not report completion when an execution claim wins the queued-state comparison", async () => {
    run.runStatus = "queued";
    returning.mockResolvedValue([]);
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", remove: async () => undefined }) } }, k6Queues: {} });
    const response = await cancel();
    expect(await response.json()).toMatchObject({ message: "Cancellation requested; waiting for execution to stop" });
  });
  it("completes cancellation when the queued job was removed", async () => {
    run.runStatus = "queued";
    (getQueues as jest.Mock).mockResolvedValue({ playwrightQueues: { global: { getJob: async () => ({ id: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232", getState: async () => "waiting", remove: async () => undefined }) } }, k6Queues: {} });
    const response = await cancel();
    expect(response.status).toBe(200);
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "error", completedAt: expect.any(Date) }));
    expect(await response.json()).toMatchObject({ queueRemoved: true });
  });
});

it("answers 404, like a missing run, when the run's organization cannot be resolved", async () => {
  jest.clearAllMocks();
  (db.select as jest.Mock).mockReturnValue({ from: () => ({ leftJoin: () => ({ where: () => ({ limit: async () => [{ jobId: null, runProjectId: null, jobOrganizationId: null, runStatus: "running" }] }) }) }) });
  const response = await POST(new NextRequest("http://localhost/api/runs/4f87e7cf-200f-5ec1-8ce4-3edcb1590232/cancel", { method: "POST" }), { params: Promise.resolve({ runId: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232" }) });
  expect(response.status).toBe(404);
  expect(setCancellationSignal).not.toHaveBeenCalled();
});

it("does not return internal error text when the cancellation fails", async () => {
  jest.clearAllMocks();
  (db.select as jest.Mock).mockImplementation(() => { throw new Error("Failed query: select stored-value"); });
  const response = await POST(new NextRequest("http://localhost/api/runs/4f87e7cf-200f-5ec1-8ce4-3edcb1590232/cancel", { method: "POST" }), { params: Promise.resolve({ runId: "4f87e7cf-200f-5ec1-8ce4-3edcb1590232" }) });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "Failed to cancel run" });
});
