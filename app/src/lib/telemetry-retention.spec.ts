import {
  TELEMETRY_RETENTION_RULES,
  buildPurgeBatchSql,
  resolveBatchSize,
  resolveSafetyLimit,
  purgeTelemetryTable,
  resolveRetentionDays,
} from "./telemetry-retention";

const rule = TELEMETRY_RETENTION_RULES[0];

describe("telemetry retention config", () => {
  it("uses the default for missing or invalid values and honours valid ones", () => {
    expect(resolveRetentionDays(rule, {})).toBe(rule.defaultDays);
    for (const bad of ["", "0", "-3", "1.5", "abc", "99999"])
      expect(resolveRetentionDays(rule, { [rule.envVar!]: bad })).toBe(rule.defaultDays);
    expect(resolveRetentionDays(rule, { [rule.envVar!]: "14" })).toBe(14);
  });

  it("raises a setting below a rule's minimum to that minimum", () => {
    const receipts = TELEMETRY_RETENTION_RULES.find((r) => r.table === "monitor_group_evaluations")!;
    expect(receipts.minDays).toBe(2);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveRetentionDays(receipts, { [receipts.envVar!]: "1" })).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("MONITOR_GROUP_EVALUATION_RETENTION_DAYS=1 is below the minimum 2"));
    warn.mockRestore();
    expect(resolveRetentionDays(receipts, { [receipts.envVar!]: "2" })).toBe(2);
    expect(resolveRetentionDays(receipts, { [receipts.envVar!]: "30" })).toBe(30);
    expect(resolveRetentionDays(receipts, {})).toBe(14);
  });

  it("rejects non-integer inputs in SQL building", () => {
    expect(() => buildPurgeBatchSql(rule, 7, 0)).toThrow();
    expect(() => buildPurgeBatchSql(rule, Number("1; DROP"), 10)).toThrow();
  });

  it("clamps batch size and safety limit", () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolveBatchSize("50")).toBe(50);
    for (const bad of ["0", "-1", "abc", "10001"]) expect(resolveBatchSize(bad)).toBe(1000);
    expect(resolveSafetyLimit("5")).toBe(5);
    for (const bad of ["0", "-5", "x"]) expect(resolveSafetyLimit(bad)).toBe(200000);
  });

  it("pages by keyset and stops at the cap", async () => {
    const sqls: string[] = [];
    const run = jest.fn(async (s: string) => {
      sqls.push(s);
      const n = Number(/LIMIT (\d+) FOR/.exec(s)?.[1]);
      return [{ picked: n, deleted: n, last_time: "2020-01-01 00:00:00", last_id: "00000000-0000-0000-0000-00000000000" + sqls.length }];
    });
    const total = await purgeTelemetryTable(run, { ...rule, minSafetyLimit: undefined }, { days: 7, batchSize: 100, maxRecords: 250 });
    expect(total).toBe(250);
    expect(sqls.map((s) => /LIMIT (\d+) FOR/.exec(s)?.[1])).toEqual(["100", "100", "50"]);
    expect(sqls[0]).not.toContain("> ('");
    expect(sqls[1]).toContain("> ('2020-01-01 00:00:00'::timestamptz");
    expect(sqls[0]).toContain("FOR UPDATE SKIP LOCKED");
  });

  it("applies a per-rule floor to the safety limit", async () => {
    const run = jest.fn(async () => [{ picked: 1, deleted: 1, last_time: "2020-01-01", last_id: "00000000-0000-0000-0000-000000000001" }]);
    const small = { ...rule, minSafetyLimit: 3 };
    expect(await purgeTelemetryTable(run, small, { days: 7, batchSize: 1, maxRecords: 1 })).toBe(3);
  });
});

describe("Copilot chat retention", () => {
  const chats = TELEMETRY_RETENTION_RULES.find((r) => r.table === "sre_chat_conversations")!;
  it("removes chats idle for 90 days, with no setting to change it", () => {
    expect(chats).toMatchObject({ timeColumn: "updated_at", defaultDays: 90 });
    expect(chats.envVar).toBeUndefined();
    expect(resolveRetentionDays(chats, {})).toBe(90);
  });
});
