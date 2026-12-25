/** @jest-environment node */
// Needs TEST_DATABASE_URL (npm run test:db). The AI analysis must be given the figures the monitor page shows.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockContext: { organizationId: string; project: { id: string } };
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true, hasPermissionForUser: async () => true, requireAuth: async () => ({ userId: "u1" }) }));
jest.mock("@/lib/auth-context", () => ({ AuthError: class extends Error {}, requireAuthContext: async () => mockContext, isAuthError: () => false, authErrorStatus: () => 401 }));
jest.mock("@/lib/monitor-result-retention", () => ({ getAggregateRetentionDays: async () => 90 }));
jest.mock("@/lib/ai/ai-security", () => ({
  ...jest.requireActual("@/lib/ai/ai-security"),
  AuthService: { validateUserAccess: async () => ({ user: { id: "u1", organizationId: "o1" }, tier: "plus" }), checkRateLimit: async () => undefined },
}));
jest.mock("@/lib/ai/ai-provider", () => ({ validateAIConfiguration: () => undefined }));
jest.mock("@/lib/ai/ai-streaming-service", () => ({ AIStreamingService: { generateStreamingResponse: async () => ({ stream: null, model: "m" }) } }));
jest.mock("@/lib/ai/ai-credit-reservation", () => ({ reserveAICredit: async () => ({ allowed: true, refund: async () => undefined }) }));
jest.mock("@/lib/session", () => ({ getActiveOrganization: async () => ({ id: mockContext.organizationId }) }));
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: { blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn() } }));
jest.mock("@/lib/security/same-origin", () => ({ requireSessionSameOrigin: () => null }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/s3-proxy", () => ({ getS3FileContent: jest.fn(), getS3FileContentFromUrl: jest.fn() }));
jest.mock("next/headers", () => ({ headers: async () => new Headers() }));

import { AIPromptBuilder } from "@/lib/ai/ai-prompts";
import { GET as stats } from "@/app/api/monitors/[id]/stats/route";
import { GET as history } from "@/app/api/monitors/[id]/history/route";
import { POST } from "./route";

const name = `analyze_monitor_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let monitorId: string;
const HOUR = 3_600_000;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {}, connection: { TimeZone: "UTC" } });
  mockDatabase = drizzle(client, { schema });
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  mockContext = { organizationId: org.id, project: { id: project.id } };
  const regions = ["us-east", "eu-central", "asia-pacific"] as const;
  const [monitor] = await mockDatabase.insert(schema.monitors).values({
    organizationId: org.id, projectId: project.id, name: "multi", type: "http_request", target: "https://x.test", status: "up",
    createdAt: new Date(Date.now() - 30 * 24 * HOUR),
    config: { locationConfig: { enabled: true, locations: [...regions], threshold: 50, strategy: "majority" } },
  }).returning();
  monitorId = monitor.id;
  // One check is three region rows. Four checks have one region down (still up by majority); two failed during maintenance.
  const check = (hoursAgo: number, upRegions: number, inMaintenance = false) => {
    const executionGroupId = randomUUID();
    return regions.map((location, i) => ({
      monitorId, location, executionGroupId, inMaintenance, checkedAt: new Date(Date.now() - hoursAgo * HOUR),
      isUp: i < upRegions, status: i < upRegions ? ("up" as const) : ("down" as const), responseTimeMs: i < upRegions ? 100 + 10 * i : 9000,
    }));
  };
  await mockDatabase.insert(schema.monitorResults).values([
    ...check(2, 3), ...check(3, 2), ...check(4, 2), ...check(5, 0, true), ...check(30, 2), ...check(31, 2), ...check(32, 0, true),
  ]);
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

it("gives the AI the same 24h and 7d figures as the monitor page: one verdict per check, without maintenance", async () => {
  const buildPrompt = jest.spyOn(AIPromptBuilder, "buildMonitorAnalyzePrompt");
  const response = await POST(new NextRequest("http://app.test/api/ai/analyze-monitor", { method: "POST", body: JSON.stringify({ monitorId }) }));
  expect(response.status).toBe(200);
  const { stats24h, stats7d, recentResults } = buildPrompt.mock.calls[0][0];
  // The last ten results reach into the maintenance check; the AI is told that failure was planned.
  expect(recentResults.map((r) => r.inMaintenance)).toEqual([...Array(9).fill(false), true]);

  const read = async (route: (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>, url: string) =>
    (await (await route(new NextRequest(`http://app.test/api/monitors/${monitorId}/${url}`), { params: Promise.resolve({ id: monitorId }) })).json()).data;
  const shown = (p: { totalChecks: number; uptimePercentage: number; avgResponseTimeMs: number; p95ResponseTimeMs: number }) =>
    ({ checkCount: p.totalChecks, successRate: p.uptimePercentage, avgResponseMs: p.avgResponseTimeMs, p95ResponseMs: p.p95ResponseTimeMs });

  expect(stats24h).toMatchObject({ checkCount: 3, successRate: 100 });
  expect(stats24h).toEqual(shown((await read(stats, "stats")).period24h));
  expect(stats7d).toMatchObject({ checkCount: 5, successRate: 100 });
  expect(stats7d).toEqual(shown((await read(history, "history?range=7d")).summary));
});
