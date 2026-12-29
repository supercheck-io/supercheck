/** @jest-environment node */

jest.mock("@bull-board/api", () => ({ createBullBoard: jest.fn() }));
jest.mock("@bull-board/api/bullMQAdapter", () => ({
  BullMQAdapter: jest.fn((queue) => ({ queue })),
}));
jest.mock("@/lib/session", () => ({ getCurrentUser: jest.fn() }));
// isSuperAdmin is the role plus, on Cloud, two-factor; "no-2fa" has the role without two-factor.
jest.mock("@/lib/rbac/super-admin", () => ({
  isSuperAdmin: async () => {
    const current = await (jest.requireMock("@/lib/session") as { getCurrentUser: () => Promise<{ id?: string; role?: string } | null> }).getCurrentUser();
    return current?.role === "super_admin" && current.id !== "no-2fa";
  },
}));
jest.mock("@/lib/rbac/permissions", () => ({
  Role: { SUPER_ADMIN: "super_admin" },
}));
jest.mock("@/lib/location-registry", () => ({
  getAllEnabledLocationCodes: jest.fn(),
}));
jest.mock("bullmq", () => ({ Queue: jest.fn() }));
jest.mock("@/lib/queue", () => ({
  getQueues: jest.fn(),
  getRedisConnection: jest.fn(async () => ({})),
  getCapacityQueues: jest.fn(),
  getQueueLocationSignature: jest.fn(),
  invalidateQueueMaps: jest.fn(),
  locationCodesSignature: (codes: string[]) => [...codes].sort().join("\0"),
}));

jest.mock("@/sre/lib/background-alert-triage-queue", () => ({
  getSreAlertTriageQueue: jest.fn(async () => ({ name: "sre-alert-triage" })),
}));

jest.mock("@/lib/status-page-scheduler", () => ({ getStatusPageQueue: jest.fn() }));
jest.mock("@/lib/sre/incident-renotify", () => ({ getIncidentRenotifyQueue: jest.fn() }));
jest.mock("@/lib/mobile/push-queue", () => ({ getMobilePushQueue: jest.fn() }));
import { getSreAlertTriageQueue } from "@/sre/lib/background-alert-triage-queue";
import { getStatusPageQueue } from "@/lib/status-page-scheduler";
import { getIncidentRenotifyQueue } from "@/lib/sre/incident-renotify";
import { createBullBoard } from "@bull-board/api";
import type { BullBoardQueues, BullBoardRequest } from "@bull-board/api/typings/app";
import { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/session";
import { getAllEnabledLocationCodes } from "@/lib/location-registry";
import {
  getQueues,
  getCapacityQueues,
  getQueueLocationSignature,
  invalidateQueueMaps,
} from "@/lib/queue";
import { getBullBoardState, invalidateBullBoard } from "@/lib/bull-board/state";
import type { NextBullBoardAdapter } from "@/lib/bull-board/next-adapter";
import { GET, POST, PUT, PATCH, DELETE } from "./route";
import { promises as fs } from "node:fs";

const mockCreateBullBoard = createBullBoard as jest.Mock;
const mockGetCurrentUser = getCurrentUser as jest.Mock;
const mockGetEnabledCodes = getAllEnabledLocationCodes as jest.Mock;
const mockGetQueues = getQueues as jest.Mock;
const mockGetSignature = getQueueLocationSignature as jest.Mock;
const mockInvalidateQueues = invalidateQueueMaps as jest.Mock;
const boardScope = globalThis as typeof globalThis & {
  __SUPERCHECK_BULL_BOARD_STATE__?: unknown;
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function queuesFor(codes: string[]) {
  const queue = (name: string) => ({ name });
  return {
    playwrightQueues: { global: queue("playwright") },
    k6Queues: Object.fromEntries(["global", ...codes].map((code) => [code, queue(`k6-${code}`)])),
    monitorExecutionQueue: Object.fromEntries(codes.map((code) => [code, queue(`monitor-${code}`)])),
    jobSchedulerQueue: queue("job-scheduler"),
    monitorSchedulerQueue: queue("monitor-scheduler"),
    dataLifecycleCleanupQueue: queue("data-lifecycle"),
    dataLifecycleUrgentQueue: queue("data-lifecycle-urgent"),
  };
}

function poll(handler = GET) {
  return handler(
    new NextRequest("http://localhost/api/admin/queues/api/queues"),
    { params: Promise.resolve({ path: ["api", "queues"] }) },
  );
}

describe("Bull Board replica state", () => {
  let enabledCodes: string[];
  let queueSignature: string;

  beforeEach(() => {
    delete boardScope.__SUPERCHECK_BULL_BOARD_STATE__;
    jest.resetAllMocks();
    enabledCodes = ["eu"];
    (getSreAlertTriageQueue as jest.Mock).mockResolvedValue({ name: "sre-alert-triage" });
    (getStatusPageQueue as jest.Mock).mockReturnValue({ name: "status-page-jobs" });
    (getIncidentRenotifyQueue as jest.Mock).mockReturnValue({ name: "sre-incident-renotify" });
    queueSignature = "eu";
    mockGetCurrentUser.mockResolvedValue({ id: "admin", role: "super_admin" });
    mockGetEnabledCodes.mockImplementation(async () => enabledCodes);
    mockGetSignature.mockImplementation(() => queueSignature);
    mockGetQueues.mockImplementation(async () => queuesFor(enabledCodes));
    (getCapacityQueues as jest.Mock).mockImplementation(async () => ({ k6Queues: queuesFor(enabledCodes).k6Queues }));
    mockInvalidateQueues.mockImplementation(async () => {
      queueSignature = [...enabledCodes].sort().join("\0");
    });
    const { BullMQAdapter } = jest.requireMock("@bull-board/api/bullMQAdapter");
    BullMQAdapter.mockImplementation((queue: { name: string }) => ({ queue }));
    // Board-only queues are built on every poll, so each test (also run alone) needs a working Queue.
    jest.requireMock("bullmq").Queue.mockImplementation((name: string) => ({ name, on: jest.fn() }));
    mockCreateBullBoard.mockImplementation((options: {
      queues: Array<{ queue: { name: string } }>;
      serverAdapter: NextBullBoardAdapter;
    }) => {
      options.serverAdapter
        .setQueues(Object.fromEntries(options.queues.map((adapter) => [adapter.queue.name, adapter])) as unknown as BullBoardQueues)
        .setViewsPath("/unused/views")
        .setStaticPath("/static", "/unused/assets")
        .setEntryRoute({ method: "get", route: "/", handler: () => ({ name: "index", params: {} }) })
        .setApiRoutes([{
          method: "get",
          route: "/api/queues",
          handler: async ({ queues }: BullBoardRequest) => ({ status: 200, body: { queues: Object.keys(queues) } }),
        }])
        .setErrorHandler(() => ({ status: 500, body: { error: "board error" } }));
    });
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    delete boardScope.__SUPERCHECK_BULL_BOARD_STATE__;
    jest.restoreAllMocks();
  });

  it("lists the incident, status page and re-notify queues and no email template queue", async () => {
    const { BullMQAdapter } = jest.requireMock("@bull-board/api/bullMQAdapter");
    await poll();
    const labels = Object.fromEntries(
      BullMQAdapter.mock.calls.map(([queue, opts]: [{ name: string }, { displayName: string }]) => [queue.name, opts?.displayName]),
    );
    expect(labels["sre-alert-triage"]).toBe("Incident Events");
    expect(labels["status-page-jobs"]).toBe("Status Page Jobs");
    expect(labels["sre-incident-renotify"]).toBe("Incident Sweep");
    expect(Object.keys(labels)).not.toContain("email-template");
  });

  it("hands each board handler the UI config it reads", async () => {
    await poll();
    const { apiRoutes, uiConfig } = getBullBoardState().cachedState!;
    const handler = jest.spyOn(apiRoutes[0], "handler");
    await poll();
    expect(uiConfig).toBeDefined();
    expect(handler).toHaveBeenCalledWith(expect.objectContaining({ uiConfig }));
  });

  it("registers the purge and setup scan queues and locks capacity-coupled queues read-only", async () => {
    const { BullMQAdapter } = jest.requireMock("@bull-board/api/bullMQAdapter");
    await poll();
    const options: Array<{ displayName: string; readOnlyMode?: boolean }> = BullMQAdapter.mock.calls.map(([, opts]: [unknown, never]) => opts);
    const names = options.map((opts) => opts.displayName);
    expect(names).toEqual(expect.arrayContaining(["Deletion Purge", "Setup Scan"]));
    const coupled = options.filter((opts) => /^(Playwright|k6|Monitor) Execution/.test(opts.displayName));
    expect(coupled.length).toBeGreaterThan(0);
    for (const opts of coupled) expect(opts.readOnlyMode).toBe(true);
    expect(options.find((opts) => opts.displayName === "Incident Sweep")?.readOnlyMode).toBeUndefined();
  });

  it("still lists the status page and re-notify queues when the board is built before their schedulers start", async () => {
    (getStatusPageQueue as jest.Mock).mockReturnValue(undefined);
    (getIncidentRenotifyQueue as jest.Mock).mockReturnValue(undefined);
    const { BullMQAdapter } = jest.requireMock("@bull-board/api/bullMQAdapter");
    await poll();
    const names = BullMQAdapter.mock.calls.map(([queue]: [{ name: string }]) => queue.name);
    expect(names).toEqual(expect.arrayContaining(["status-page-jobs", "sre-incident-renotify"]));
  });

  describe("with monitor jobs", () => {
    const secret = "live-token-1";
    const data = { monitorId: "m1", target: `https://shop.example/?api_key=${secret}`, config: { method: "GET", auth: { type: "bearer", token: secret }, headers: { "X-Key": secret }, body: secret } };
    const answer = async (result: unknown) => { await poll(); jest.spyOn(getBullBoardState().cachedState!.apiRoutes[0], "handler").mockResolvedValue(result as never); };

    it("shows jobs and schedules without the customer's credentials", async () => {
      await answer({ body: { queues: [{ jobs: [{ id: "1", data }] }], schedulers: [{ template: { data } }] } });
      const text = await (await poll()).text();
      expect(text).not.toContain(secret);
      expect(JSON.parse(text).queues[0].jobs[0]).toMatchObject({ id: "1", data: { monitorId: "m1", config: { method: "GET", auth: { type: "bearer" } } } });
    });

    it("hides scripts, variable values, private addresses and what a site answered, and keeps the rest", async () => {
      await answer({ body: { jobs: [
        { data: { testId: "t", code: secret, variables: { KEY: secret } } },
        { data: { runId: "r", testScripts: [{ id: "t", name: "Login", script: secret }], secrets: { KEY: secret } } },
        { data: { monitorId: "m", target: `https://hooks.example/${secret}`, _pendingResult: { monitorId: "m", status: "down", details: { responseHeaders: { "x-session-token": secret } }, error: secret } } },
        { data: { monitorId: "m", target: "db.example:5432" } },
        { data: { monitorId: "m", target: `https:/hooks.example/${secret}` } },
        { data: { entityType: "job_runs", config: { retentionDays: 30 } }, returnValue: { details: { deleted: 2 } } },
      ] } });
      const text = await (await poll()).text();
      expect(text).not.toContain(secret);
      const jobs = JSON.parse(text).jobs;
      expect(jobs[0].data.variables).toEqual({ KEY: "[hidden]" });
      expect(jobs[1].data.testScripts[0]).toMatchObject({ id: "t", name: "Login" });
      expect(jobs[2].data).toMatchObject({ target: "https://hooks.example", _pendingResult: { status: "down" } });
      expect(jobs[3].data.target).toBe("db.example:5432");
      expect(jobs[4].data.target).toBe("https://hooks.example");
      expect(jobs[5]).toEqual({ data: { entityType: "job_runs", config: { retentionDays: 30 } }, returnValue: { details: { deleted: 2 } } });
    });

    it("hides the error text of a run, and keeps the reason another job failed", async () => {
      await answer({ body: { jobs: [
        { data: { testId: "t" }, failedReason: secret, stacktrace: [secret], returnValue: { success: false, error: secret, results: [{ error: secret }] } },
        { data: { sourceFailure: { sourceId: "m", message: secret } } },
        { data: { entityType: "job_runs" }, failedReason: "Redis is busy", stacktrace: ["at clean.ts"], returnValue: { error: "late" } },
      ] } });
      const text = await (await poll()).text();
      expect(text).not.toContain(secret);
      const jobs = JSON.parse(text).jobs;
      expect(jobs[0].returnValue.success).toBe(false);
      expect(jobs[2]).toMatchObject({ failedReason: "Redis is busy", stacktrace: ["at clean.ts"], returnValue: { error: "late" } });
    });

    it("answers a finished job action without a body instead of an error", async () => {
      await answer({ status: 204, body: {} });
      expect((await poll()).status).toBe(204);
    });
  });

  it("shares the cached board with an isolated route bundle", async () => {
    const first = await poll();
    const payload = await first.json();
    const cached = getBullBoardState().cachedState;
    let isolatedGet!: typeof GET;
    jest.isolateModules(() => {
      isolatedGet = require("./route").GET;
      const session = jest.requireMock("@/lib/session");
      session.getCurrentUser.mockResolvedValue({ role: "super_admin" });
      jest.requireMock("@/lib/location-registry").getAllEnabledLocationCodes.mockResolvedValue(["eu"]);
      jest.requireMock("@/lib/queue").getQueueLocationSignature.mockReturnValue("eu");
      expect(require("@/lib/bull-board/state").getBullBoardState().cachedState).toBe(cached);
    });

    const second = await poll(isolatedGet);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual(payload);
    expect(mockCreateBullBoard).toHaveBeenCalledTimes(1);
  });

  it("shows retained disabled k6 jobs and the SRE triage queue", async () => {
    (getCapacityQueues as jest.Mock).mockResolvedValue({ k6Queues: { global: { name: "k6-global" }, retired: { name: "k6-retired" } } });
    expect((await poll()).status).toBe(200);
    const adapters = mockCreateBullBoard.mock.calls[0][0].queues;
    expect(adapters.map((adapter: { queue: { name: string } }) => adapter.queue.name)).toEqual(expect.arrayContaining(["k6-retired", "sre-alert-triage"]));
  });

  it("revalidates assets with stable paths after authentication", async () => {
    const read = jest.spyOn(fs, "readFile").mockResolvedValue(Buffer.from("image"));
    try {
      const response = await GET(new NextRequest("http://localhost/api/admin/queues/static/favicon.png"), { params: Promise.resolve({ path: ["static", "favicon.png"] }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, max-age=0, must-revalidate");
    } finally { read.mockRestore(); }
  });

  it("rejects traversal into a sibling directory sharing the assets prefix", async () => {
    const read = jest.spyOn(fs, "readFile").mockResolvedValue(Buffer.from("private sibling data"));
    try {
      const response = await GET(new NextRequest("http://localhost/api/admin/queues/static/sibling"), {
        params: Promise.resolve({ path: ["static", "../assets-private", "secret.txt"] }),
      });
      expect(response.status).toBe(404);
      expect(read).not.toHaveBeenCalled();
    } finally { read.mockRestore(); }
  });

  it("retains immutable caching for content-hashed bundles", async () => {
    const read = jest.spyOn(fs, "readFile").mockResolvedValue(Buffer.from("script"));
    try {
      const response = await GET(new NextRequest("http://localhost/api/admin/queues/static/main.abcd1234.js"), { params: Promise.resolve({ path: ["static", "main.abcd1234.js"] }) });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    } finally { read.mockRestore(); }
  });

  it.each([["POST", POST], ["PUT", PUT], ["PATCH", PATCH], ["DELETE", DELETE]] as const)(
    "refuses a cross-origin %s from a super admin before touching a queue", async (method, handler) => {
      mockGetCurrentUser.mockResolvedValue({ id: "admin", role: "super_admin" });
      const response = await handler(new NextRequest("http://localhost/api/admin/queues/api/queues", { method, headers: { origin: "https://evil.example" } }), { params: Promise.resolve({ path: ["api", "queues"] }) });
      expect(response.status).toBe(403);
      expect(mockGetQueues).not.toHaveBeenCalled();
    },
  );

  it.each([["POST", POST], ["PUT", PUT], ["PATCH", PATCH], ["DELETE", DELETE]] as const)(
    "authenticates %s before initialization", async (method, handler) => {
      mockGetCurrentUser.mockResolvedValue({ role: "org_owner" });
      const response = await handler(new NextRequest("http://localhost/api/admin/queues/api/queues", { method }), { params: Promise.resolve({ path: ["api", "queues"] }) });
      expect(response.status).toBe(403);
      expect(mockGetQueues).not.toHaveBeenCalled();
    },
  );

  it("initializes once when cold polls finish their location read concurrently", async () => {
    const locations = deferred<string[]>();
    const queues = deferred<ReturnType<typeof queuesFor>>();
    mockGetEnabledCodes.mockReturnValue(locations.promise);
    mockGetQueues.mockReturnValue(queues.promise);
    const requests = [poll(), poll(), poll()];
    locations.resolve(["eu"]);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mockGetQueues).toHaveBeenCalledTimes(1);
    expect(mockCreateBullBoard).not.toHaveBeenCalled();

    queues.resolve(queuesFor(["eu"]));
    const responses = await Promise.all(requests);
    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(mockCreateBullBoard).toHaveBeenCalledTimes(1);
    expect(getBullBoardState().initializationPromise).toBeNull();
  });

  it("rebuilds from a changed enabled signature without a remote notification", async () => {
    expect((await poll()).status).toBe(200);
    const firstAdapter = mockCreateBullBoard.mock.calls[0][0].serverAdapter;
    enabledCodes = ["us"];

    const response = await poll();
    const payload = await response.json();
    expect(response.status).toBe(200);
    expect(payload.queues).toEqual(expect.arrayContaining(["k6-us", "monitor-us"]));
    expect(payload.queues).not.toContain("k6-eu");
    expect(payload.queues).not.toContain("monitor-eu");
    expect(mockInvalidateQueues).toHaveBeenCalledWith({ publish: false });
    expect(mockCreateBullBoard).toHaveBeenCalledTimes(2);
    expect(mockCreateBullBoard.mock.calls[1][0].serverAdapter).not.toBe(firstAdapter);
    expect(getBullBoardState().locationSignature).toBe("us");
  });

  it("preserves the pending initialization when locations invalidate the board", async () => {
    const queues = deferred<ReturnType<typeof queuesFor>>();
    mockGetQueues.mockReturnValue(queues.promise);
    const first = poll();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const pending = getBullBoardState().initializationPromise;
    expect(pending).not.toBeNull();

    enabledCodes = ["us"];
    queueSignature = "us";
    invalidateBullBoard();
    expect(getBullBoardState().initializationPromise).toBe(pending);
    const second = poll();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(mockGetQueues).toHaveBeenCalledTimes(1);

    queues.resolve(queuesFor(["us"]));
    const responses = await Promise.all([first, second]);
    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    for (const response of responses) {
      expect((await response.json()).queues).toContain("k6-us");
    }
    expect(mockCreateBullBoard).toHaveBeenCalledTimes(1);
    expect(getBullBoardState().locationSignature).toBe("us");
  });

  it("serves the cached board when the location database is unavailable", async () => {
    const first = await poll();
    const payload = await first.json();
    mockGetEnabledCodes.mockRejectedValue(new Error("database unavailable"));

    const response = await poll();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(mockCreateBullBoard).toHaveBeenCalledTimes(1);
    expect(mockGetQueues).toHaveBeenCalledTimes(1);
    expect(mockInvalidateQueues).not.toHaveBeenCalled();
  });

  it.each([[null, 401], [{ role: "org_owner" }, 403], [{ id: "no-2fa", role: "super_admin" }, 403]])("does not initialize for an unauthorized user: %j", async (user, status) => {
    mockGetCurrentUser.mockResolvedValue(user);
    expect((await poll()).status).toBe(status);
    expect(mockGetEnabledCodes).not.toHaveBeenCalled();
    expect(mockGetQueues).not.toHaveBeenCalled();
    expect(mockCreateBullBoard).not.toHaveBeenCalled();
    expect(boardScope.__SUPERCHECK_BULL_BOARD_STATE__).toBeUndefined();
  });
});
