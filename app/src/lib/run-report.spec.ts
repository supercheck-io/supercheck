import { PgDialect } from "drizzle-orm/pg-core";
import { RUN_REPORT_ENTITY_TYPES, runHasReport, runHasReportSql } from "./run-report";

describe("run report helpers", () => {
  it("counts a report only when its stored location is set", () => {
    expect(runHasReport("http://rustfs/r/index.html")).toBe(true);
    expect(runHasReport(null)).toBe(false);
    expect(runHasReport(undefined)).toBe(false);
    expect(runHasReport("")).toBe(false);
  });

  it("covers job, k6 job, test and k6 test reports", () => {
    expect(RUN_REPORT_ENTITY_TYPES).toEqual(["job", "k6_job", "test", "k6_test"]);
  });

  it("renders an exists() that requires a stored location and every entity type", () => {
    const { sql, params } = new PgDialect().sqlToQuery(runHasReportSql());
    expect(sql).toMatch(/^exists\(select 1 from "reports"/);
    expect(sql).toContain('"reports"."s3_url" is not null');
    expect(params).toEqual(["job", "k6_job", "test", "k6_test"]);
  });
});
