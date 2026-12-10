/** @jest-environment node */

describe("worker-registry helpers", () => {
  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
  });

  async function loadModule(excludeLocal: boolean) {
    jest.doMock("@/lib/queue", () => ({
      getRedisConnection: jest.fn(),
    }));
    jest.doMock("@/lib/location-registry", () => ({
      LOCAL_LOCATION_CODE: "local",
      shouldExcludeLocal: () => excludeLocal,
    }));

    return import("./worker-registry");
  }

  it("reports unknown local workers in cloud mode", async () => {
    const { shouldReportUnregisteredWorkerLocation } = await loadModule(true);

    expect(
      shouldReportUnregisteredWorkerLocation("local", new Set(["us-east"]))
    ).toBe(true);
  });

  it("ignores local workers in self-hosted mode when local is intentionally hidden from the known set", async () => {
    const { shouldReportUnregisteredWorkerLocation } = await loadModule(false);

    expect(
      shouldReportUnregisteredWorkerLocation("local", new Set(["us-east"]))
    ).toBe(false);
  });

  it("never reports known worker locations", async () => {
    const { shouldReportUnregisteredWorkerLocation } = await loadModule(true);

    expect(
      shouldReportUnregisteredWorkerLocation("us-east", new Set(["us-east"]))
    ).toBe(false);
  });

  const PREFIX = "supercheck:worker-heartbeat:";
  const hb = JSON.stringify({ location: "eu-central", queues: ["q1"] });

  // Fake of the Redis commands the registry uses: an index ZSET, legacy heartbeat keys and their values.
  function fakeRedis(opts: {
    indexed?: string[];
    scanKeys?: string[];
    values?: Record<string, string>;
    scan?: jest.Mock;
  }) {
    const values = opts.values ?? {};
    return {
      zrangebyscore: jest.fn().mockResolvedValue(opts.indexed ?? []),
      zremrangebyscore: jest.fn().mockResolvedValue(0),
      scan: opts.scan ?? jest.fn().mockResolvedValue(["0", opts.scanKeys ?? []]),
      mget: jest.fn(async (keys: string[]) => keys.map((k) => values[k] ?? null)),
    };
  }

  async function loadWithRedis(redis: ReturnType<typeof fakeRedis>) {
    jest.doMock("@/lib/queue", () => ({
      getRedisConnection: jest.fn().mockResolvedValue(redis),
    }));
    jest.doMock("@/lib/location-registry", () => ({
      LOCAL_LOCATION_CODE: "local",
      shouldExcludeLocal: () => false,
    }));
    return import("./worker-registry");
  }

  describe("getActiveWorkers", () => {
    afterEach(() => jest.restoreAllMocks());

    it("serves repeat and concurrent calls from one read, then rereads after 5s", async () => {
      const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
      const redis = fakeRedis({ indexed: ["w1"], values: { [`${PREFIX}w1`]: hb } });
      const { getActiveWorkers, getActiveWorkerQueueNames } = await loadWithRedis(redis);

      await Promise.all([getActiveWorkers(), getActiveWorkers(), getActiveWorkerQueueNames()]);
      expect(redis.mget).toHaveBeenCalledTimes(1);
      expect([...(await getActiveWorkerQueueNames())]).toEqual(["q1"]);
      expect(redis.mget).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000 + 5_000);
      await getActiveWorkers();
      expect(redis.mget).toHaveBeenCalledTimes(2);
    });

    it("rereads when the clock steps backwards instead of serving a stale snapshot", async () => {
      const now = jest.spyOn(Date, "now").mockReturnValue(100_000);
      const redis = fakeRedis({ indexed: ["w1"], values: { [`${PREFIX}w1`]: hb } });
      const { getActiveWorkers } = await loadWithRedis(redis);
      await getActiveWorkers();
      now.mockReturnValue(100_000 - 60_000);
      await getActiveWorkers();
      expect(redis.mget).toHaveBeenCalledTimes(2);
    });

    it("does not cache errors", async () => {
      const redis = fakeRedis({ indexed: ["w1"], values: { [`${PREFIX}w1`]: hb } });
      redis.zrangebyscore.mockRejectedValueOnce(new Error("redis down"));
      const { getActiveWorkers } = await loadWithRedis(redis);
      await expect(getActiveWorkers()).rejects.toThrow("redis down");
      await expect(getActiveWorkers()).resolves.toHaveLength(1);
    });

    it("reads the index, trims expired members and skips ids whose key expired", async () => {
      jest.spyOn(Date, "now").mockReturnValue(1_000);
      const redis = fakeRedis({ indexed: ["w1", "gone"], values: { [`${PREFIX}w1`]: hb } });
      const { getActiveWorkers } = await loadWithRedis(redis);
      const workers = await getActiveWorkers();
      expect(workers.map((w) => w.id)).toEqual(["w1"]);
      expect(redis.zremrangebyscore).toHaveBeenCalledWith(
        "supercheck:worker-heartbeat-index",
        "-inf",
        "(1000"
      );
    });

    it("unions the index with legacy heartbeat keys and drops duplicates", async () => {
      jest.spyOn(Date, "now").mockReturnValue(1_000);
      const redis = fakeRedis({
        indexed: ["new"],
        scanKeys: [`${PREFIX}old`, `${PREFIX}new`],
        values: { [`${PREFIX}new`]: hb, [`${PREFIX}old`]: hb },
      });
      const { getActiveWorkers } = await loadWithRedis(redis);
      expect((await getActiveWorkers()).map((w) => w.id).sort()).toEqual(["new", "old"]);
    });

    it("runs the legacy SCAN at most once a minute while the index has members", async () => {
      const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
      const redis = fakeRedis({ indexed: ["w1"], values: { [`${PREFIX}w1`]: hb } });
      const { getActiveWorkers } = await loadWithRedis(redis);
      await getActiveWorkers();
      now.mockReturnValue(1_000 + 5_000);
      await getActiveWorkers();
      now.mockReturnValue(1_000 + 10_000);
      await getActiveWorkers();
      expect(redis.scan).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000 + 60_000);
      await getActiveWorkers();
      expect(redis.scan).toHaveBeenCalledTimes(2);
    });

    it("falls back to the SCAN on every refresh while the index is empty", async () => {
      const now = jest.spyOn(Date, "now").mockReturnValue(1_000);
      const redis = fakeRedis({ scanKeys: [`${PREFIX}old`], values: { [`${PREFIX}old`]: hb } });
      const { getActiveWorkers } = await loadWithRedis(redis);
      await getActiveWorkers();
      now.mockReturnValue(1_000 + 5_000);
      expect(await getActiveWorkers()).toHaveLength(1);
      expect(redis.scan).toHaveBeenCalledTimes(2);
    });

    it("returns nothing and issues no MGET when nobody heartbeats", async () => {
      const redis = fakeRedis({});
      const { getActiveWorkers } = await loadWithRedis(redis);
      await expect(getActiveWorkers()).resolves.toEqual([]);
      expect(redis.mget).not.toHaveBeenCalled();
    });

    it("skips malformed heartbeat values", async () => {
      const redis = fakeRedis({ indexed: ["bad"], values: { [`${PREFIX}bad`]: "{nope" } });
      const { getActiveWorkers } = await loadWithRedis(redis);
      await expect(getActiveWorkers()).resolves.toEqual([]);
    });
  });

  describe("queuesMissingCapability", () => {
    it("refuses a queue only when a live consumer lacks the capability (no consumer is fine)", async () => {
      const beats = {
        k1: { location: "eu", queues: ["playwright-global", "monitor-eu"], capabilities: ["agent-test"] },
        k2: { location: "us", queues: ["monitor-us"], capabilities: ["agent-test"] },
        k3: { location: "us", queues: ["monitor-us"] }, // old worker: no capabilities field
      };
      const redis = fakeRedis({
        indexed: ["k1", "k2", "k3"],
        values: Object.fromEntries(
          Object.entries(beats).map(([k, v]) => [`${PREFIX}${k}`, JSON.stringify(v)])
        ),
      });
      const { queuesMissingCapability } = await loadWithRedis(redis);
      redis.scan.mockResolvedValue(["0", []]);
      await expect(
        queuesMissingCapability(["playwright-global", "monitor-eu", "monitor-us", "monitor-ap"], "agent-test")
      ).resolves.toEqual(["monitor-us"]);
    });
  });

  it("queuesMissingCapability finds an old worker the index does not list, even right after a scan", async () => {
    const old = JSON.stringify({ location: "eu", queues: ["q-old"] });
    const redis = fakeRedis({ indexed: ["new"], values: { [`${PREFIX}new`]: hb, [`${PREFIX}old`]: old } });
    const { getActiveWorkers, queuesMissingCapability } = await loadWithRedis(redis);
    await getActiveWorkers(); // primes the legacy-scan cache with nothing
    redis.scan.mockResolvedValue(["0", [`${PREFIX}old`]]);
    await expect(queuesMissingCapability(["q-old"], "agent-test")).resolves.toEqual(["q-old"]);
  });
});
