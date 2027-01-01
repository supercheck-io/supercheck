const mockResults: unknown[][] = [];
const mockExecute = jest.fn();
const mockSelect = jest.fn();
jest.mock("@/utils/db", () => {
  const chain: unknown = new Proxy(function () {}, {
    get: (_t, prop) => (prop === "then" ? (resolve: (rows: unknown[]) => void) => resolve(mockResults.shift() ?? []) : () => chain),
  });
  return {
    db: {
      select: (...args: unknown[]) => {
        mockSelect(...args);
        return chain;
      },
      execute: () => Promise.resolve(mockResults.shift() ?? []),
      transaction: (fn: (tx: unknown) => unknown) => fn({ execute: mockExecute }),
    },
  };
});
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ warn: jest.fn(), error: jest.fn() }) }));
jest.mock("@/lib/sre/incident-lifecycle", () => ({ recoverableTrigger: jest.fn(), incidentHasFailingCheck: jest.fn(), openedByAlert: jest.fn(), recoveryInCurrentOpenPeriod: jest.fn() }));
const mockGate = jest.fn();
jest.mock("@/sre/lib/feature-gates", () => ({ isSreBackgroundAlertTriageEnabled: () => mockGate() }));
const mockHandleRecovery = jest.fn();
const mockRecoveredSince = jest.fn();
const mockStartTriage = jest.fn();
jest.mock("@/sre/lib/background-alert-triage", () => ({
  handleSourceRecovery: (...a: unknown[]) => mockHandleRecovery(...a),
  startAutomaticIncidentTriage: (...a: unknown[]) => mockStartTriage(...a),
}));
jest.mock("@/lib/sre/source-recovery", () => ({ ...jest.requireActual("@/lib/sre/source-recovery"), sourceRecoveredSince: (...a: unknown[]) => mockRecoveredSince(...a) }));
const mockFailStale = jest.fn();
const mockFailStaleRuns = jest.fn();
jest.mock("@/sre/lib/stale-run-recovery", () => ({
  STALE_RUN_AFTER_MS: 5 * 60_000,
  failStaleSreRuns: (...a: unknown[]) => mockFailStaleRuns(...a),
  failStaleSreInvestigationRunsForIncident: (...a: unknown[]) => mockFailStale(...a),
}));
// Tested against a database in incident-sweep.db.spec.ts.
jest.mock("./control-plane-signal-relay", () => ({ relayControlPlaneSignals: () => Promise.resolve(0), failureSignalInFlight: () => true }));

import { reconcileRecoveries, retriageStaleRuns, shouldRetriage, sweepSreIncidents } from "./incident-sweep";

const now = new Date("2026-01-01T12:00:00Z");
const firedAt = "2026-01-01T11:00:00.000Z";
const recoveredAt = new Date("2026-01-01T11:30:00Z");
const monitorRow = (over: Record<string, unknown> = {}) => ({
  organizationId: "org-1", projectId: "proj-1", sourceId: "mon-1", name: "API", alertConfig: null, firedAt, ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockResults.length = 0;
  mockGate.mockReturnValue(true);
  mockExecute.mockResolvedValue([{ locked: true }]);
  mockFailStaleRuns.mockResolvedValue(0);
  mockHandleRecovery.mockResolvedValue({ resolved: [{ id: "inc-1" }], recovered: [] });
  mockStartTriage.mockResolvedValue({ success: true, investigationRunId: "run-2" });
});

describe("reconcileRecoveries", () => {
  it("resolves a recovered source with the worker's arguments, scoped to the source row", async () => {
    mockResults.push([monitorRow()], []);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    expect(await reconcileRecoveries()).toBe(1);
    expect(mockRecoveredSince).toHaveBeenCalledWith("monitor", "mon-1", new Date(firedAt), undefined);
    expect(mockHandleRecovery).toHaveBeenCalledWith({
      organizationId: "org-1", projectId: "proj-1", sourceType: "monitor", sourceId: "mon-1", targetName: "API",
      autoResolve: true, recoveredAt, discriminator: `monitor:mon-1:${recoveredAt.toISOString()}:sweep`,
    });
  });

  it("resolves job sources too, and keeps each tenant's scope apart", async () => {
    mockResults.push([monitorRow()], [monitorRow({ organizationId: "org-2", projectId: "proj-2", sourceId: "job-1", name: "Nightly" })]);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    await reconcileRecoveries();
    expect(mockHandleRecovery).toHaveBeenCalledTimes(2);
    expect(mockHandleRecovery.mock.calls[1][0]).toMatchObject({ organizationId: "org-2", projectId: "proj-2", sourceType: "job", sourceId: "job-1" });
  });

  it("leaves a source that is still down or has a newer failure alone", async () => {
    mockResults.push([monitorRow()], []);
    mockRecoveredSince.mockResolvedValue(null);
    expect(await reconcileRecoveries()).toBe(0);
    expect(mockHandleRecovery).not.toHaveBeenCalled();
  });

  it("counts nothing when the lifecycle refuses a stale recovery (newer failure alert)", async () => {
    mockResults.push([monitorRow()], []);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    mockHandleRecovery.mockResolvedValue({ resolved: [], recovered: [] });
    expect(await reconcileRecoveries()).toBe(0);
  });

  it("passes the source's own autoResolve switch on", async () => {
    mockResults.push([monitorRow({ alertConfig: { autoResolveIncident: false } })], []);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    await reconcileRecoveries();
    expect(mockHandleRecovery).toHaveBeenCalledWith(expect.objectContaining({ autoResolve: false }));
  });

  it("checks a recovery threshold above 1 against the source's pass streak", async () => {
    mockResults.push([monitorRow({ sourceId: "mon-2", alertConfig: { recoveryThreshold: 3 } })], []);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    expect(await reconcileRecoveries()).toBe(1);
    expect(mockRecoveredSince).toHaveBeenCalledWith("monitor", "mon-2", new Date(firedAt), 3);
  });

  it("stops at the tick's wall-clock budget", async () => {
    mockResults.push([monitorRow(), monitorRow({ sourceId: "mon-2" })], []);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    expect(await reconcileRecoveries(now, Date.now() - 1)).toBe(0);
    expect(mockHandleRecovery).not.toHaveBeenCalled();
  });

  it("keeps going when one source fails", async () => {
    mockResults.push([monitorRow(), monitorRow({ sourceId: "mon-2" })], []);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    mockHandleRecovery.mockRejectedValueOnce(new Error("db")).mockResolvedValue({ resolved: [{ id: "i" }], recovered: [] });
    expect(await reconcileRecoveries()).toBe(1);
  });
});

describe("shouldRetriage", () => {
  const stale = { origin: "auto" as const, status: "failed", startedAt: new Date(now.getTime() - 3_600_000), errorCode: "stale_run" };
  it("retries once when the only automatic run failed as stale", () => {
    expect(shouldRetriage([stale], now)).toBe(true);
  });
  it("never retries twice: a second automatic run (the retry) blocks it", () => {
    expect(shouldRetriage([stale, { ...stale, errorCode: "provider_error" }], now)).toBe(false);
    expect(shouldRetriage([stale, { ...stale, status: "running", errorCode: null, startedAt: now }], now)).toBe(false);
  });
  it("ignores other failures, manual-only incidents and already triaged ones", () => {
    expect(shouldRetriage([{ ...stale, errorCode: "provider_error" }], now)).toBe(false);
    expect(shouldRetriage([{ ...stale, origin: "manual" }], now)).toBe(false);
    expect(shouldRetriage([stale, { origin: "manual", status: "completed", startedAt: now, errorCode: null }], now)).toBe(false);
    expect(shouldRetriage([stale, { origin: "manual", status: "running", startedAt: now, errorCode: null }], now)).toBe(false);
  });
});

describe("retriageStaleRuns", () => {
  const stale = { origin: "auto", status: "failed", startedAt: new Date(now.getTime() - 3_600_000), errorCode: "stale_run" };
  const incident = { id: "inc-1", organizationId: "org-1", projectId: "proj-1" };

  it("starts triage once through the shared gated path, with the incident's scope", async () => {
    mockResults.push([incident], [stale]);
    expect(await retriageStaleRuns(now)).toBe(1);
    expect(mockFailStale).toHaveBeenCalledWith({ organizationId: "org-1", projectId: "proj-1", incidentId: "inc-1" });
    expect(mockStartTriage).toHaveBeenCalledTimes(1);
    expect(mockStartTriage).toHaveBeenCalledWith({ organizationId: "org-1", projectId: "proj-1", incidentId: "inc-1" });
  });

  it("does not start again once the retry exists", async () => {
    mockResults.push([incident], [stale, { ...stale, status: "failed", errorCode: null }]);
    expect(await retriageStaleRuns(now)).toBe(0);
    expect(mockStartTriage).not.toHaveBeenCalled();
  });

  it("counts nothing when a gate refuses (flag, AI config, billing, org cap, policy)", async () => {
    mockResults.push([incident], [stale]);
    mockStartTriage.mockResolvedValue({ skipped: true, reason: "triage_billing" });
    expect(await retriageStaleRuns(now)).toBe(0);
  });
});

describe("sweepSreIncidents", () => {
  it("gives re-triage its own budget when recovery work is slow", async () => {
    let clock = Date.now();
    const spy = jest.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      mockRecoveredSince.mockImplementation(async () => {
        clock += 45_000;
        return recoveredAt;
      });
      mockResults.push(
        [], // no incident waits for its first message
        [monitorRow(), monitorRow({ sourceId: "mon-2" })], [],
        [{ id: "inc-1", organizationId: "org-1", projectId: "proj-1" }],
        [{ origin: "auto", status: "failed", startedAt: new Date(0), errorCode: "stale_run" }],
      );
      expect(await sweepSreIncidents(now)).toEqual({ failedStale: 0, announced: 0, reconciled: 1, retriaged: 1, requeued: 0, relayed: 0, signalled: 0 });
    } finally {
      spy.mockRestore();
    }
  });

  it("does nothing when SRE is off", async () => {
    mockGate.mockReturnValue(false);
    expect(await sweepSreIncidents(now)).toEqual({ skipped: "disabled" });
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("skips the tick when another replica holds the lock", async () => {
    mockExecute.mockResolvedValue([{ locked: false }]);
    expect(await sweepSreIncidents(now)).toEqual({ skipped: "locked" });
    expect(mockSelect).not.toHaveBeenCalled();
  });

  it("runs both branches under the lock", async () => {
    mockResults.push([], [monitorRow()], [], [{ id: "inc-1", organizationId: "org-1", projectId: "proj-1" }], [
      { origin: "auto", status: "failed", startedAt: new Date(0), errorCode: "stale_run" },
    ]);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    expect(await sweepSreIncidents(now)).toEqual({ failedStale: 0, announced: 0, reconciled: 1, retriaged: 1, requeued: 0, relayed: 0, signalled: 0 });
  });

  it("fails stale runs of any origin first, and a failing stale sweep does not starve the other branches", async () => {
    mockFailStaleRuns.mockResolvedValueOnce(2);
    expect(await sweepSreIncidents(now)).toEqual({ failedStale: 2, announced: 0, reconciled: 0, retriaged: 0, requeued: 0, relayed: 0, signalled: 0 });
    mockFailStaleRuns.mockRejectedValueOnce(new Error("db down"));
    mockResults.push([], [monitorRow()], []);
    mockRecoveredSince.mockResolvedValue(recoveredAt);
    expect(await sweepSreIncidents(now)).toEqual({ failedStale: 0, announced: 0, reconciled: 1, retriaged: 0, requeued: 0, relayed: 0, signalled: 0 });
  });
});
