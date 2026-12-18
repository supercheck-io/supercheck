const calls: string[] = [];
let processor: (job: { name: string }) => Promise<void>;
let publish: jest.Mock;
let remind: jest.Mock;
let dueRows: Array<{ id: string; organizationId: string; domain: string | null; missing?: number; verified?: boolean }> = [];
const ensureCustomHostname = jest.fn();
const isCloudflareSaasEnabled = jest.fn(() => false);
const sweepOrphanCustomHostnames = jest.fn(async () => 0);
const checkFeatureAvailability = jest.fn(async (..._args: unknown[]) => ({ available: true }));

jest.mock("bullmq", () => ({
  Queue: jest.fn().mockImplementation(() => ({ on: jest.fn(), close: jest.fn(), upsertJobScheduler: jest.fn().mockResolvedValue(undefined) })),
  Worker: jest.fn().mockImplementation((_name: string, fn: typeof processor) => {
    processor = fn;
    return { on: jest.fn(), close: jest.fn() };
  }),
}));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn(async () => ({ duplicate: jest.fn() })) }));
jest.mock("@/utils/db", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["select", "from", "where", "limit", "update", "set", "returning"]) chain[m] = () => chain;
  chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(dueRows).then(resolve);
  return { db: chain };
});
jest.mock("@/lib/status-page-domain-check", () => ({ checkStatusPageDomain: jest.fn(), MISSING_PROOF_CHECKS_BEFORE_RELEASE: 7 }));
jest.mock("@/lib/middleware/plan-enforcement", () => ({ checkFeatureAvailability: (...a: unknown[]) => checkFeatureAvailability(...a) }));
jest.mock("@/lib/cloudflare-custom-hostnames", () => ({
  ensureCustomHostname: (...a: unknown[]) => ensureCustomHostname(...a),
  isCloudflareSaasEnabled: () => isCloudflareSaasEnabled(),
  sweepOrphanCustomHostnames: () => sweepOrphanCustomHostnames(),
}));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/status-page-reconciliation", () => ({ reconcileStatusPages: jest.fn() }));
jest.mock("@/lib/consumer-watchdog", () => ({ watchConsumer: jest.fn() }));
jest.mock("@/lib/sentry-lazy", () => ({ checkedTick: async (_n: string, _s: unknown, fn: () => Promise<unknown>) => { await fn(); } }));
jest.mock("@/lib/incident-notifications/delivery-worker", () => ({
  enqueuePendingDeliveries: jest.fn(async () => { calls.push("deliveries"); }),
  processDelivery: jest.fn(),
}));
jest.mock("@/lib/maintenance/windows", () => ({ advanceMaintenanceWindows: jest.fn(async () => { calls.push("advance"); return 0; }) }));
jest.mock("@/lib/maintenance/status-page-posts", () => ({
  publishMaintenanceOccurrences: (...a: unknown[]) => publish(...a),
  sendMaintenanceReminders: (...a: unknown[]) => remind(...a),
}));

import { initializeStatusPageScheduler, shutdownStatusPageScheduler } from "./status-page-scheduler";
import { checkStatusPageDomain } from "@/lib/status-page-domain-check";

describe("status page tick for maintenance", () => {
  beforeEach(() => {
    calls.length = 0;
    publish = jest.fn(async () => { calls.push("publish"); return 0; });
    remind = jest.fn(async () => { calls.push("remind"); return 0; });
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    await shutdownStatusPageScheduler();
    jest.restoreAllMocks();
  });

  it("advances windows, posts occurrences, sends reminders, then expands deliveries so a reminder goes out on its tick", async () => {
    await initializeStatusPageScheduler();
    await processor({ name: "tick" });
    expect(calls).toEqual(["advance", "publish", "remind", "deliveries"]);
  });

  it("skips a tick while the previous one is still running, then runs again", async () => {
    let release!: () => void;
    publish = jest.fn(async () => { calls.push("publish"); await new Promise<void>((resolve) => { release = resolve; }); return 0; });
    await initializeStatusPageScheduler();
    const slow = processor({ name: "tick" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await processor({ name: "tick" });
    expect(publish).toHaveBeenCalledTimes(1);
    release();
    await slow;
    publish.mockImplementation(async () => 0);
    await processor({ name: "tick" });
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("keeps the rest of the tick running when posting or reminders fail", async () => {
    publish.mockRejectedValue(new Error("db down"));
    remind.mockRejectedValue(new Error("db down"));
    await initializeStatusPageScheduler();
    await expect(processor({ name: "tick" })).resolves.toBeUndefined();
    expect(calls).toEqual(["advance", "deliveries"]);
  });
});

describe("daily custom domain recheck on Cloud", () => {
  beforeEach(() => {
    publish = jest.fn(async () => 0);
    remind = jest.fn(async () => 0);
    dueRows = [{ id: "page-1", organizationId: "org-1", domain: "status.customer.test", missing: 0, verified: true }];
    checkFeatureAvailability.mockResolvedValue({ available: true });
    ensureCustomHostname.mockReset().mockResolvedValue({ status: "active", sslStatus: "active" });
    isCloudflareSaasEnabled.mockReturnValue(true);
  });
  afterEach(async () => {
    dueRows = [];
    isCloudflareSaasEnabled.mockReturnValue(false);
    await shutdownStatusPageScheduler();
  });

  it("re-registers the hostname with Cloudflare while DNS still points at Supercheck", async () => {
    jest.mocked(checkStatusPageDomain).mockResolvedValue("valid");
    await initializeStatusPageScheduler();
    await processor({ name: "tick" });
    expect(ensureCustomHostname).toHaveBeenCalledWith("status.customer.test");
  });

  it("does not re-register when DNS no longer points at Supercheck", async () => {
    jest.mocked(checkStatusPageDomain).mockResolvedValue("invalid");
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    await initializeStatusPageScheduler();
    await processor({ name: "tick" });
    expect(ensureCustomHostname).not.toHaveBeenCalled();
  });

  it("does not re-register for an organization that lost custom domains", async () => {
    jest.mocked(checkStatusPageDomain).mockResolvedValue("valid");
    checkFeatureAvailability.mockResolvedValue({ available: false });
    await initializeStatusPageScheduler();
    await processor({ name: "tick" });
    expect(checkFeatureAvailability).toHaveBeenCalledWith("org-1", "customDomains");
    expect(ensureCustomHostname).not.toHaveBeenCalled();
  });

  it("sweeps orphaned hostnames at most once a day", async () => {
    jest.mocked(checkStatusPageDomain).mockResolvedValue("valid");
    await initializeStatusPageScheduler();
    await processor({ name: "tick" });
    await processor({ name: "tick" });
    expect(sweepOrphanCustomHostnames).toHaveBeenCalledTimes(1);
  });

  it("keeps the tick running when Cloudflare fails", async () => {
    jest.mocked(checkStatusPageDomain).mockResolvedValue("valid");
    ensureCustomHostname.mockRejectedValue(new Error("Cloudflare API failed (500)"));
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await initializeStatusPageScheduler();
    await expect(processor({ name: "tick" })).resolves.toBeUndefined();
  });
});
