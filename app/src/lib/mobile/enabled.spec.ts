/** @jest-environment node */
import { NextRequest } from "next/server";

const mockQueue = jest.fn();
const mockWorker = jest.fn();
jest.mock("bullmq", () => ({
  Queue: jest.fn((...args: unknown[]) => mockQueue(...args)),
  Worker: jest.fn((...args: unknown[]) => mockWorker(...args)),
}));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => ({ duplicate: jest.fn() })), queueLogger: { error: jest.fn(), warn: jest.fn() } }));
jest.mock("@/lib/security/redis-deadline", () => ({ withRedisDeadline: (_redis: unknown, run: () => unknown) => run() }));
jest.mock("@/lib/consumer-watchdog", () => ({ watchConsumer: jest.fn() }));
const mockPrepare = jest.fn();
jest.mock("@/lib/mobile/push-deliver", () => ({ deliverIncidentPush: (...args: unknown[]) => mockPrepare(...args) }));
jest.mock("@/lib/mobile/push-sweep", () => ({}));
jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/utils/auth", () => ({ auth: {} }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/rbac/middleware", () => ({ isImpersonatedSession: jest.fn() }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: jest.fn(async () => null) }));
jest.mock("@/lib/auth/device-auth-rate-limit", () => ({ allowDeviceAuthRequest: jest.fn(async () => true) }));

import { POST as authorize } from "@/app/api/mobile/auth/authorize/route";
import { POST as token } from "@/app/api/mobile/auth/token/route";
import { enqueueIncidentPush, initializeMobilePush } from "./push-queue";

const saved = { SELF_HOSTED: process.env.SELF_HOSTED, MOBILE_APP_ENABLED: process.env.MOBILE_APP_ENABLED };
const add = jest.fn();
const push = { incidentId: "i", organizationId: "o", projectId: "p", event: "created" } as Parameters<typeof enqueueIncidentPush>[0];
const request = (path: string) =>
  new NextRequest(`https://app.example.com/api/mobile/auth/${path}`, { method: "POST", headers: { origin: "https://app.example.com", host: "app.example.com" }, body: "{}" });

beforeEach(() => {
  mockQueue.mockReset().mockImplementation(() => ({ on: jest.fn(), add, upsertJobScheduler: jest.fn() }));
  mockWorker.mockReset().mockImplementation(() => ({ on: jest.fn() }));
  add.mockReset();
  delete process.env.MOBILE_APP_ENABLED;
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

it.each([undefined, "false", ""])("keeps the mobile app off on a self-hosted server with the setting at %j", async (setting) => {
  process.env.SELF_HOSTED = "true";
  if (setting !== undefined) process.env.MOBILE_APP_ENABLED = setting;
  expect((await authorize(request("authorize"))).status).toBe(404);
  expect((await token(request("token"))).status).toBe(404);
  await initializeMobilePush();
  await enqueueIncidentPush(push);
  expect(mockQueue).not.toHaveBeenCalled();
  expect(mockWorker).not.toHaveBeenCalled();
});

it("lets people sign in and get alerts on a self-hosted server that turned the app on", async () => {
  process.env.SELF_HOSTED = "true";
  process.env.MOBILE_APP_ENABLED = "true";
  expect((await authorize(request("authorize"))).status).toBe(401);
  expect((await token(request("token"))).status).toBe(400);
  // Its own copy: the queue and its worker are made once per process.
  await jest.isolateModulesAsync(async () => {
    const queue = await import("./push-queue");
    await queue.initializeMobilePush();
    await queue.enqueueIncidentPush(push);
  });
  expect(mockWorker).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledWith("incident", expect.objectContaining({ incidentId: "i" }), expect.anything());
});

it("lets a development server work with the app", async () => {
  process.env.SELF_HOSTED = "true";
  const environment = jest.replaceProperty(process, "env", { ...process.env, NODE_ENV: "development" });
  expect((await authorize(request("authorize"))).status).toBe(401);
  environment.restore();
});

it("keeps it on for Supercheck Cloud, whatever the self-hosted setting says", async () => {
  delete process.env.SELF_HOSTED;
  process.env.MOBILE_APP_ENABLED = "false";
  expect((await authorize(request("authorize"))).status).toBe(401);
  expect((await token(request("token"))).status).toBe(400);
  await initializeMobilePush();
  await enqueueIncidentPush(push);
  expect(mockWorker).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledWith("incident", expect.objectContaining({ incidentId: "i" }), expect.anything());
});

it("preserves a targeted page for the sweep when Redis refuses the enqueue", async () => {
  delete process.env.SELF_HOSTED;
  add.mockRejectedValueOnce(new Error("offline"));
  const page = { ...push, event: "escalated", escalatedToUserIds: ["u"] };
  await enqueueIncidentPush(page, "opened:1");
  await new Promise(resolve => setImmediate(resolve));
  expect(mockPrepare).toHaveBeenCalledWith({ ...page, eventId: "opened:1" }, expect.any(Date), true);
});

it("gives an alert the id of its page, so a retried page is one alert, and a new id to everything else", async () => {
  delete process.env.SELF_HOSTED;
  for (const pageId of ["opened:1", "opened:1", undefined, undefined]) await enqueueIncidentPush(push, pageId);
  const ids = add.mock.calls.map(([, data]) => data.eventId);
  expect(ids.slice(0, 2)).toEqual(["opened:1", "opened:1"]);
  expect(new Set(ids).size).toBe(3);
});
