/** @jest-environment node */
jest.mock("@/lib/admin", () => ({
  requireAdmin: jest.fn(),
  isAdminAccessDeniedError: () => false,
}));
jest.mock("@/lib/queue", () => ({ getQueues: jest.fn() }));
jest.mock("@/lib/deletion/visibility", () => ({ liveJob: jest.fn(), liveMonitor: jest.fn() }));
const rows: unknown[][] = [];
const filters: SQL[] = [];
jest.mock("@/utils/db", () => ({ db: { select: () => ({ from: () => ({ where: async (filter: SQL) => { filters.push(filter); return rows.shift() ?? []; } }) }) } }));

import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { requireAdmin } from "@/lib/admin";
import { AdminAccessDeniedError } from "@/lib/admin-errors";
import { getQueues } from "@/lib/queue";
import { GET } from "./route";

const jobQueue = { getJobSchedulers: jest.fn() };
const monitorQueue = { getJobSchedulers: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  rows.length = filters.length = 0;
  (requireAdmin as jest.Mock).mockResolvedValue(undefined);
  (getQueues as jest.Mock).mockResolvedValue({ jobSchedulerQueue: jobQueue, monitorSchedulerQueue: monitorQueue });
});

it("reports the schedules held in Redis next to those in the database", async () => {
  jobQueue.getJobSchedulers.mockResolvedValue([
    { key: "scheduled-job-a", name: "scheduled-job-a", pattern: "0 * * * *", next: 1 },
    { key: "md5", name: "scheduled-job-a", next: 2 },
  ]);
  monitorQueue.getJobSchedulers.mockResolvedValue([{ key: "scheduled-monitor-m", name: "scheduled-monitor-m", every: 300_000, next: 3 }]);
  rows.push(
    [{ id: "a", name: "A", cronSchedule: "0 * * * *", scheduledJobId: "a", nextRunAt: null }],
    [{ id: "m", name: "M", frequencyMinutes: 5, scheduledJobId: null, enabled: true }],
  );
  const { status } = await (await GET()).json();
  expect(jobQueue.getJobSchedulers).toHaveBeenCalledWith(0, -1, true);
  expect(status.redis).toEqual({ jobRepeatableJobs: 2, monitorRepeatableJobs: 1, totalRepeatableJobs: 3 });
  expect(status.database).toEqual({ scheduledJobs: 1, scheduledMonitors: 1, enabledMonitors: 1 });
  expect(status.details.redisJobs).toEqual([
    { name: "scheduled-job-a", key: "scheduled-job-a", pattern: "0 * * * *", next: 1 },
    { name: "scheduled-job-a", key: "md5", pattern: "N/A", next: 2 },
  ]);
  expect(status.details.redisMonitors).toEqual([{ name: "scheduled-monitor-m", key: "scheduled-monitor-m", every: 300_000, next: 3 }]);
});

it("leaves out a schedule removed while the list was being read", async () => {
  // BullMQ returns undefined for an entry whose details are already gone.
  jobQueue.getJobSchedulers.mockResolvedValue([undefined, { key: "scheduled-job-a", name: "scheduled-job-a", next: 1 }]);
  monitorQueue.getJobSchedulers.mockResolvedValue([undefined]);
  const response = await GET();
  expect(response.status).toBe(200);
  const { status } = await response.json();
  expect(status.redis).toEqual({ jobRepeatableJobs: 1, monitorRepeatableJobs: 0, totalRepeatableJobs: 1 });
});

it("reads no queue for a caller who is not an admin", async () => {
  (requireAdmin as jest.Mock).mockRejectedValue(new AdminAccessDeniedError());
  expect((await GET()).status).toBe(403);
  expect(getQueues).not.toHaveBeenCalled();
});

it("hides the cause when Redis fails", async () => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  jobQueue.getJobSchedulers.mockRejectedValue(new Error("redis secret"));
  monitorQueue.getJobSchedulers.mockResolvedValue([]);
  const response = await GET();
  expect(response.status).toBe(500);
  expect(JSON.stringify(await response.json())).not.toContain("secret");
});

it("does not count heartbeat monitors, which never have a schedule", async () => {
  jobQueue.getJobSchedulers.mockResolvedValue([]);
  monitorQueue.getJobSchedulers.mockResolvedValue([]);
  await GET();
  expect(new PgDialect().sqlToQuery(filters[1])).toMatchObject({ sql: expect.stringContaining('"type" <> $1'), params: ["heartbeat"] });
});
