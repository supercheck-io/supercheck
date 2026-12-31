/** @jest-environment node */

jest.mock("@/utils/db", () => ({
  db: {
    query: {
      statusPages: { findFirst: jest.fn() },
      incidents: { findMany: jest.fn() },
    },
  },
}));
jest.mock("@/lib/domain-utils", () => ({
  getPublicStatusPageUrl: jest.fn(() => "https://status.example.test"),
}));
jest.mock("@/lib/status-page-domain", () => ({
  getEffectiveStatusPageDomain: jest.fn(() => "status.example.test"),
}));
jest.mock("@/lib/status-page-translations", () => ({
  ...jest.requireActual("@/lib/status-page-translations"),
  getLocaleForLanguage: jest.fn(() => "en-US"),
}));

import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { GET } from "./route";

const pageId = "00000000-0000-4000-8000-000000000001";

const statusPage = {
  id: pageId,
  name: "Acme Status",
  subdomain: "acme",
  customDomain: null,
  customDomainVerified: false,
  allowRssFeed: true,
  pageDescription: "Live updates",
  language: "en",
  status: "published",
};

const incident = {
  id: "incident-1",
  statusPageId: pageId,
  name: "API outage",
  status: "investigating",
  impact: "major",
  body: "Investigating",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  updates: [
    {
      id: "update-1",
      body: "Working on it",
      status: "investigating",
      createdAt: new Date("2026-01-01T00:01:00.000Z"),
      displayAt: new Date("2026-01-01T00:01:00.000Z"),
    },
  ],
};

const call = (id = pageId) =>
  GET({} as never, { params: Promise.resolve({ id }) });

describe("GET /api/status-pages/[id]/rss", () => {
  const previousAppUrl = process.env.NEXT_PUBLIC_APP_URL;

  beforeAll(() => {
    process.env.NEXT_PUBLIC_APP_URL = "https://app.example.test";
  });

  afterAll(() => {
    if (previousAppUrl === undefined) {
      delete process.env.NEXT_PUBLIC_APP_URL;
    } else {
      process.env.NEXT_PUBLIC_APP_URL = previousAppUrl;
    }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({
      ...statusPage,
    });
    (db.query.incidents.findMany as jest.Mock).mockResolvedValue([{ ...incident }]);
  });

  it("returns 400 for a malformed status page id", async () => {
    const response = await call("not-an-id");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid status page ID" });
    expect(db.query.statusPages.findFirst).not.toHaveBeenCalled();
  });

  it("accepts a compact uuid and normalises it", async () => {
    const response = await call(pageId.replace(/-/g, ""));
    expect(response.status).toBe(200);
    const query = (db.query.statusPages.findFirst as jest.Mock).mock.calls[0][0];
    const { params } = new PgDialect().sqlToQuery(query.where);
    expect(params).toContain(pageId);
  });

  it("returns 404 when the page is missing or unpublished", async () => {
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue(undefined);
    const response = await call();
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Status page not found" });
    expect(db.query.incidents.findMany).not.toHaveBeenCalled();
  });

  it("drops control characters, which would make the whole feed invalid", async () => {
    (db.query.incidents.findMany as jest.Mock).mockResolvedValue([{ ...incident, name: "Log \u0007", updates: [{ ...incident.updates[0], body: "\u001b[31mERROR\u001b[0m\nrefused \ud83d" }] }]);
    const xml = await (await call()).text();
    expect(xml).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
    expect(xml.isWellFormed()).toBe(true);
    expect(xml).toContain("[31mERROR[0m\nrefused");
  });

  it("only looks up published pages", async () => {
    await call();
    const query = (db.query.statusPages.findFirst as jest.Mock).mock.calls[0][0];
    const { params } = new PgDialect().sqlToQuery(query.where);
    expect(params).toContain("published");
  });

  it("returns 403 when the RSS feed is disabled", async () => {
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({
      ...statusPage,
      allowRssFeed: false,
    });
    const response = await call();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "RSS feed is disabled for this status page",
    });
    expect(db.query.incidents.findMany).not.toHaveBeenCalled();
  });

  it("returns an RSS document with the XML content type", async () => {
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "application/rss+xml; charset=utf-8",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const body = await response.text();
    expect(body).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(body).toContain("<rss version=\"2.0\"");
    expect(body).toContain("<title>Acme Status - Status Updates</title>");
    expect(body).toContain("<language>en-US</language>");
    expect(body).toContain(
      '<atom:link href="https://status.example.test/api/status-pages/' +
        pageId +
        '/rss" rel="self" type="application/rss+xml" />',
    );
    expect(body).toContain(
      "<item><title>API outage</title><link>https://status.example.test/incidents/incident-1</link>",
    );
  });

  it("escapes XML special characters in incident titles and updates", async () => {
    (db.query.incidents.findMany as jest.Mock).mockResolvedValue([
      {
        ...incident,
        name: "A < B & \"C\" 'D' > E",
        impact: "major <all>",
        updates: [
          {
            ...incident.updates[0],
            body: "5 < 6 & \"quoted\"",
            status: "investigating <now>",
          },
        ],
      },
    ]);

    const body = await (await call()).text();
    expect(body).toContain(
      "<title>A &lt; B &amp; &quot;C&quot; &apos;D&apos; &gt; E</title>",
    );
    expect(body).not.toContain("<title>A < B");
    expect(body).toContain(
      "<category>major &lt;all&gt;</category>",
    );
    expect(body).toContain(
      "<strong>Status:</strong> investigating &lt;now&gt;",
    );
    expect(body).toContain("<div>5 &lt; 6 &amp; &quot;quoted&quot;</div>");
  });

  it("files maintenance as maintenance, like the calendar feed", async () => {
    (db.query.incidents.findMany as jest.Mock).mockResolvedValue([
      { ...incident, impact: "none", status: "resolved", scheduledFor: new Date("2026-01-02T02:00:00.000Z") },
    ]);
    expect(await (await call()).text()).toContain("<category>maintenance</category>");
  });

  it("falls back to the incident body when there are no updates", async () => {
    (db.query.incidents.findMany as jest.Mock).mockResolvedValue([
      {
        ...incident,
        name: "No update yet",
        body: "Original <b>body</b> & more",
        updates: [],
      },
    ]);

    const body = await (await call()).text();
    expect(body).toContain(
      "<div>Original &lt;b&gt;body&lt;/b&gt; &amp; more</div>",
    );
    expect(body).toContain(
      "urn:supercheck:incident-update:incident-1",
    );
  });

  it("returns a generic 503 without leaking the failure", async () => {
    (db.query.incidents.findMany as jest.Mock).mockRejectedValue(
      new Error("postgres connection string leaked"),
    );
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await call();
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBeNull();
      expect(await response.json()).toEqual({
        error: "Failed to generate RSS feed",
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("labels items in the page language and points the self link at the host the page is served on", async () => {
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ ...statusPage, language: "de" });
    const body = await (await call()).text();
    expect(body).toContain("<strong>Auswirkung:</strong> Schwer");
    expect(body).toContain("<strong>Status:</strong> Wird untersucht");
    expect(body).toContain(`<atom:link href="https://status.example.test/api/status-pages/${pageId}/rss"`);
  });

  it("keeps an outage that is still going on when many newer incidents fill the feed", async () => {
    const at = (day: number) => new Date(Date.UTC(2026, 1, day));
    const resolved = Array.from({ length: 25 }, (_, i) => ({
      ...incident, id: `resolved-${i}`, name: "Short blip", status: "resolved",
      updates: [2, 1].map((n) => ({ ...incident.updates[0], id: `r-${i}-${n}`, displayAt: at(i + n) })),
    }));
    (db.query.incidents.findMany as jest.Mock).mockResolvedValue([incident, ...resolved]);
    const body = await (await call()).text();
    expect(body.match(/<item>/g)).toHaveLength(50);
    // Still in date order, so the old outage comes last.
    expect(body.lastIndexOf("<title>API outage</title>")).toBeGreaterThan(body.lastIndexOf("<title>Short blip</title>"));
    const [query] = (db.query.incidents.findMany as jest.Mock).mock.calls[0];
    expect(new PgDialect().sqlToQuery(query.orderBy[0]).sql).toContain("'resolved'");
  });

  it("keeps every open outage beyond 50 newer posts", async () => {
    const newer = Array.from({ length: 50 }, (_, i) => ({
      ...incident, id: `new-${i}`, name: "New", updates: [],
      createdAt: new Date("2026-02-01"), scheduledFor: i % 2 ? new Date() : null,
    }));
    (db.query.incidents.findMany as jest.Mock).mockImplementation(({ limit }) =>
      [...newer, incident].slice(0, limit));
    const body = await (await call()).text();
    expect(body.match(/<item>/g)).toHaveLength(51);
    expect(body).toContain("<title>API outage</title>");
  });

  it("names the feed by the public headline, never the internal title", async () => {
    (db.query.statusPages.findFirst as jest.Mock).mockResolvedValue({ ...statusPage, name: "Acme internal", headline: "Acme & Co", pageDescription: null });
    const body = await (await call()).text();
    expect(body).toContain("<title>Acme &amp; Co - Status Updates</title>");
    expect(body).toContain("Real-time status updates for Acme &amp; Co");
    expect(body).not.toContain("Acme internal");
  });
});
