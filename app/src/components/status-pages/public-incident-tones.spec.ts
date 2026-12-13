import { formatIncidentDuration, INCIDENT_EDGE, incidentSeverityKey, incidentStatusDot, textDirection } from "./public-incident-tones";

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

it("gives an unknown impact or status the neutral fallback, including names inherited from Object", () => {
  // "constructor" and "toString" are truthy on the prototype chain, so a lookup that does not check own keys
  // returns a function and the card renders its source in the class list instead of the grey fallback.
  for (const impact of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    expect(incidentSeverityKey({ impact })).toBe("none");
    expect(INCIDENT_EDGE[incidentSeverityKey({ impact })]).toBe(INCIDENT_EDGE.none);
  }
  for (const status of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    expect(incidentStatusDot(status)).toBe("bg-gray-400");
  }
});

describe("textDirection", () => {
  it("isolates digits-only ranges as LTR and Arabic text as RTL", () => {
    expect(textDirection("6:10 – 8:10")).toBe("ltr");
    expect(textDirection("١٢ ديسمبر")).toBe("rtl");
  });

  it("treats Arabic-Indic digits as digits, not as right-to-left letters", () => {
    // Bidi reverses a digits-only range in an RTL paragraph whether the digits are Latin or Arabic-Indic.
    expect(textDirection("٦:١٠ – ٨:١٠")).toBe("ltr");
    expect(textDirection("١٢:٣٠ – ١٣:٤٥")).toBe("ltr");
  });
});
