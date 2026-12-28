/** @jest-environment node */
const mockSelect = jest.fn();
jest.mock("@/utils/db", () => ({ db: { select: (...args: unknown[]) => mockSelect(...args) } }));
const mockSession = jest.fn();
const mockRedirect = jest.fn((path: string) => { throw new Error(path); });
jest.mock("next/navigation", () => ({ redirect: (path: string) => mockRedirect(path) }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: () => mockSession() }));
jest.mock("@/lib/monitor-result-retention", () => ({ getRawResultRetention: jest.fn(async () => null) }));
jest.mock("@/lib/rbac/middleware", () => ({
  hasPermissionForUser: jest.fn(async () => true),
  requireAuth: jest.fn(async () => ({ userId: "user" })),
}));
jest.mock("@/components/monitors/monitor-detail-client", () => ({ MonitorDetailClient: () => null }));

import type { ReactElement, ReactNode } from "react";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { monitorResults } from "@/db/schema";
import { MonitorDetailClient, type MonitorWithResults } from "@/components/monitors/monitor-detail-client";
import MonitorPage from "./page";

const MONITOR = "66666666-6666-4666-8666-666666666666";
const monitor = {
  id: MONITOR, name: "API", target: "https://example.com", type: "http_request", enabled: true, frequencyMinutes: 5,
  status: "up", config: null, alertConfig: null, projectId: "project", organizationId: "org", projectName: "Project",
};
const result = (id: string, executionGroupId: string | null, location: string) => ({
  id, monitorId: MONITOR, checkedAt: new Date("2026-12-01T00:00:00Z"), status: "up", responseTimeMs: 100, details: null,
  isUp: true, isStatusChange: false, executionGroupId, testExecutionId: null, testReportS3Url: null, location,
});

/** The element the page renders for the client, wherever it sits in the layout. */
function findClient(node: ReactNode): ReactElement<{ monitor: MonitorWithResults }> | undefined {
  if (Array.isArray(node)) return node.map(findClient).find(Boolean);
  const element = node as ReactElement<{ children?: ReactNode }> | null;
  if (!element?.props) return undefined;
  if (element.type === MonitorDetailClient) return element as never;
  return findClient(element.props.children);
}

let results: unknown[];
let asked: { sql: string; params: unknown[] }[];
beforeEach(() => {
  asked = [];
  results = [result("r1", "cycle-1", "eu-central"), result("r2", "cycle-1", "us-east"), result("r3", null, "eu-central")];
  mockSession.mockResolvedValue({ user: { id: "u" } });
  mockSelect.mockImplementation(() => {
    let rows: unknown[] = [monitor];
    const query: Record<string, unknown> = {};
    query.from = (table: unknown) => {
      if (table === monitorResults) rows = results;
      return query;
    };
    for (const method of ["leftJoin", "orderBy"]) query[method] = () => query;
    query.where = (filter: SQL) => { asked.push(new PgDialect().sqlToQuery(filter)); return query; };
    query.limit = async () => rows;
    return query;
  });
});

// The client averages the latest check cycle across locations, which it finds by this id.
it("passes each result's check cycle to the client", async () => {
  const client = findClient(await MonitorPage({ params: Promise.resolve({ id: MONITOR }), searchParams: Promise.resolve({}) }));
  expect(client?.props.monitor.recentResults?.map((r) => [r.id, r.executionGroupId, r.location])).toEqual([
    ["r1", "cycle-1", "eu-central"],
    ["r2", "cycle-1", "us-east"],
    ["r3", undefined, "eu-central"],
  ]);
});

it("opens the report named in the address, and brings a signed-out person back to it", async () => {
  const report = "77777777-7777-4777-8777-777777777777";
  const page = (value: string) => MonitorPage({ params: Promise.resolve({ id: MONITOR }), searchParams: Promise.resolve({ report: value }) });
  expect(findClient(await page(report))!.props).toMatchObject({ openReportOf: report });
  // Only a check of this monitor counts.
  const filter = asked.find(({ params }) => params.includes(report))!;
  expect(filter.params).toContain(MONITOR);
  expect(filter.sql).toMatch(/^\(.* = \$\d and .* = \$\d.*\)$/);
  expect(filter.sql).not.toContain(" or ");
  expect(findClient(await page("../../other"))!.props).toMatchObject({ openReportOf: null });
  // A report of another monitor: no check of this one has it.
  results = [];
  expect(findClient(await page(report))!.props).toMatchObject({ openReportOf: null });
  mockSession.mockResolvedValue(null);
  await expect(page(report)).rejects.toThrow(`/sign-in?from=notification&next=${encodeURIComponent(`/notification-monitor/${MONITOR}?report=${report}`)}`);
});
