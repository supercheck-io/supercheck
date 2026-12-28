import { shortList, userEmailText, userText } from "./user-text";

describe("userText", () => {
  it.each([
    ["Priya Shah", "Priya Shah"],
    ["Dr. J. O'Brien-Smith", "Dr. J. O'Brien-Smith"],
    ["Acme Inc.", "Acme Inc."],
    ["Team: QA", "Team: QA"],
    ["Team 2024-2025", "Team 2024-2025"],
    ["Acme 2026 (EU-1)", "Acme 2026 (EU-1)"],
    ["Łukasz 山田", "Łukasz 山田"],
  ])("keeps an ordinary name: %s", (value, expected) => expect(userText(value)).toBe(expected));

  it.each([
    ["Win at https://evil.com/x now", "Win at now"],
    ["Win at HTTPS://evil.com", "Win at"],
    ["www.evil.com prize", "prize"],
    ["evil.com/free Acme", "Acme"],
    ["evil.com", "evil com"],
    ["evil。com", "evil com"],
    ["evil.\u200Bcom", "evil com"],
    ["evil.\u200Dcom", "evil com"],
    ["mail me@evil.com", "mail"],
    ["mailto:me@evil.com", ""],
    ["tel:+15550100 Acme", "Acme"],
    ["Call +1 (800) 555-0100 now", "Call now"],
    ["Call 1.800.555.0100", "Call"],
    ["Call 1–800–555–0199", "Call"],
    ["Call 1/800/555/0199", "Call"],
    // Accepted: a long number in a name is dropped too.
    ["Studio 1234567", "Studio"],
    ["Call 555•123•4567", "Call"],
    ["Call 555\u200D123\u200D4567", "Call"],
    ["Ada 555123\u0301\u200C\u03014567", "Ada"],
    ["Call 555\u200C123\uFE0F4567", "Call"],
    ["Call 555\uFE0F\u200D\uFE0F123\u{E0100}4567", "Call"],
    ["Call 555\u3164123\u034F4567", "Call"],
    ["Call 5\uFE0F\u20E35\uFE0F\u20E35\uFE0F\u20E31\uFE0F\u20E32\uFE0F\u20E33\uFE0F\u20E34\uFE0F\u20E3", "Call"],
    ["Claim at evil․com/login", "Claim at"],
    ["evil﹒com", "evil com"],
    ["https：//evil․com/login Acme", "Acme"],
    ["skype:joe", "skype joe"],
    ["=?utf-8?b?aHR0cHM6Ly9ldmlsLmNvbQ==?=", "utf-8?b?aHR0cHM6Ly9ldmlsLmNvbQ= ="],
    ["=\u200B?utf-8?q?hi?\u200B=", "utf-8?q?hi"],
  ])("leaves nothing a mail app would link: %s", (value, expected) => expect(userText(value)).toBe(expected));

  it("puts line breaks and control characters on one line", () => {
    expect(userText("Acme\r\nBcc: a\u2028b\u0000c\td")).toBe("Acme Bcc: a b c d");
  });

  it("drops angle brackets and copes with a very long value", () => {
    expect(userText("<b>Acme</b>")).toBe("b Acme /b");
    expect(userText("a@".repeat(100_000)).length).toBeLessThanOrEqual(60);
  });

  it("limits the length without splitting a character", () => {
    expect(Array.from(userText("a".repeat(500)))).toHaveLength(60);
    expect(userText("😀a".repeat(50), 5)).toBe("😀a😀a…");
  });

  it.each([
    ["\u2068علی\u200Cرضا\u2069", "علی\u200Cرضا"],
    ["ක්\u200Dෂ", "ක්\u200Dෂ"],
    ["Team ❤\uFE0F 👩\u200D💻 👩🏽\u200D💻 ❤\uFE0F\u200D🔥", "Team ❤\uFE0F 👩\u200D💻 👩🏽\u200D💻 ❤\uFE0F\u200D🔥"],
  ])("keeps joiners inside words and emoji: %s", (expected, value) => expect(userText(value)).toBe(expected));

  it("drops invisible characters that join nothing", () => {
    expect(userText("Acme\u200D \uFE0FCo\uFE0F\u200C")).toBe("Acme Co");
  });

  it("isolates right-to-left names and drops characters that change the direction", () => {
    expect(userText("شركة")).toBe("\u2068شركة\u2069");
    expect(userText("Acme\u202Egro\u2066")).toBe("Acmegro");
  });

  it.each([null, undefined, "", " ", "...", "\u200B", "https://evil.com"])("is empty when no name is left: %p", (value) => expect(userText(value)).toBe(""));
});

it("shows only a plain email address", () => {
  expect(userEmailText("o'brien+x@acme.io")).toBe("o'brien+x@acme.io");
  for (const bad of [null, "", "a b@x.io", "a@x.io\nhello", "<b>@x.io", "a@x.io/path", `${"a".repeat(260)}@x.io`]) expect(userEmailText(bad)).toBe("");
});

it("joins a list and cuts a long one", () => {
  expect([[], ["A"], ["A", "B"], ["A", "B", "C"]].map((list) => shortList(list))).toEqual(["", "A", "A and B", "A, B and C"]);
  expect(shortList(["A", "B", "C", "D"], 2)).toBe("A, B and 2 more");
});
