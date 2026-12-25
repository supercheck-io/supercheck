import { dirname } from "node:path";

import { validateJobCron } from "./job-cron-validation";

describe("validateJobCron (c10)", () => {
  it.each(["* * * * * *", "*/5 * * * * *", "* * * *", "not a cron", "@hourly", "61 * * * *", "* * * * * * *", "H * * * *", "H/5 * * * *", "0 0 30 2 *", "0 0 31 2,4 *", 42, {}])("rejects %j", (cron: unknown) => {
    expect(validateJobCron(cron)).toEqual(expect.any(String));
  });
  it.each(["* * * * *", "*/5 * * * *", "0 * * * *", "0 9 * * 1-5", "0,1 * * * *", "0 0 29 2 *", "0 0 31 * *", "0 0 L 2 *", "0 0 31 2,4 1", "0 0 31 4 1", "0 0 30,31 1,2 *"])("accepts %j", (cron) => {
    expect(validateJobCron(cron)).toBeNull();
  });
  it("treats an empty schedule as unscheduled", () => {
    expect(validateJobCron("")).toBeNull();
    expect(validateJobCron(undefined)).toBeNull();
  });
  it("accepts exactly the schedules the queue can run", () => {
    // The parser of the installed BullMQ, which has its own version of cron-parser.
    const { CronExpressionParser } = jest.requireActual(require.resolve("cron-parser", { paths: [dirname(require.resolve("bullmq"))] }));
    for (const day of ["*", "?", "L", "1", "29", "30", "31", "28-31", "30,31", "31/2", "1,L", "31,L", "*/30"]) {
      for (const month of ["*", "1", "2", "4", "feb", "2-2", "2,4", "2,4,6", "1,2", "4/5", "*/2"]) {
        for (const weekday of ["*", "?", "1", "0-7", "0-6", "1-7", "*/1", "1-5", "5#5", "1L"]) {
          const cron = `0 9 ${day} ${month} ${weekday}`;
          let runs = true;
          try {
            CronExpressionParser.parse(cron, { currentDate: new Date("2026-12-24T17:00:00Z"), tz: "UTC" }).next();
          } catch {
            runs = false;
          }
          expect(`${cron}: ${validateJobCron(cron) === null}`).toBe(`${cron}: ${runs}`);
        }
      }
    }
  });
});
