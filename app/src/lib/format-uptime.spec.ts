import { formatUptime } from "./format-uptime";

describe("formatUptime", () => {
  it.each([
    [99.996, "99.99%"], // never rounds up to a false 100%
    [100, "100.00%"],
    [99.999999, "99.99%"],
    [0, "0.00%"],
  ])("formats %s as %s", (value, expected) => {
    expect(formatUptime(value)).toBe(expected);
  });
});
