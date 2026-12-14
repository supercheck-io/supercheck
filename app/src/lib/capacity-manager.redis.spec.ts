/** @jest-environment node */
import { randomUUID } from "node:crypto";
import Redis from "ioredis";
jest.mock("@/utils/db", () => ({ db: { update: jest.fn() } }));
let mockLimits = { runningCapacity: 1, queuedCapacity: 10 };
jest.mock("./middleware/plan-enforcement", () => ({
  checkCapacityLimits: async () => mockLimits,
}));
jest.mock("./execution/execution-policy", () => ({
  getExecutionPolicy: jest.fn(),
  assertExecutionWorkload: jest.fn(),
  ExecutionWorkloadError: class extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
}));
jest.mock("./queue", () => ({ getQueues: jest.fn() }));
import { db } from "@/utils/db";
import { QUEUED_RUN_LOST_MESSAGE } from "./execution-errors";
import {
  CapacityManager,
  setCapacityLogger,
  type QueuedJobData,
} from "./capacity-manager";
import {
  getExecutionPolicy,
  assertExecutionWorkload,
  ExecutionWorkloadError,
} from "./execution/execution-policy";
import { getQueues } from "./queue";

const suite = process.env.TEST_REDIS_URL ? describe : describe.skip;
suite("promotion ownership (real Redis)", () => {
  let redis: Redis;
  let manager: CapacityManager;
  let queued: QueuedJobData;
  let keys: string[];
  const add = jest.fn();
  const where = jest.fn();
  beforeAll(async () => {
    redis = new Redis(process.env.TEST_REDIS_URL!, {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
    });
    await redis.connect();
    setCapacityLogger({
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    });
  });
  afterAll(async () => {
    await redis?.quit();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    queued = {
      organizationId: randomUUID(),
      projectId: randomUUID(),
      runId: randomUUID(),
      jobId: randomUUID(),
      type: "playwright",
      taskData: { code: "test()" },
      queuedAt: 1234,
    };
    keys = [
      `capacity:running:${queued.organizationId}`,
      `capacity:queued:${queued.organizationId}`,
      `capacity:job:${queued.jobId}`,
      `capacity:org:${queued.jobId}`,
      `capacity:released:${queued.jobId}`,
    ];
    await redis.zadd(keys[1], queued.queuedAt, queued.jobId);
    await redis.set(keys[2], JSON.stringify(queued));
    await redis.set(keys[3], queued.organizationId);
    manager = new CapacityManager(redis);
    jest
      .mocked(getExecutionPolicy)
      .mockResolvedValue({
        tier: "paid",
        priority: 0,
        runningCapacity: 1,
        queuedCapacity: 10,
      });
    jest.mocked(assertExecutionWorkload).mockResolvedValue(undefined);
    add.mockResolvedValue({});
    jest
      .mocked(getQueues)
      .mockResolvedValue({ playwrightQueues: { global: { add } } } as never);
    where.mockResolvedValue(undefined);
    jest.mocked(db.update).mockReturnValue({ set: () => ({ where }) } as never);
  });
  afterEach(async () => {
    await redis.del(...keys);
  });

  it("keeps the payload and queue position after a temporary policy outage, then promotes once", async () => {
    jest
      .mocked(getExecutionPolicy)
      .mockRejectedValueOnce(new Error("policy database unavailable"));
    expect(
      await manager["promoteJob"](queued.organizationId, queued.jobId),
    ).toBe(false);
    expect(await redis.zscore(keys[1], queued.jobId)).toBe(
      String(queued.queuedAt),
    );
    expect(await redis.get(keys[2])).toBe(JSON.stringify(queued));
    expect(await redis.get(keys[0])).toBeNull();
    expect(
      await manager["promoteJob"](queued.organizationId, queued.jobId),
    ).toBe(true);
    expect(add).toHaveBeenCalledTimes(1);
    expect(await redis.get(keys[0])).toBe("1");
    expect(await redis.zscore(keys[1], queued.jobId)).toBeNull();
  });

  it("does not resurrect a run cancelled during a DNS outage, even when rotating repeated failures", async () => {
    const failureKey = `capacity:promote-failures:${queued.jobId}`;
    keys.push(failureKey);
    await redis.set(failureKey, "2");
    jest.mocked(assertExecutionWorkload).mockImplementationOnce(async () => {
      await redis.zrem(keys[1], queued.jobId);
      await redis.del(keys[2]);
      throw new ExecutionWorkloadError("DNS unavailable", 503);
    });
    expect(await manager["promoteJob"](queued.organizationId, queued.jobId)).toBe(false);
    expect(await redis.zscore(keys[1], queued.jobId)).toBeNull();
    expect(await redis.get(keys[2])).toBeNull();
    expect(await redis.get(keys[0])).toBeNull();
    expect(add).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it("releases a newly promoted slot even if a prior promotion left its release marker", async () => {
    await redis.set(keys[4], "1");
    expect(
      await manager["promoteJob"](queued.organizationId, queued.jobId),
    ).toBe(true);
    expect(await redis.get(keys[0])).toBe("1");
    await manager.releaseRunningSlot(queued.organizationId, queued.jobId);
    await manager.releaseRunningSlot(queued.organizationId, queued.jobId);
    expect(await redis.get(keys[0])).toBeNull();
  });

  it("a losing rejector cannot fail or delete the winning promoter's run", async () => {
    let entered!: () => void;
    let release!: () => void;
    const enteredQueue = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    add.mockImplementation(async () => {
      entered();
      await gate;
      return {};
    });
    const winner = manager["promoteJob"](queued.organizationId, queued.jobId);
    await enteredQueue;
    try {
      jest
        .mocked(getExecutionPolicy)
        .mockRejectedValueOnce(new ExecutionWorkloadError("expired", 402));
      const loser = new CapacityManager(redis);
      expect(
        await loser["promoteJob"](queued.organizationId, queued.jobId),
      ).toBe(false);
      expect(db.update).not.toHaveBeenCalled();
      expect(await redis.get(keys[0])).toBe("1");
      expect(await redis.get(keys[2])).toBe(JSON.stringify(queued));
    } finally {
      release();
      await winner;
    }
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("restores the original queue position and payload when terminal persistence fails", async () => {
    jest
      .mocked(getExecutionPolicy)
      .mockRejectedValueOnce(new ExecutionWorkloadError("expired", 402));
    where.mockRejectedValueOnce(new Error("database unavailable"));
    expect(
      await manager["promoteJob"](queued.organizationId, queued.jobId),
    ).toBe(false);
    expect(await redis.zscore(keys[1], queued.jobId)).toBe(
      String(queued.queuedAt),
    );
    expect(await redis.get(keys[2])).toBe(JSON.stringify(queued));
    expect(await redis.get(keys[0])).toBeNull();
  });

  it("lets the payload expire right after promotion instead of holding it for 48h if the app dies before queue.add", async () => {
    add.mockImplementation(async () => {
      // The moment between the promotion script and queue.add: payload still there, but on a short fuse.
      const ttl = await redis.pttl(keys[2]);
      expect(ttl).toBeGreaterThan(2 * 60_000);
      expect(ttl).toBeLessThanOrEqual(15 * 60_000);
      return {};
    });
    expect(await manager["promoteJob"](queued.organizationId, queued.jobId)).toBe(true);
    expect(add).toHaveBeenCalledTimes(1);
    expect(await redis.get(keys[2])).toBeNull(); // removed once the job is in BullMQ
  });

  it("leaves the payload on the short fuse when the app dies between promotion and queue.add", async () => {
    add.mockImplementation(() => new Promise(() => undefined)); // never settles: the process is gone
    void manager["promoteJob"](queued.organizationId, queued.jobId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await redis.zscore(keys[1], queued.jobId)).toBeNull();
    const ttl = await redis.pttl(keys[2]);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(15 * 60_000);
  });

  describe("setRunningCounter compare-and-set", () => {
    it("writes only while the counter still equals the value the decision was made on", async () => {
      await redis.set(keys[0], "3");
      expect(await manager.setRunningCounter(1, queued.organizationId, 3)).toBe("applied");
      expect(await redis.get(keys[0])).toBe("1");
      expect(await redis.ttl(keys[0])).toBeGreaterThan(0);
    });

    it("keeps a concurrent increment instead of overwriting it", async () => {
      await redis.set(keys[0], "3");
      await redis.incr(keys[0]); // lands between the reconciler's read and its write
      expect(await manager.setRunningCounter(1, queued.organizationId, 3)).toBe("changed");
      expect(await redis.get(keys[0])).toBe("4");
    });

    it("deletes the counter at zero, and treats a missing counter as 0", async () => {
      await redis.set(keys[0], "2");
      expect(await manager.setRunningCounter(0, queued.organizationId, 2)).toBe("applied");
      expect(await redis.exists(keys[0])).toBe(0);
      expect(await manager.setRunningCounter(2, queued.organizationId, 0)).toBe("applied");
      expect(await redis.get(keys[0])).toBe("2");
    });
  });
});

suite("reserveSlot (real Redis)", () => {
  let redis: Redis;
  let manager: CapacityManager;
  let org: string;
  beforeAll(async () => {
    redis = new Redis(process.env.TEST_REDIS_URL!, { lazyConnect: true, maxRetriesPerRequest: 0 });
    await redis.connect();
    setCapacityLogger({ debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() });
  });
  afterAll(async () => {
    await redis?.quit();
  });
  beforeEach(() => {
    org = randomUUID();
    mockLimits = { runningCapacity: 1, queuedCapacity: 10 };
    manager = new CapacityManager(redis);
  });
  const running = async () => Number((await redis.get(`capacity:running:${org}`)) ?? 0);

  it("admits into a free running slot even when the queued capacity is 0", async () => {
    mockLimits = { runningCapacity: 1, queuedCapacity: 0 };
    expect(await manager.reserveSlot(org, randomUUID())).toBe(1);
    // now the slot is taken and nothing may wait
    expect(await manager.reserveSlot(org, randomUUID())).toBe(0);
    expect(await running()).toBe(1);
  });

  it("queues when running is full and the queue has room, and rejects when both are full", async () => {
    mockLimits = { runningCapacity: 1, queuedCapacity: 1 };
    expect(await manager.reserveSlot(org, randomUUID())).toBe(1);
    const waiting = randomUUID();
    expect(await manager.reserveSlot(org, waiting, 5)).toBe(2);
    expect(await redis.zscore(`capacity:queued:${org}`, waiting)).toBe("5");
    expect(await manager.reserveSlot(org, randomUUID())).toBe(0);
    expect(await redis.sismember("capacity:queued-orgs", org)).toBe(1);
  });

  it("does not queue a reservation that has no job id", async () => {
    expect(await manager.reserveSlot(org, undefined)).toBe(1);
    expect(await manager.reserveSlot(org, undefined)).toBe(0);
  });

  it("returns the same outcome for a retried reserve of one run, taking one slot", async () => {
    mockLimits = { runningCapacity: 2, queuedCapacity: 10 };
    const run = randomUUID();
    expect(await manager.reserveSlot(org, run)).toBe(1);
    expect(await manager.reserveSlot(org, run)).toBe(1);
    expect(await running()).toBe(1);
  });

  it("keeps a queued outcome idempotent and does not requeue it", async () => {
    await manager.reserveSlot(org, randomUUID());
    const run = randomUUID();
    expect(await manager.reserveSlot(org, run, 7)).toBe(2);
    expect(await manager.reserveSlot(org, run, 9)).toBe(2);
    expect(await redis.zcard(`capacity:queued:${org}`)).toBe(1);
    expect(await redis.zscore(`capacity:queued:${org}`, run)).toBe("7");
  });

  it("lets the same run reserve again after its slot was released", async () => {
    const run = randomUUID();
    expect(await manager.reserveSlot(org, run)).toBe(1);
    await manager.releaseRunningSlot(org, run);
    expect(await running()).toBe(0);
    expect(await manager.reserveSlot(org, run)).toBe(1);
    expect(await running()).toBe(1);
    // The second slot's release counts too: the first release's marker must not swallow it.
    await manager.releaseRunningSlot(org, run);
    expect(await running()).toBe(0);
  });

  it("drops an organization from the queued index only once its queue is empty", async () => {
    await manager.reserveSlot(org, randomUUID());
    const waiting = randomUUID();
    await manager.reserveSlot(org, waiting, 1);
    const prune = () =>
      redis.eval(
        "if redis.call('ZCARD', KEYS[1]) == 0 then redis.call('SREM', KEYS[2], ARGV[1]) end return 0",
        2, `capacity:queued:${org}`, "capacity:queued-orgs", org,
      );
    await prune();
    expect(await redis.sismember("capacity:queued-orgs", org)).toBe(1);
    await redis.zrem(`capacity:queued:${org}`, waiting);
    await prune();
    expect(await redis.sismember("capacity:queued-orgs", org)).toBe(0);
  });

  it("fails and drops queue entries older than their 48 h payload, even with no free slot, and keeps newer ones", async () => {
    const stale = randomUUID();
    const fresh = randomUUID();
    const kept = randomUUID();
    await redis.zadd(`capacity:queued:${org}`, Date.now() - 49 * 3600_000, stale, Date.now(), fresh);
    await redis.sadd("capacity:queued-orgs", org);
    const where = jest.fn().mockResolvedValue(undefined);
    const set = jest.fn(() => ({ where }));
    jest.mocked(db.update).mockReturnValue({ set } as never);
    const spy = jest.spyOn(manager as never, "processOrganizationQueue" as never).mockResolvedValue(undefined as never);
    await manager.processQueuedJobs();
    expect(await redis.zrange(`capacity:queued:${org}`, 0, -1)).toEqual([fresh]);
    // The run is failed with the lost-payload reason before its entry goes.
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", errorDetails: QUEUED_RUN_LOST_MESSAGE }));
    // A failed record keeps the entry for a later pass.
    await redis.zadd(`capacity:queued:${org}`, Date.now() - 49 * 3600_000, kept);
    where.mockRejectedValueOnce(new Error("db down"));
    await manager.processQueuedJobs();
    expect((await redis.zrange(`capacity:queued:${org}`, 0, -1)).sort()).toEqual([fresh, kept].sort());
    // It keeps its age, so the next pass with the database back fails and drops it.
    await manager.processQueuedJobs();
    spy.mockRestore();
    jest.mocked(db.update).mockReset();
    expect(await redis.zrange(`capacity:queued:${org}`, 0, -1)).toEqual([fresh]);
    expect(await redis.sismember("capacity:queued-orgs", org)).toBe(1);
    await redis.del(`capacity:queued:${org}`);
    await redis.srem("capacity:queued-orgs", org);
  });

  it("discovers an organization queued by a replica that predates the index through the legacy scan", async () => {
    await redis.zadd(`capacity:queued:${org}`, Date.now(), randomUUID());
    const seen: string[] = [];
    const limitsSpy = jest.spyOn(manager as never, "processOrganizationQueue" as never).mockImplementation((async (id: string) => {
      seen.push(id);
    }) as never);
    await manager.processQueuedJobs();
    limitsSpy.mockRestore();
    expect(seen).toContain(org);
    expect(await redis.sismember("capacity:queued-orgs", org)).toBe(1);
    await redis.del(`capacity:queued:${org}`);
    await redis.srem("capacity:queued-orgs", org);
  });
});
