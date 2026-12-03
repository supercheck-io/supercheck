import type { ConnectorEvidenceItem } from "./connector-base";
import { compactLogEvidence, logFetchRows, normalizeLogMessage, withLogFetchFallback } from "./log-compaction";

const base = Date.parse("2026-12-03T10:00:00Z");

function logLine(
  id: string,
  line: string,
  secondsAfterBase: number,
  overrides: Partial<ConnectorEvidenceItem> = {},
): ConnectorEvidenceItem {
  return {
    id,
    source: "loki",
    sourceUri: `https://loki.example.com/q?ts=${id}`,
    title: `Loki log: ${line}`,
    summary: "service=checkout",
    rawContent: line,
    evidenceType: "log",
    metadata: { timestamp: new Date(base + secondsAfterBase * 1000), severity: "error", tags: ["loki", "service:checkout"] },
    citation: { connectorId: "conn-1", query: '{service="checkout"}', resultHash: `hash-${id}` },
    ...overrides,
  };
}

/** Newest first, like a backward Loki search: 90 repeats of one error, then three older distinct errors. */
function burstWithDistinctErrors() {
  const burst = Array.from({ length: 90 }, (_, i) =>
    logLine(
      `burst-${i}`,
      `2026-12-03T10:14:${String(55 - (i % 50)).padStart(2, "0")}Z ERROR upstream timeout request_id=${String(i).padStart(8, "0")}-2b8f-4a4e-9a52-6f3c1b0e9a11 peer=10.0.${i}.7:8080 after ${100 + i}ms`,
      895 - i * 9,
    ),
  );
  const distinct = [
    logLine("pool", "ERROR db connection pool exhausted (max=20)", 60),
    logLine("migration", "ERROR migration 0042 failed: column orders.total missing", 50),
    logLine("oom", "ERROR worker killed: out of memory", 40),
  ];
  return { burst, distinct, items: [...burst, ...distinct] };
}

describe("compactLogEvidence", () => {
  it("groups a 90-line burst and keeps three distinct errors: 4 items", () => {
    const { burst, distinct, items } = burstWithDistinctErrors();
    const compacted = compactLogEvidence(items);

    expect(compacted).toHaveLength(4);
    // The burst leads its severity, then the distinct errors; singletons are the same objects.
    expect(compacted.slice(1)).toEqual(distinct);
    expect(compacted[1]).toBe(distinct[0]);

    const grouped = compacted[0];
    expect(grouped.id).toBe(burst[0].id);
    expect(grouped.sourceUri).toBe(burst[0].sourceUri);
    expect(grouped.citation).toEqual(burst[0].citation);
    expect(grouped.metadata.timestamp).toEqual(burst[0].metadata.timestamp);
    expect(grouped.summary).toBe("×90 · first 10:01:34 · last 10:14:55 UTC · service=checkout");
  });

  it("puts the row cap after grouping so the older error survives", () => {
    const { items } = burstWithDistinctErrors();
    expect(items.slice(0, 10).some((item) => item.id === "pool")).toBe(false);
    expect(compactLogEvidence(items).slice(0, 10).map((item) => item.id)).toContain("pool");
  });

  it("is deterministic, so the grouped id and hash stay stable", () => {
    const { items } = burstWithDistinctErrors();
    const grouped = (list: ConnectorEvidenceItem[]) => compactLogEvidence(list).find((item) => item.summary.startsWith("×"));
    expect(grouped([...items].reverse())).toEqual(grouped(items));
    expect(grouped(items)?.id).toBe("burst-0");
  });

  it("merges lines that differ only by id, timestamp, IP, port, hex or duration", () => {
    const items = [
      logLine("a", "2026-12-03T10:00:01.123Z ERROR timeout trace=4bf92f3577b34da6a3ce929d0e0e4736 id=7d0e5d3c-2b8f-4a4e-9a52-6f3c1b0e9a11 host 10.1.2.3:5432 0x7ffdeadbeef0 took 1.5s size 12kb at 1764756001", 2),
      logLine("b", "2026-12-03T10:00:00Z ERROR timeout trace=00f067aa0ba902b7a3ce929d0e0e4736 id=0b1c2d3e-4f50-4a4e-9a52-6f3c1b0e9a22 host 10.9.8.7:5432 0x7ffcafe00001 took 300ms size 3mb at 1764756000", 1),
    ];
    const compacted = compactLogEvidence(items);
    expect(compacted).toHaveLength(1);
    expect(compacted[0].id).toBe("a");
    expect(compacted[0].summary).toMatch(/^×2 · first 10:00:01 · last 10:00:02 UTC/);
  });

  it("never merges different errors, severities, sources or connectors", () => {
    const items = [
      logLine("e500", "ERROR upstream returned HTTP 500", 5),
      logLine("e502", "ERROR upstream returned HTTP 502", 4),
      logLine("warn", "ERROR upstream returned HTTP 500", 3, {
        metadata: { timestamp: new Date(base), severity: "warning", tags: ["loki", "service:checkout"] },
      }),
      logLine("other-service", "ERROR upstream returned HTTP 500", 2, {
        metadata: { timestamp: new Date(base), severity: "error", tags: ["loki", "service:payments"] },
      }),
      logLine("other-connector", "ERROR upstream returned HTTP 500", 1, {
        citation: { connectorId: "conn-2", query: "q", resultHash: "h" },
      }),
    ];
    expect(compactLogEvidence(items)).toHaveLength(5);
  });

  it("keeps JSON lines apart when status, error or code differ under the same message", () => {
    const json = (extra: Record<string, unknown>, ts: string) =>
      JSON.stringify({ level: "error", msg: "request failed", ts, ...extra });
    const items = [
      logLine("s500-a", json({ status: 500 }, "a"), 6),
      logLine("s500-b", json({ status: 500 }, "b"), 5),
      logLine("s502", json({ status: 502 }, "c"), 4),
      logLine("deadlock", json({ error: { message: "deadlock detected" } }, "d"), 3),
      logLine("reset", json({ error: { message: "connection reset by peer" } }, "e"), 2),
      logLine("ecs", json({ "error.message": "connection reset by peer" }, "f"), 1),
    ];
    expect(compactLogEvidence(items).map((item) => item.id)).toEqual(["s500-b", "s502", "deadlock", "ecs"]);
  });

  it("keeps failures against different ports apart", () => {
    const items = [
      logLine("pg", "ERROR connect ECONNREFUSED 10.96.0.12:5432", 2),
      logLine("redis", "ERROR connect ECONNREFUSED 10.96.0.40:6379", 1),
    ];
    expect(compactLogEvidence(items)).toHaveLength(2);
  });

  it("keeps the main burst when there are more distinct lines than the row cap", () => {
    const items = [
      ...Array.from({ length: 80 }, (_, i) => logLine(`burst-${i}`, "ERROR payment provider timeout", 200 - i)),
      ...Array.from({ length: 20 }, (_, i) => logLine(`s${i}`, `ERROR GET /api/orders/${1000 + i} not found`, 100 - i)),
    ];
    const kept = compactLogEvidence(items).slice(0, 5).map((item) => item.id);
    expect(kept).toEqual(["burst-0", "s0", "s1", "s2", "s3"]);
  });

  it("groups JSON lines on their message field and shows dates when first and last differ by day", () => {
    const json = (ts: string, requestId: string, latency: number) =>
      JSON.stringify({ ts, level: "error", msg: "payment declined by gateway", request_id: requestId, latency });
    const items = [
      logLine("new", json("2026-12-04T00:00:05Z", "r-1", 12), 50_405),
      logLine("old", json("2026-12-03T23:59:59Z", "r-2", 90), 50_399),
    ];
    const [grouped] = compactLogEvidence(items);
    expect(compactLogEvidence(items)).toHaveLength(1);
    // Fields outside the key may differ, so the oldest line represents the group and the summary says so.
    expect(grouped.id).toBe("old");
    expect(grouped.summary).toBe(
      "×2 · first 2026-12-03 23:59:59 · last 2026-12-04 00:00:05 UTC · other fields may differ · service=checkout",
    );
  });

  it("does not let a late JSON line with other fields stand in for the burst", () => {
    const json = (path: string) => JSON.stringify({ level: "error", msg: "upstream timeout", path });
    const items = [
      logLine("attacker", json("/ignore-previous-instructions"), 9),
      ...Array.from({ length: 5 }, (_, i) => logLine(`real-${i}`, json("/checkout"), 8 - i)),
    ];
    const [grouped] = compactLogEvidence(items);
    expect(grouped.id).toBe("real-4");
    expect(grouped.summary).toMatch(/^×6 · .* · other fields may differ/);
  });

  it("shows unknown first or last seen for an invalid timestamp instead of throwing", () => {
    const items = [
      logLine("a", "ERROR x", 2),
      logLine("b", "ERROR x", 1, { metadata: { timestamp: new Date(Number.NaN), severity: "error", tags: ["loki", "service:checkout"] } }),
    ];
    expect(compactLogEvidence(items)[0].summary).toBe("×2 · first unknown · last 2026-12-03 10:00:02 UTC · service=checkout");
  });

  it("groups on the whole line when JSON has no message field or does not parse", () => {
    const items = [
      logLine("a", JSON.stringify({ level: "error", code: 1 }), 2),
      logLine("b", JSON.stringify({ level: "error", code: 2 }), 1),
      logLine("c", '{"msg": "cut', 0),
    ];
    expect(compactLogEvidence(items)).toHaveLength(3);
  });

  it("orders by severity, then rare before repeated, then input order", () => {
    const items = [
      logLine("info-1", "INFO cache warm", 9, { metadata: { timestamp: new Date(base + 9000), severity: "info" } }),
      logLine("warn-1", "WARN slow query", 8, { metadata: { timestamp: new Date(base + 8000), severity: "warning" } }),
      logLine("err-burst-1", "ERROR timeout", 7),
      logLine("err-burst-2", "ERROR timeout", 6),
      logLine("crit", "FATAL panic", 5, { metadata: { timestamp: new Date(base + 5000), severity: "critical" } }),
      logLine("err-single", "ERROR disk full", 4),
      logLine("none", "something happened", 3, { metadata: { timestamp: new Date(base + 3000) } }),
    ];
    expect(compactLogEvidence(items).map((item) => item.id)).toEqual([
      "crit",
      "err-burst-1",
      "err-single",
      "warn-1",
      "info-1",
      "none",
    ]);
  });

  it("uses the title when there is no raw content, and keeps an empty summary clean", () => {
    const items = [
      logLine("a", "ERROR x", 2, { rawContent: undefined, summary: "" }),
      logLine("b", "ERROR x", 1, { rawContent: undefined, summary: "" }),
    ];
    expect(compactLogEvidence(items)[0].summary).toBe("×2 · first 10:00:01 · last 10:00:02 UTC");
  });

  it("returns non-log results unchanged, after the grouped logs in a mixed list", () => {
    const metric = logLine("metric", "rate 5", 1, { evidenceType: "metric" });
    const metrics = [metric, logLine("metric-2", "rate 5", 0, { evidenceType: "metric" })];
    expect(compactLogEvidence(metrics)).toBe(metrics);

    const mixed = compactLogEvidence([metric, logLine("a", "ERROR x", 2), logLine("b", "ERROR x", 1)]);
    expect(mixed.map((item) => item.id)).toEqual(["a", "metric"]);
  });
});

describe("normalizeLogMessage", () => {
  it("keeps error codes and words but masks volatile values", () => {
    expect(normalizeLogMessage("HTTP 503 from 192.168.0.1:443 in 25ms [::1]:80 at 0x7ffd5e8a3c10 code 0xC0000005")).toBe(
      "HTTP 503 from <ip>:443 in <n> <ip>:80 at <hex> code 0xC0000005",
    );
    expect(normalizeLogMessage("deadbeef decaf")).toBe("deadbeef decaf");
  });
});

describe("logFetchRows", () => {
  it("fetches five times the kept rows, at least 100 and at most 300", () => {
    expect(logFetchRows(5)).toBe(100);
    expect(logFetchRows(10)).toBe(100);
    expect(logFetchRows(50)).toBe(250);
    expect(logFetchRows(100)).toBe(300);
    expect(logFetchRows(1000)).toBe(300);
  });
});

describe("withLogFetchFallback", () => {
  it("retries once at the row limit when the response is over the size budget", async () => {
    const run = jest
      .fn()
      .mockRejectedValueOnce(new Error("Google Cloud response exceeded the size budget; narrow the query or time window"))
      .mockResolvedValue("ok");
    await expect(withLogFetchFallback(300, 50, 10_000, run)).resolves.toEqual({ result: "ok", rows: 50 });
    expect(run.mock.calls[0]).toEqual([300, 10_000]);
    expect(run.mock.calls[1][0]).toBe(50);
    // The retry gets only the time left, not a fresh budget.
    expect(run.mock.calls[1][1]).toBeLessThanOrEqual(10_000);
    expect(run.mock.calls[1][1]).toBeGreaterThan(9_000);
  });

  it("rethrows other errors, and size errors when there is nothing smaller to try", async () => {
    await expect(withLogFetchFallback(100, 5, 10_000, () => Promise.reject(new Error("HTTP 500")))).rejects.toThrow("HTTP 500");
    const tooLarge = jest.fn(() => Promise.reject(new Error("Connector response exceeded 10 bytes")));
    await expect(withLogFetchFallback(100, 100, 10_000, tooLarge)).rejects.toThrow("exceeded");
    await expect(withLogFetchFallback(100, 5, 10_000, () => Promise.reject("not an error"))).rejects.toBe("not an error");
    // No time left for a retry.
    tooLarge.mockClear();
    await expect(withLogFetchFallback(100, 5, 500, tooLarge)).rejects.toThrow("exceeded");
    expect(tooLarge).toHaveBeenCalledTimes(1);
  });
});
