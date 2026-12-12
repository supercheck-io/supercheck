import { formatIncidentDuration, incidentSeverityKey, textDirection } from "./public-incident-tones";

it("formats incident length compactly", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 0, 1) + min * 60000);
  expect(formatIncidentDuration("en-US", at(0), at(0))).toBe("1 min");
  expect(formatIncidentDuration("en-US", at(0), at(45))).toBe("45 min");
  expect(formatIncidentDuration("en-US", at(0), at(190))).toBe("3 hr 10 min");
  expect(formatIncidentDuration("en-US", at(0), at(120))).toBe("2 hr");
  expect(formatIncidentDuration("en-US", at(0), at(4 * 1440))).toBe("4 days");
  expect(formatIncidentDuration("en-US", at(0), at(49 * 60))).toBe("2 days 1 hr");
});

it("treats a scheduled window as maintenance and unknown impact as none", () => {
  expect(incidentSeverityKey({ impact: "major", scheduledFor: new Date(), scheduledUntil: new Date() })).toBe("maintenance");
  expect(incidentSeverityKey({ impact: "major" })).toBe("major");
  expect(incidentSeverityKey({ impact: "weird" })).toBe("none");
});

describe("textDirection", () => {
  it("isolates digits-only ranges as LTR and Arabic text as RTL", () => {
    expect(textDirection("6:10 – 8:10")).toBe("ltr");
    expect(textDirection("١٢ ديسمبر")).toBe("rtl");
  });
});
