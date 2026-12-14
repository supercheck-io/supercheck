import { formatMaintenanceWindow as formatWindow, pageDayKey, statusPageTimeZone } from "./incident-schedule";

// ICU puts thin and narrow no-break spaces in ranges; compare with plain spaces.
const formatMaintenanceWindow = (...args: Parameters<typeof formatWindow>) => formatWindow(...args).replace(/\s/g, " ");

const start = "2030-01-05T02:00:00Z";
const end = "2030-01-05T04:00:00Z";

it("formats a maintenance window in the status page's time zone and names the zone", () => {
  expect(formatMaintenanceWindow("en-US", start, end, "Asia/Kolkata")).toBe("Jan 5, 2030, 7:30 – 9:30 AM GMT+5:30");
  expect(formatMaintenanceWindow("en-US", start, end)).toBe("Jan 5, 2030, 2:00 – 4:00 AM UTC");
});

it("names both days when a maintenance window crosses midnight", () => {
  expect(formatMaintenanceWindow("en-US", "2030-01-05T23:00:00Z", "2030-01-06T01:00:00Z")).toBe(
    "Jan 5, 2030, 11:00 PM UTC – Jan 6, 2030, 1:00 AM UTC",
  );
});

it("falls back to UTC for an unset or unknown time zone", () => {
  expect(statusPageTimeZone(null)).toBe("UTC");
  expect(statusPageTimeZone("Not/AZone")).toBe("UTC");
  expect(statusPageTimeZone("Europe/Berlin")).toBe("Europe/Berlin");
});

it("names the page's calendar day for an instant, not the UTC day", () => {
  const late = new Date("2026-11-05T21:16:00Z");
  expect(pageDayKey(late, "Asia/Tokyo")).toBe("2026-11-06");
  expect(pageDayKey(late, "America/Los_Angeles")).toBe("2026-11-05");
  expect(pageDayKey(late)).toBe("2026-11-05");
  expect(pageDayKey(late, "Not/AZone")).toBe("2026-11-05");
});

it("uses plain spaces only, so server and browser render the same text", () => {
  expect(formatWindow("en-US", new Date("2030-01-05T02:00:00Z"), new Date("2030-01-05T04:00:00Z"))).not.toMatch(/[\u2009\u202f\u00a0]/);
});
