import {
  DEAD_AFTER_MS,
  isConsumerHealthy,
  probeConsumers,
  resetConsumerWatchdogForTests,
  watchConsumer,
} from "./consumer-watchdog";

jest.mock("./logger/index", () => ({
  createLogger: () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const MASTER = ["master", 0, []];
const REPLICA = ["slave", "redis-1", 6379, "connected", 100];

type FakeClient = { status: string; connect: jest.Mock; disconnect: jest.Mock; call: jest.Mock };
const client = (status = "ready"): FakeClient => ({
  status,
  connect: jest.fn().mockResolvedValue(undefined),
  disconnect: jest.fn(),
  call: jest.fn().mockResolvedValue(MASTER),
});
const worker = (blocking: FakeClient, command: FakeClient, over: Record<string, unknown> = {}) =>
  ({
    name: "q",
    blockingConnection: { client: Promise.resolve(blocking) },
    client: Promise.resolve(command),
    closing: undefined,
    isPaused: () => false,
    isRunning: () => true,
    ...over,
  }) as never;

describe("consumer watchdog", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    resetConsumerWatchdogForTests();
  });
  afterEach(() => {
    resetConsumerWatchdogForTests();
    jest.useRealTimers();
  });

  it("revives an ended blocking client and fails liveness only after DEAD_AFTER_MS", async () => {
    const blocking = client("end");
    watchConsumer(worker(blocking, client()));
    await probeConsumers(1000);
    expect(blocking.connect).toHaveBeenCalledTimes(1);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS - 1)).toBe(true);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
  });

  it("catches a command connection left on a read-only replica (PING would pass) and reconnects it", async () => {
    const command = client();
    command.call.mockResolvedValue(REPLICA);
    watchConsumer(worker(client(), command));
    await probeConsumers(1000);
    expect(command.call).toHaveBeenCalledWith("ROLE");
    expect(command.disconnect).toHaveBeenCalledWith(true);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
  });

  it("stays broken while every probe finds a replica, and recovers once the master answers", async () => {
    const command = client();
    command.call.mockResolvedValue(REPLICA);
    watchConsumer(worker(client(), command));
    await probeConsumers(1000);
    await probeConsumers(16_000);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
    command.call.mockResolvedValue(MASTER);
    await probeConsumers(31_000);
    expect(isConsumerHealthy(1000 + 2 * DEAD_AFTER_MS)).toBe(true);
  });

  it("does not treat a role that accepts writes as a replica", async () => {
    const command = client();
    command.call.mockResolvedValue(["active-replica", "x", 6379]);
    watchConsumer(worker(client(), command));
    await probeConsumers(1000);
    expect(command.disconnect).not.toHaveBeenCalled();
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("checks the shared client (Queues, capacity manager) for a replica too", async () => {
    const shared = client();
    shared.call.mockResolvedValue(REPLICA);
    watchConsumer(shared as never);
    await probeConsumers(1000);
    expect(shared.disconnect).toHaveBeenCalledWith(true);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
  });

  it("does not disconnect a replica client that left ready while ROLE was pending", async () => {
    const command = client();
    command.call.mockImplementation(async () => {
      command.status = "reconnecting";
      return REPLICA;
    });
    watchConsumer(worker(client(), command));
    await probeConsumers(1000);
    expect(command.disconnect).not.toHaveBeenCalled();
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
  });

  it("treats an unrecognised ROLE reply as alive, not as a replica", async () => {
    const command = client();
    command.call.mockResolvedValue("OK");
    watchConsumer(worker(client(), command));
    await probeConsumers(1000);
    expect(command.disconnect).not.toHaveBeenCalled();
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("recovers once the blocking client is back", async () => {
    const blocking = client("end");
    watchConsumer(worker(blocking, client()));
    await probeConsumers(1000);
    blocking.status = "ready";
    await probeConsumers(2000);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  const probeHanging = async (now: number) => {
    const probing = probeConsumers(now);
    await jest.advanceTimersByTimeAsync(5000);
    await probing;
  };

  it("forces a reconnect only after 3 consecutive timed-out PINGs, and fails liveness after DEAD_AFTER_MS", async () => {
    const command = client();
    command.call.mockReturnValue(new Promise(() => undefined));
    watchConsumer(worker(client(), command));
    await probeHanging(1000);
    await probeHanging(16000);
    expect(command.disconnect).not.toHaveBeenCalled();
    await probeHanging(31000);
    expect(command.disconnect).toHaveBeenCalledTimes(1);
    expect(command.disconnect).toHaveBeenCalledWith(true);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
  });

  it("a slow-but-alive Redis is never kicked: any reply resets the miss count", async () => {
    const command = client();
    watchConsumer(worker(client(), command));
    const hang = new Promise(() => undefined);
    for (let round = 0; round < 3; round++) {
      command.call.mockReturnValue(hang);
      await probeHanging(1000 + round * 60000);
      await probeHanging(16000 + round * 60000);
      command.call.mockResolvedValue(MASTER);
      await probeConsumers(31000 + round * 60000);
    }
    expect(command.disconnect).not.toHaveBeenCalled();
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("treats an error reply (LOADING, READONLY) as alive and never kicks", async () => {
    const command = client();
    command.call.mockRejectedValue(new Error("LOADING Redis is loading the dataset in memory"));
    watchConsumer(worker(client(), command));
    for (let i = 0; i < 5; i++) await probeConsumers(1000 + i * 15000);
    expect(command.disconnect).not.toHaveBeenCalled();
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("counts a client shared by several consumers once per probe", async () => {
    const command = client();
    command.call.mockReturnValue(new Promise(() => undefined));
    watchConsumer(worker(client(), command));
    watchConsumer(worker(client(), command));
    watchConsumer(command as never);
    await probeHanging(1000);
    await probeHanging(16000);
    expect(command.call).toHaveBeenCalledTimes(2);
    expect(command.disconnect).not.toHaveBeenCalled();
  });

  it("does not count a client that ioredis is still reconnecting", async () => {
    watchConsumer(worker(client("reconnecting"), client("reconnecting")));
    await probeConsumers(1000);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("flags a worker whose run loop stopped, but ignores paused and closing ones", async () => {
    watchConsumer(worker(client(), client(), { isRunning: () => false }));
    await probeConsumers(1000);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);

    resetConsumerWatchdogForTests();
    watchConsumer(worker(client(), client(), { isRunning: () => false, isPaused: () => true }));
    watchConsumer(worker(client(), client(), { isRunning: () => false, closing: Promise.resolve() }));
    await probeConsumers(1000);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("finds both clients where BullMQ 6 keeps them", async () => {
    const blocking = client("end");
    const command = client();
    const layout6 = { client: undefined, blockingConnection: undefined };
    watchConsumer(worker(client(), client(), { ...layout6, backend: { client: Promise.resolve(command), blockingClient: Promise.resolve(blocking) } }));
    const events = client("end");
    watchConsumer({ name: "events", backend: { client: Promise.resolve(events) }, closing: undefined } as never);
    await probeConsumers(1000);
    expect(blocking.connect).toHaveBeenCalledTimes(1);
    expect(events.connect).toHaveBeenCalledTimes(1);
    blocking.status = events.status = "ready";
    await probeConsumers(2000);
    expect(command.call).toHaveBeenCalledWith("ROLE");
    expect(isConsumerHealthy(2000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("reports a worker whose blocking client cannot be found instead of passing it unchecked", async () => {
    watchConsumer(worker(client(), client(), { blockingConnection: undefined }));
    await probeConsumers(1000);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
  });

  it("revives an ended QueueEvents connection and PINGs a shared client", async () => {
    const events = client("end");
    watchConsumer({ name: "events", client: Promise.resolve(events), closing: undefined } as never);
    const shared = client();
    watchConsumer(shared as never);
    await probeConsumers(1000);
    expect(events.connect).toHaveBeenCalledTimes(1);
    expect(shared.call).toHaveBeenCalledTimes(1);
  });

  it("never fails liveness across a long outage: end then reconnecting resets the clock", async () => {
    const blocking = client("end");
    watchConsumer(worker(blocking, client("reconnecting")));
    await probeConsumers(1000);
    blocking.status = "reconnecting";
    await probeConsumers(2000);
    expect(isConsumerHealthy(1000 + 2 * DEAD_AFTER_MS)).toBe(true);
  });

  it("does not count a client whose init promise never resolves (pod started while Redis was down)", async () => {
    const pending = new Promise(() => undefined);
    watchConsumer(worker(client(), client(), { client: pending, blockingConnection: { client: pending } }));
    const probing = probeConsumers(1000);
    await jest.advanceTimersByTimeAsync(5000);
    await probing;
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(true);
  });

  it("does not disconnect a client that left ready while the PING was pending", async () => {
    const command = client();
    command.call.mockImplementation(() => {
      command.status = "reconnecting";
      return new Promise(() => undefined);
    });
    watchConsumer(worker(client(), command));
    for (let i = 0; i < 3; i++) {
      command.status = "ready";
      await probeHanging(1000 + i * 15000);
    }
    expect(command.disconnect).not.toHaveBeenCalled();
  });

  it("flags a QueueEvents whose consume loop exited", async () => {
    watchConsumer({ name: "events", client: Promise.resolve(client()), closing: undefined, running: false } as never);
    await probeConsumers(1000);
    expect(isConsumerHealthy(1000 + DEAD_AFTER_MS)).toBe(false);
  });
});
