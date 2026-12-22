/** @jest-environment node */
import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import type { Queue } from "bullmq";
import { NextBullBoardAdapter } from "./next-adapter";

const fakeQueue = () => ({
  name: "deletion-purge",
  opts: {},
  metaValues: { version: "bullmq:5.81.6" },
  isPaused: jest.fn(async () => true),
  pause: jest.fn(async () => undefined),
  resume: jest.fn(async () => undefined),
  drain: jest.fn(async () => undefined),
  obliterate: jest.fn(async () => undefined),
  removeJobScheduler: jest.fn(async () => true),
  getJobScheduler: jest.fn(async () => ({ name: "tick", template: {} })),
  upsertJobScheduler: jest.fn(async () => ({})),
  setGlobalConcurrency: jest.fn(async () => undefined),
  removeGlobalConcurrency: jest.fn(async () => undefined),
});

describe("NextBullBoardAdapter write routes (real Bull Board routes)", () => {
  let queue: ReturnType<typeof fakeQueue>;
  let adapter: NextBullBoardAdapter;

  beforeEach(() => {
    queue = fakeQueue();
    adapter = new NextBullBoardAdapter();
    createBullBoard({ queues: [new BullMQAdapter(queue as unknown as Queue)], serverAdapter: adapter });
  });

  const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
    const { apiRoutes, queues, uiConfig } = adapter.getState();
    for (const route of apiRoutes) {
      if (!route.methods.has(method)) continue;
      const match = route.matchers.map((matcher) => matcher.match(path)).find(Boolean);
      if (match) return route.handler({ queues, uiConfig, query: {}, params: match.params, body, headers: {} });
    }
    throw new Error(`No route for ${method} ${path}`);
  };

  it.each([
    ["PUT", "/api/queues/deletion-purge/obliterate", {}],
    ["PUT", "/api/queues/deletion-purge/job-schedulers/tick/remove", {}],
    ["PATCH", "/api/queues/deletion-purge/job-schedulers/tick", { every: 60_000 }],
    ["PUT", "/api/queues/deletion-purge/concurrency", { concurrency: 1 }],
  ])("refuses %s %s and leaves the queue unchanged", async (method, path, body) => {
    await expect(call(method, path, body)).resolves.toEqual({ status: 405, body: { error: { key: "ERRORS.QUEUE_READ_ONLY" } } });
    expect(queue.obliterate).not.toHaveBeenCalled();
    expect(queue.removeJobScheduler).not.toHaveBeenCalled();
    expect(queue.upsertJobScheduler).not.toHaveBeenCalled();
    expect(queue.setGlobalConcurrency).not.toHaveBeenCalled();
  });

  it("keeps resume and empty working", async () => {
    await call("PUT", "/api/queues/deletion-purge/resume");
    await call("PUT", "/api/queues/deletion-purge/empty");
    expect(queue.resume).toHaveBeenCalledTimes(1);
    expect(queue.drain).toHaveBeenCalledTimes(1);
  });

  it("allows exactly the reviewed write routes, so a Bull Board upgrade cannot add one unnoticed", async () => {
    const { apiRoutes, queues, uiConfig } = adapter.getState();
    const allowed: string[] = [];
    for (const route of apiRoutes.filter(({ methods }) => !methods.has("GET"))) {
      // An unknown queue gets 404 from a live handler and 405 from a refused one; the "all queues" routes answer 200.
      const { status } = await route.handler({ queues, uiConfig, query: {}, params: { queueName: "none" }, body: {}, headers: {} });
      if (status !== 405) allowed.push(`${[...route.methods]} ${route.matchers.map((matcher) => matcher.originalRoute)}`);
    }
    expect(allowed.sort()).toEqual([
      "PATCH /api/queues/:queueName/:jobId/update-data",
      "POST /api/queues/:queueName/add",
      "PUT /api/queues/:queueName/:jobId/clean",
      "PUT /api/queues/:queueName/:jobId/promote",
      "PUT /api/queues/:queueName/:jobId/retry",
      "PUT /api/queues/:queueName/clean/:queueStatus",
      "PUT /api/queues/:queueName/empty",
      "PUT /api/queues/:queueName/pause",
      "PUT /api/queues/:queueName/promote",
      "PUT /api/queues/:queueName/resume",
      "PUT /api/queues/:queueName/retry/:queueStatus",
      "PUT /api/queues/pause",
      "PUT /api/queues/resume",
    ]);
  });
});
