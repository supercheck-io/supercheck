jest.mock("@/utils/db", () => ({ db: {} }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
import { windowInputSchema, windowState, windowUpdateSchema } from "./windows";

const at = (m: number) => new Date(Date.UTC(2026, 10, 20, 1, m));
const row = (extra = {}) => ({ recurrence: "once", cancelledAt: null, completedAt: null, occurrenceStartsAt: at(0), occurrenceEndsAt: at(60), ...extra });

describe("windowState", () => {
  it.each([
    [row(), at(-1), "scheduled"],
    [row(), at(0), "active"],
    [row(), at(59), "active"],
    [row(), at(60), "completed"],
    [row({ completedAt: at(30) }), at(10), "completed"],
    [row({ cancelledAt: at(5) }), at(10), "cancelled"],
    [row({ occurrenceStartsAt: null, occurrenceEndsAt: null }), at(10), "scheduled"],
    // A series past its occurrence end, before the tick moves it on, is still upcoming.
    [row({ recurrence: "daily" }), at(60), "scheduled"],
    [row({ recurrence: "weekly", cancelledAt: at(70) }), at(80), "cancelled"],
  ])("%j at %s is %s", (value, now, state) => {
    expect(windowState(value as never, now)).toBe(state);
  });
});

describe("window dates", () => {
  const base = { title: "t", scope: "project", recurrence: "once", timezone: "UTC", localStartTime: "23:59", durationMinutes: 60 };
  it("rejects a start after 2100 with a clear message instead of failing later", () => {
    const parsed = windowInputSchema.safeParse({ ...base, startsOn: "9999-12-31" });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0].message).toBe("Use a date before 2101");
    expect(windowInputSchema.safeParse({ ...base, startsOn: "2100-12-31" }).success).toBe(true);
  });
});

describe("window text limits", () => {
  const base = { scope: "project", recurrence: "once", timezone: "UTC", localStartTime: "10:00", durationMinutes: 60, startsOn: "2027-01-01" };
  it.each([
    [{ title: "a".repeat(201) }, "Title must be at most 200 characters"],
    [{ title: "t", description: "a".repeat(2001) }, "Description must be at most 2000 characters"],
  ])("names the field that is too long", (fields, message) => {
    expect(windowInputSchema.safeParse({ ...base, ...fields }).error?.issues[0].message).toBe(message);
    expect(windowUpdateSchema.safeParse(fields).error?.issues[0].message).toBe(message);
  });
  it("names an empty title on an update", () => {
    expect(windowUpdateSchema.safeParse({ title: " " }).error?.issues[0].message).toBe("Title is required");
  });
});
