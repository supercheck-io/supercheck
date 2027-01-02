/** @jest-environment node */
import fc from "fast-check";

import { anchorFor, calendarShifts, onCallAt, pagingOrder, shiftsBetween, type Rotation } from "./rotation";

const weekly: Rotation = {
  timezone: "Europe/Berlin", rotation: "weekly", handoffTime: "09:00", anchorDate: "2026-12-21", memberIds: ["you", "sam", "priya"], overrides: [],
};
const at = (iso: string) => new Date(iso);

describe("onCallAt", () => {
  it("hands over at the local time and names the end of the shift", () => {
    // 09:00 in Berlin is 08:00 UTC in winter.
    expect(onCallAt(weekly, at("2026-12-25T12:00:00Z"))).toEqual({ userId: "you", startsAt: at("2026-12-21T08:00:00Z"), endsAt: at("2026-12-28T08:00:00Z"), override: false });
    expect(onCallAt(weekly, at("2026-12-28T07:59:59Z"))?.userId).toBe("you");
    expect(onCallAt(weekly, at("2026-12-28T08:00:00Z"))?.userId).toBe("sam");
    expect(onCallAt(weekly, at("2027-01-11T08:00:00Z"))?.userId).toBe("you");
  });

  it("also answers for a time before the anchor", () => {
    expect(onCallAt(weekly, at("2026-12-20T12:00:00Z"))?.userId).toBe("priya");
  });

  it("keeps the local handover time when the clock changes", () => {
    const daily = { ...weekly, rotation: "daily" as const, anchorDate: "2027-03-27", memberIds: ["a", "b"] };
    // Berlin moves to summer time on 28 March 2027: 09:00 becomes 07:00 UTC, so that shift is 23 hours long.
    expect(onCallAt(daily, at("2027-03-27T12:00:00Z"))).toMatchObject({ userId: "a", startsAt: at("2027-03-27T08:00:00Z"), endsAt: at("2027-03-28T07:00:00Z") });
  });

  it("puts cover on call instead of the rotation, and gives the shift back afterwards", () => {
    const covered = { ...weekly, overrides: [{ userId: "priya", startsAt: at("2026-12-26T00:00:00Z"), endsAt: at("2026-12-27T00:00:00Z") }] };
    expect(onCallAt(covered, at("2026-12-25T23:59:00Z"))).toMatchObject({ userId: "you", endsAt: at("2026-12-26T00:00:00Z") });
    expect(onCallAt(covered, at("2026-12-26T00:00:00Z"))).toMatchObject({ userId: "priya", override: true, endsAt: at("2026-12-27T00:00:00Z") });
    expect(onCallAt(covered, at("2026-12-27T00:00:00Z"))).toMatchObject({ userId: "you", override: false, startsAt: at("2026-12-27T00:00:00Z"), endsAt: at("2026-12-28T08:00:00Z") });
  });

  it.each([
    // The night without 02:30, which becomes 03:30, and the one with two of them, where the first counts.
    ["spring", "2027-03-27T20:00:00Z", "2027-03-28T10:00:00Z", "2027-03-28T01:30:00Z"],
    ["autumn", "2026-10-24T20:00:00Z", "2026-10-25T10:00:00Z", "2026-10-25T00:30:00Z"],
  ])("keeps the exact times of cover that runs over a clock change and a handover in %s", (_name, from, to, handover) => {
    const nightly: Rotation = { ...weekly, rotation: "daily", handoffTime: "02:30", memberIds: ["you", "sam"] };
    const covered = { ...nightly, overrides: [{ userId: "priya", startsAt: at(from), endsAt: at(to) }] };
    const [before, after] = [-1, 0].map((ms) => onCallAt(nightly, new Date(at(handover).getTime() + ms))!.userId);
    expect(before).not.toBe(after);
    const day = 86_400_000;
    const shifts = shiftsBetween(covered, new Date(at(from).getTime() - 3_600_000), new Date(at(to).getTime() + 3_600_000));
    expect(shifts.map(({ userId }) => userId)).toEqual([before, "priya", after]);
    expect([shifts[0]!.endsAt, shifts[1]!.startsAt, shifts[1]!.endsAt, shifts[2]!.startsAt]).toEqual([at(from), at(from), at(to), at(to)]);
    // The turn after it hands over at 02:30 on the wall again.
    expect(onCallAt(covered, new Date(at(to).getTime() + day))!.startsAt.toLocaleTimeString("en-GB", { timeZone: "Europe/Berlin" })).toBe("02:30:00");
  });

  it("lets the newest cover win where two overlap", () => {
    const both = { ...weekly, overrides: [
      { userId: "sam", startsAt: at("2026-12-25T00:00:00Z"), endsAt: at("2026-12-27T00:00:00Z") },
      { userId: "priya", startsAt: at("2026-12-26T00:00:00Z"), endsAt: at("2026-12-26T12:00:00Z") },
    ] };
    expect(onCallAt(both, at("2026-12-26T06:00:00Z"))?.userId).toBe("priya");
    expect(onCallAt(both, at("2026-12-26T12:00:00Z"))?.userId).toBe("sam");
  });

  it("has nobody without members, except for cover", () => {
    const empty = { ...weekly, memberIds: [] };
    expect(onCallAt(empty, at("2026-12-25T12:00:00Z"))).toBeNull();
    expect(onCallAt({ ...empty, overrides: [{ userId: "sam", startsAt: at("2026-12-25T00:00:00Z"), endsAt: at("2026-12-26T00:00:00Z") }] }, at("2026-12-25T12:00:00Z"))?.userId).toBe("sam");
  });
});

describe("calendarShifts", () => {
  const cover = (userId: string, from: string, to: string) => ({ id: `c-${userId}`, userId, startsAt: at(from), endsAt: at(to) });
  const seen = (r: Rotation, from: string, to: string) => calendarShifts(r, at(from), at(to)).map((s) => [s.userId, s.startsAt.toISOString().slice(0, 13), s.endsAt.toISOString().slice(0, 13), s.coverId, s.coveringFor.join()]);

  it("names whose turns a cover takes, over a handover too, and never the person themselves", () => {
    const r = { ...weekly, overrides: [cover("priya", "2026-12-27T08:00:00Z", "2026-12-29T08:00:00Z"), cover("sam", "2026-12-30T08:00:00Z", "2026-12-31T08:00:00Z")] };
    expect(seen(r, "2026-12-26T00:00:00Z", "2027-01-01T00:00:00Z")).toEqual([
      ["you", "2026-12-21T08", "2026-12-27T08", null, ""], ["priya", "2026-12-27T08", "2026-12-29T08", "c-priya", "you,sam"],
      ["sam", "2026-12-29T08", "2026-12-30T08", null, ""], ["sam", "2026-12-30T08", "2026-12-31T08", "c-sam", ""], ["sam", "2026-12-31T08", "2027-01-04T08", null, ""],
    ]);
  });

  it("fills the time around cover with nobody when the rotation is empty", () => {
    const r = { ...weekly, memberIds: [], overrides: [cover("sam", "2026-12-26T00:00:00Z", "2026-12-27T00:00:00Z")] };
    expect(seen(r, "2026-12-25T00:00:00Z", "2026-12-28T00:00:00Z")).toEqual([
      [null, "2026-12-25T00", "2026-12-26T00", null, ""], ["sam", "2026-12-26T00", "2026-12-27T00", "c-sam", ""], [null, "2026-12-27T00", "2026-12-28T00", null, ""],
    ]);
  });
});

describe("shiftsBetween", () => {
  it("lists the shifts in order with cover cut in", () => {
    const covered = { ...weekly, overrides: [{ userId: "sam", startsAt: at("2027-01-06T08:00:00Z"), endsAt: at("2027-01-07T08:00:00Z") }] };
    expect(shiftsBetween(covered, at("2026-12-25T00:00:00Z"), at("2027-01-12T00:00:00Z")).map((s) => [s.userId, s.startsAt.toISOString().slice(0, 10), s.override])).toEqual([
      ["you", "2026-12-21", false], ["sam", "2026-12-28", false], ["priya", "2027-01-04", false], ["sam", "2027-01-06", true], ["priya", "2027-01-07", false], ["you", "2027-01-11", false],
    ]);
  });
});

describe("anchorFor", () => {
  const now = at("2026-12-25T12:00:00Z");
  const edit = { timezone: "Europe/Berlin", rotation: "weekly" as const, handoffTime: "09:00", handoffWeekday: 1 };

  it("puts the first person on call now in a new schedule", () => {
    const anchorDate = anchorFor({ ...edit, memberIds: ["sam", "you"] }, null, now);
    expect(anchorDate).toBe("2026-12-21");
    expect(onCallAt({ ...weekly, anchorDate, memberIds: ["sam", "you"] }, now)?.userId).toBe("sam");
  });

  it("keeps the person who is on call now when the order changes", () => {
    const memberIds = ["priya", "sam", "you", "ana"];
    const anchorDate = anchorFor({ ...edit, memberIds }, weekly, now);
    expect(onCallAt({ ...weekly, anchorDate, memberIds }, now)?.userId).toBe("you");
  });

  it("moves on to the next person who stays when the current one is taken out", () => {
    const memberIds = ["priya", "sam"];
    const anchorDate = anchorFor({ ...edit, memberIds }, weekly, now);
    expect(onCallAt({ ...weekly, anchorDate, memberIds }, now)?.userId).toBe("sam");
  });
});

// Zones with a half-hour offset, a 30-minute clock change and clock changes in the other half of the year.
const zones = ["UTC", "Europe/Berlin", "America/New_York", "Asia/Kolkata", "Australia/Lord_Howe", "Pacific/Auckland", "Pacific/Kiritimati", "America/St_Johns"];
const HOUR = 3_600_000;
const START = Date.UTC(2026, 0, 1);
const instant = fc.integer({ min: 0, max: 2 * 365 * 24 * 60 }).map((minutes) => new Date(START + minutes * 60_000));
const members = fc.uniqueArray(fc.constantFrom("a", "b", "c", "d", "e"), { minLength: 1, maxLength: 5 });
const plan = fc.record({
  timezone: fc.constantFrom(...zones),
  rotation: fc.constantFrom("daily" as const, "weekly" as const),
  handoffTime: fc.record({ h: fc.integer({ min: 0, max: 23 }), m: fc.constantFrom(0, 15, 30, 45) }).map(({ h, m }) => `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`),
  handoffWeekday: fc.integer({ min: 0, max: 6 }),
  memberIds: members,
});
const overrides = fc.array(
  fc.record({ userId: fc.constantFrom("x", "y"), startsAt: instant, hours: fc.integer({ min: 1, max: 200 }) }).map(({ userId, startsAt, hours }) => ({ userId, startsAt, endsAt: new Date(startsAt.getTime() + hours * HOUR) })),
  { maxLength: 6 },
);

describe("for any schedule", () => {
  it("always has exactly one person on call, and the shift contains the time asked for", () => {
    fc.assert(fc.property(plan, overrides, instant, (p, covers, when) => {
      const rotation: Rotation = { ...p, anchorDate: anchorFor(p, null, at("2026-06-15T00:00:00Z")), overrides: covers };
      const shift = onCallAt(rotation, when)!;
      expect(shift.startsAt.getTime()).toBeLessThanOrEqual(when.getTime());
      expect(shift.endsAt.getTime()).toBeGreaterThan(when.getTime());
      // The same person for the whole shift.
      expect(onCallAt(rotation, new Date(shift.endsAt.getTime() - 1))?.userId).toBe(shift.userId);
      expect(onCallAt(rotation, shift.startsAt)?.userId).toBe(shift.userId);
    }), { numRuns: 400 });
  });

  it("changes person when the clock on the wall there shows the handover time, in every zone and all year", () => {
    // Zones that change their clock at midnight, by two hours, or across the date line too.
    for (const timezone of [...zones, "America/Santiago", "Asia/Beirut", "Antarctica/Troll", "Pacific/Chatham", "Pacific/Pago_Pago", "Africa/Casablanca", "America/Havana"]) {
      const wall = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone, dateStyle: "short", timeStyle: "short" });
      const local = (at: number) => Date.parse(`${wall.format(at).replace(" ", "T")}Z`);
      const offset = (at: number) => local(at) - at;
      for (const handoffTime of ["00:00", "02:30", "23:45"]) {
        const [h, m] = handoffTime.split(":").map(Number);
        for (const [rotation, days] of [["daily", 1], ["weekly", 7]] as const) {
          const plan: Rotation = { timezone, rotation, handoffTime, anchorDate: "2026-01-05", memberIds: ["a", "b", "c"], overrides: [] };
          for (let at = START; at < START + 400 * 24 * HOUR; at += 53 * HOUR + 900_000) {
            // Around a clock change a time can come twice or not at all: covered above.
            if (offset(at - 4 * HOUR) !== offset(at + 4 * HOUR)) continue;
            const turn = Math.floor((local(at) - (h! * HOUR + m! * 60_000) - Date.UTC(2026, 0, 5)) / (days * 24 * HOUR));
            const expected = "abc"[((turn % 3) + 3) % 3];
            if (onCallAt(plan, new Date(at))!.userId !== expected) throw new Error(`${timezone} ${rotation} ${handoffTime} ${new Date(at).toISOString()}: expected ${expected}`);
          }
        }
      }
    }
  });

  it("leaves no gap or overlap between shifts", () => {
    fc.assert(fc.property(plan, overrides, instant, (p, covers, from) => {
      const rotation: Rotation = { ...p, anchorDate: anchorFor(p, null, at("2026-06-15T00:00:00Z")), overrides: covers };
      const shifts = shiftsBetween(rotation, from, new Date(from.getTime() + 30 * 24 * HOUR));
      shifts.slice(1).forEach((shift, i) => expect(shift.startsAt).toEqual(shifts[i]!.endsAt));
    }), { numRuns: 150 });
  });

  it("never changes who is on call right now when the schedule is edited, as long as that person stays", () => {
    fc.assert(fc.property(plan, plan, instant, (before, after, now) => {
      const old: Rotation = { ...before, anchorDate: anchorFor(before, null, now), overrides: [] };
      const current = onCallAt(old, now)!.userId;
      const edited: Rotation = { ...after, anchorDate: anchorFor(after, old, now), overrides: [] };
      const next = onCallAt(edited, now)!.userId;
      if ((after.memberIds as string[]).includes(current)) expect(next).toBe(current);
      else expect(after.memberIds).toContain(next);
    }), { numRuns: 400 });
  });
});

describe("people who can no longer be paged", () => {
  const without = (...ids: string[]) => ({ ...weekly, unavailable: new Set(ids) });
  const order = (r: Rotation) => shiftsBetween(r, at("2026-12-22T00:00:00Z"), at("2027-01-18T00:00:00Z")).map((s) => s.userId);

  it("gives their turn to the next person and moves nobody else's shift", () => {
    expect(order(weekly)).toEqual(["you", "sam", "priya", "you"]);
    expect(order(without("sam"))).toEqual(["you", "priya", "priya", "you"]);
    expect(order(without("priya"))).toEqual(["you", "sam", "you", "you"]);
  });

  it("gives cover by them to the person after the one they cover for, only while it lasts", () => {
    const cover = [{ userId: "priya", startsAt: at("2026-12-25T00:00:00Z"), endsAt: at("2026-12-27T00:00:00Z") }];
    const r = { ...without("priya"), overrides: cover };
    expect(onCallAt(r, at("2026-12-24T00:00:00Z"))).toMatchObject({ userId: "you", override: false, endsAt: cover[0]!.startsAt });
    expect(onCallAt(r, at("2026-12-26T00:00:00Z"))).toMatchObject({ userId: "sam", override: false, startsAt: cover[0]!.startsAt, endsAt: cover[0]!.endsAt });
    expect(onCallAt(r, at("2026-12-27T00:00:00Z"))).toMatchObject({ userId: "you", override: false, startsAt: cover[0]!.endsAt, endsAt: at("2026-12-28T08:00:00Z") });
    // Nobody else is left: better the person who is off than nobody.
    expect(onCallAt({ ...r, unavailable: new Set(["priya", "sam"]) }, at("2026-12-26T00:00:00Z"))).toMatchObject({ userId: "you" });
  });

  it("gives an unavailable cover's time to the next person with the shift edges at the cover's edges", () => {
    const cover = { userId: "priya", startsAt: at("2026-12-25T00:00:00Z"), endsAt: at("2026-12-27T00:00:00Z") };
    const r = { ...without("priya"), overrides: [cover] };
    expect(onCallAt(r, new Date(cover.startsAt.getTime() - 1))).toMatchObject({ userId: "you", override: false, startsAt: at("2026-12-21T08:00:00Z"), endsAt: cover.startsAt });
    expect(onCallAt(r, cover.startsAt)).toMatchObject({ userId: "sam", override: false, startsAt: cover.startsAt, endsAt: cover.endsAt });
    expect(onCallAt(r, new Date(cover.endsAt.getTime() - 1))).toMatchObject({ userId: "sam", override: false, startsAt: cover.startsAt, endsAt: cover.endsAt });
    expect(onCallAt(r, cover.endsAt)).toMatchObject({ userId: "you", override: false, startsAt: cover.endsAt, endsAt: at("2026-12-28T08:00:00Z") });
  });

  it("passes a lost cover to the next available person when the scheduled one is away too", () => {
    const overrides = [{ userId: "dan", startsAt: at("2026-12-25T00:00:00Z"), endsAt: at("2026-12-27T00:00:00Z") }];
    expect(onCallAt({ ...without("you", "dan"), overrides }, at("2026-12-26T00:00:00Z"))).toMatchObject({ userId: "sam" });
  });

  it("names nobody when everyone is gone", () => {
    const cover = [{ userId: "priya", startsAt: at("2026-12-25T00:00:00Z"), endsAt: at("2026-12-27T00:00:00Z") }];
    expect(onCallAt(without("you", "sam", "priya"), at("2026-12-26T00:00:00Z"))).toBeNull();
    expect(shiftsBetween({ ...without("you", "sam", "priya"), overrides: cover }, at("2026-12-22T00:00:00Z"), at("2027-01-19T00:00:00Z"))).toEqual([]);
  });

});

describe("pagingOrder", () => {
  const cover = (userId: string) => [{ userId, startsAt: at("2026-12-25T00:00:00Z"), endsAt: at("2026-12-26T00:00:00Z") }];
  const now = at("2026-12-25T12:00:00Z");

  it.each([["2026-12-21T12:00:00Z", ["you", "sam", "priya"]], ["2026-12-28T12:00:00Z", ["sam", "priya", "you"]], ["2027-01-04T12:00:00Z", ["priya", "you", "sam"]], ["2027-01-11T12:00:00Z", ["you", "sam", "priya"]]])("follows the turns in the week of %s", (when, order) => {
    expect(pagingOrder(weekly, at(when))).toEqual(order);
  });

  it("starts with the cover, never lists anyone twice, and keeps the covered person for last", () => {
    expect(pagingOrder({ ...weekly, overrides: cover("guest") }, now)).toEqual(["guest", "sam", "priya", "you"]);
    expect(pagingOrder({ ...weekly, overrides: cover("priya") }, now)).toEqual(["priya", "sam", "you"]);
    expect(pagingOrder({ ...weekly, memberIds: [], overrides: cover("guest") }, now)).toEqual(["guest"]);
  });

  it("leaves out people who cannot be paged", () => {
    expect(pagingOrder({ ...weekly, unavailable: new Set(["sam"]) }, now)).toEqual(["you", "priya"]);
    expect(pagingOrder({ ...weekly, unavailable: new Set(["you"]) }, now)).toEqual(["sam", "priya"]);
    expect(pagingOrder({ ...weekly, unavailable: new Set(weekly.memberIds) }, now)).toEqual([]);
  });
});
