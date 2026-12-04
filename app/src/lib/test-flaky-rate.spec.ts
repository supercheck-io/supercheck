/** @jest-environment node */
import { PgDialect } from "drizzle-orm/pg-core";

const execute = jest.fn();
jest.mock("@/utils/db", () => ({ db: { execute: (...args: unknown[]) => execute(...args) } }));

import { loadTestFlakyStats, FLAKY_WINDOW_DAYS } from "./test-flaky-rate";

describe("loadTestFlakyStats", () => {
  beforeEach(() => execute.mockReset());

  it("skips the query when there are no tests", async () => {
    await expect(loadTestFlakyStats("p1", [])).resolves.toEqual(new Map());
    expect(execute).not.toHaveBeenCalled();
  });

  it("maps rows to runs and flaky runs, scoped to the project and window", async () => {
    execute.mockResolvedValue([{ test_id: "t1", runs: 10, flaky_runs: 3 }]);

    const stats = await loadTestFlakyStats("p1", ["t1", "t2"]);

    expect(stats.get("t1")).toEqual({ runs: 10, flakyRuns: 3 });
    expect(stats.has("t2")).toBe(false);
    const query = new PgDialect().sqlToQuery(execute.mock.calls[0][0]);
    expect(query.sql).toContain("runs.project_id =");
    expect(query.sql).toContain("deleting_at IS NOT NULL");
    expect(query.sql).toContain("testRetries");
    expect(query.sql).toContain("unnest(array[");
    expect(query.params).toEqual(["t1", "t2", "p1", FLAKY_WINDOW_DAYS]);
  });
});
