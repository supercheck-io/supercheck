/** @jest-environment node */
const created = new Date("2030-01-01T10:00:00Z");
jest.mock("@/utils/db", () => ({
  db: {
    query: {
      statusPages: { findFirst: jest.fn(async () => ({ id: "p", name: "n", subdomain: "s", customDomain: null, customDomainVerified: false, status: "published", allowRssFeed: true, pageDescription: null })) },
      incidents: { findMany: jest.fn(async () => [{ id: "i", name: "Outage", impact: "major", status: "investigating", body: null, createdAt: created, resolvedAt: null, scheduledFor: null, scheduledUntil: null, affectedComponents: [] }]) },
    },
  },
}));
import { GET } from "./route";

const call = async () => {
  const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
  expect(res.status).toBe(200);
  return (await res.text()).match(/DTEND:(\S+)/)?.[1];
};

it("keeps DTEND stable for an open incident", async () => {
  jest.useFakeTimers().setSystemTime(new Date("2030-01-01T11:00:00Z"));
  const first = await call();
  expect(first).toBe("20300101T110000Z");
  jest.setSystemTime(new Date("2030-01-01T12:30:00Z"));
  expect(await call()).toBe(first);
  jest.useRealTimers();
});

it("escapes bare carriage returns so incident text cannot start a new iCal line", async () => {
  const { db } = jest.requireMock("@/utils/db");
  db.query.incidents.findMany.mockResolvedValueOnce([{ id: "i", name: "x\rEND:VEVENT\rBEGIN:VEVENT", impact: "major", status: "investigating", body: "a\r\nb", createdAt: created, resolvedAt: null, scheduledFor: null, scheduledUntil: null, affectedComponents: [] }]);
  const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
  const text = await res.text();
  expect(text.split("\r\n").some((line) => line.includes("\r"))).toBe(false);
  expect(text).toContain("x\\nEND:VEVENT\\nBEGIN:VEVENT");
});

it("drops control characters, such as terminal colours in a pasted log line", async () => {
  const { db } = jest.requireMock("@/utils/db");
  db.query.incidents.findMany.mockResolvedValueOnce([{ id: "i", name: "\u001b[31mERROR\u001b[0m", impact: "major", status: "investigating", body: "a\u0007b", createdAt: created, resolvedAt: null, scheduledFor: null, scheduledUntil: null, affectedComponents: [] }]);
  const text = await (await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) })).text();
  expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  expect(text).toContain("[31mERROR[0m");
});

describe("maintenance resolved before its planned end", () => {
  const event = async (resolvedAt: Date) => {
    const { db } = jest.requireMock("@/utils/db");
    db.query.incidents.findMany.mockResolvedValueOnce([{ id: "m", name: "Upgrade", impact: "none", status: "resolved", body: null, createdAt: created, resolvedAt, scheduledFor: new Date("2030-01-02T02:00:00Z"), scheduledUntil: new Date("2030-01-02T04:00:00Z"), affectedComponents: [] }]);
    const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
    const text = await res.text();
    return { end: text.match(/DTEND:(\S+)/)?.[1], status: text.match(/STATUS:(\S+)/)?.[1] };
  };

  it("ends at the resolution when it finished early", async () => {
    expect(await event(new Date("2030-01-02T03:00:00Z"))).toEqual({ end: "20300102T030000Z", status: "CONFIRMED" });
  });

  it("is cancelled, with a valid end, when resolved before it began", async () => {
    expect(await event(new Date("2030-01-01T12:00:00Z"))).toEqual({ end: "20300102T040000Z", status: "CANCELLED" });
  });
});

it("gives an update posted already resolved a positive duration", async () => {
  const { db } = jest.requireMock("@/utils/db");
  db.query.incidents.findMany.mockResolvedValueOnce([{ id: "r", name: "Retro", impact: "major", status: "resolved", body: null, createdAt: created, resolvedAt: new Date(created.getTime() - 5), scheduledFor: null, scheduledUntil: null, affectedComponents: [] }]);
  const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
  expect((await res.text()).match(/DTEND:(\S+)/)?.[1]).toBe("20300101T110000Z");
});

it("titles maintenance without an impact tag and files it as maintenance", async () => {
  const { db } = jest.requireMock("@/utils/db");
  db.query.incidents.findMany.mockResolvedValueOnce([{ id: "m", name: "Upgrade", impact: "minor", status: "scheduled", body: null, createdAt: created, resolvedAt: null, scheduledFor: new Date("2030-01-02T02:00:00Z"), scheduledUntil: new Date("2030-01-02T04:00:00Z"), affectedComponents: [] }]);
  const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
  const text = await res.text();
  expect(text).toContain("SUMMARY:Upgrade\r\n");
  expect(text).toContain("CATEGORIES:maintenance");
});

it("folds a long title without splitting an emoji", async () => {
  const { db } = jest.requireMock("@/utils/db");
  const name = "a".repeat(64) + "😀" + "b".repeat(80);
  db.query.incidents.findMany.mockResolvedValueOnce([{ id: "e", name, impact: "none", status: "investigating", body: null, createdAt: created, resolvedAt: null, scheduledFor: null, scheduledUntil: null, affectedComponents: [] }]);
  const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
  const text = await res.text();
  expect(text).not.toContain("�");
  expect(text.replace(/\r\n /g, "")).toContain(`SUMMARY:${name}`);
});

it("writes the event labels in the page language", async () => {
  const { db } = jest.requireMock("@/utils/db");
  db.query.statusPages.findFirst.mockResolvedValueOnce({ id: "p", name: "n", subdomain: "s", customDomain: null, customDomainVerified: false, status: "published", allowRssFeed: true, pageDescription: null, language: "de" });
  const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
  const text = (await res.text()).replace(/\r\n /g, "");
  expect(text).toContain("Auswirkung: Schwer\\nStatus: Wird untersucht");
  expect(text).toContain("SUMMARY:[SCHWER] Outage");
});

it("names the calendar by the public headline, never the internal title", async () => {
  const { db } = jest.requireMock("@/utils/db");
  db.query.statusPages.findFirst.mockResolvedValueOnce({ id: "p", name: "Acme internal", headline: "Acme Status", subdomain: "s", customDomain: null, customDomainVerified: false, status: "published", allowRssFeed: true, pageDescription: null });
  const res = await GET({} as never, { params: Promise.resolve({ id: "00000000-0000-4000-8000-000000000001" }) });
  const text = (await res.text()).replace(/\r\n /g, "");
  expect(db.query.statusPages.findFirst.mock.calls.at(-1)[0].columns.headline).toBe(true);
  expect(text).toContain("X-WR-CALNAME:Acme Status - Status Updates");
  expect(text).toContain("X-WR-CALDESC:Incidents and maintenance for Acme Status");
  expect(text).not.toContain("Acme internal");
});
