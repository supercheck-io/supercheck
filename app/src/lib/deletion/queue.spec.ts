/** @jest-environment node */

const instances: Array<{ on: jest.Mock; add: jest.Mock }> = [];
let releaseConnection!: (value: object) => void;

jest.mock("bullmq", () => ({
  Queue: jest.fn(() => {
    const queue = { on: jest.fn(), add: jest.fn().mockResolvedValue(undefined) };
    instances.push(queue);
    return queue;
  }),
  Worker: jest.fn(),
}));
jest.mock("@/lib/queue", () => ({
  getRedisConnection: jest.fn(() => new Promise((resolve) => { releaseConnection = resolve; })),
}));
jest.mock("@/lib/consumer-watchdog", () => ({ watchConsumer: jest.fn() }));
jest.mock("./jobs", () => ({ GLOBAL_CONCURRENCY: 1, findDueDeletions: jest.fn(), enqueueOrphanedDeletions: jest.fn(), pruneCompletedDeletions: jest.fn() }));
jest.mock("./runner", () => ({ runDeletion: jest.fn() }));
jest.mock("./organization", () => ({ continueQuiescing: jest.fn(), retryPendingBillingCancels: jest.fn() }));
jest.mock("./notices", () => ({ sendDueReminders: jest.fn() }));

import { triggerDeletion } from "./queue";

it("gives two concurrent first callers one Queue with an error listener", async () => {
  const first = triggerDeletion("a");
  const second = triggerDeletion("b");
  await Promise.resolve();
  releaseConnection({});
  await Promise.all([first, second]);
  expect(instances).toHaveLength(1);
  expect(instances[0].on).toHaveBeenCalledWith("error", expect.any(Function));
  expect(instances[0].add).toHaveBeenCalledTimes(2);
});
