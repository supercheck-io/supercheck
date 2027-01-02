/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq } from "drizzle-orm";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/lib/ai/ai-provider", () => ({ getActualModelName: () => "test-model" }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/sre/incident-notifier", () => ({ notifyIncidentEvent: jest.fn(async () => undefined) }));
jest.mock("@/lib/sre/investigation-billing", () => {
  const admit = async (_org: string, create: (database: unknown, tier: string) => Promise<unknown>) => create(mockDatabase, "paid");
  return {
    SreInvestigationBillingError: class extends Error {},
    withSreInvestigationAdmission: admit,
    withSreTriageAdmission: admit,
    consumeSreInvestigationCredit: jest.fn(),
  };
});
const agent = jest.fn();
jest.mock("@/sre/lib/agent-runner", () => ({ ...jest.requireActual("@/sre/lib/agent-runner"), runSreAgent: () => agent() }));

import { runSreEvidenceBriefGeneration } from "@/lib/sre/evidence-brief-orchestrator";
import { beforeReopen } from "@/lib/sre/incident-open-period";
import { notifyIncidentEvent } from "@/lib/sre/incident-notifier";
import { executeSreIncidentInvestigation, startSreIncidentInvestigation } from "./investigation-runner";
import { runSreIncidentTriage } from "./triage-runner";

const execFileAsync = promisify(execFile);
const name = `reopen_during_run_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let input: { organizationId: string; projectId: string; incidentId: string; userId: string };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 8, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  jest.clearAllMocks();
  await client`TRUNCATE organization, "user" CASCADE`;
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [user] = await mockDatabase.insert(schema.user).values({ name: "U", email: `${randomUUID()}@example.test` }).returning();
  const [incident] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "API down", severity: "sev2", status: "triggered", createdAt: new Date(Date.now() - 600_000) })
    .returning();
  input = { organizationId: org.id, projectId: project.id, incidentId: incident.id, userId: user.id };
});

const readIncident = async () => (await mockDatabase.select().from(schema.sreIncidents).where(eq(schema.sreIncidents.id, input.incidentId)))[0];
const readRuns = () => mockDatabase.select().from(schema.sreInvestigationRuns).where(eq(schema.sreInvestigationRuns.incidentId, input.incidentId)).orderBy(schema.sreInvestigationRuns.createdAt);
const findings = () =>
  mockDatabase
    .select()
    .from(schema.sreIncidentTimelineEvents)
    .where(and(eq(schema.sreIncidentTimelineEvents.incidentId, input.incidentId), eq(schema.sreIncidentTimelineEvents.eventType, "ai_finding")));

const resolve = () => mockDatabase.update(schema.sreIncidents).set({ status: "resolved", resolvedAt: new Date() }).where(eq(schema.sreIncidents.id, input.incidentId));
type Writer = Pick<typeof mockDatabase, "update">;
const reopen = (database: Writer = mockDatabase) =>
  database
    .update(schema.sreIncidents)
    .set({ status: "triggered", resolvedAt: null, rootCauseSummary: null, confidenceScore: null, reopenedAt: new Date() })
    .where(eq(schema.sreIncidents.id, input.incidentId));
const resolveAndReopen = async () => {
  await resolve();
  await reopen();
};

const report = JSON.stringify({ outcome: "inconclusive", confidence: 0.3, conclusion: "Database pool exhausted.", hypotheses: [], nextChecks: ["Check the pool"] });
const answer = (during: () => Promise<unknown>) =>
  agent.mockImplementationOnce(async () => {
    await during();
    return { text: report, modelId: "test-model", finishReason: "stop", stepLimitReached: false, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  });
const brief = (during: () => Promise<unknown>, summary = "## Summary\nDatabase pool exhausted.") =>
  runSreEvidenceBriefGeneration({
    ...input,
    generateBrief: async () => {
      await during();
      return { provider: "ai" as const, summary, modelId: "test-model", confidenceScore: 0.8, suspectedFailureDomain: "Database", citedEvidenceIds: [] };
    },
  });
const investigate = async () => {
  const started = await startSreIncidentInvestigation(input);
  if (!started.success) throw new Error(started.error);
  return executeSreIncidentInvestigation(started.investigationRunId, started.incident, input);
};
const nothing = async () => undefined;

const flows: Array<[string, (during: () => Promise<unknown>) => Promise<{ success: boolean }>]> = [
  ["investigation", (during) => { answer(during); return investigate(); }],
  ["triage", (during) => { answer(during); return runSreIncidentTriage(input); }],
  ["evidence brief", (during) => brief(during)],
];

describe.each(flows)("%s finishing after the incident was resolved and reopened", (_name, run) => {
  it("keeps its own record and history but is not the new outage's finding", async () => {
    expect(await run(resolveAndReopen)).toMatchObject({ success: true });

    const incident = await readIncident();
    expect(incident).toMatchObject({ rootCauseSummary: null, confidenceScore: null, triageInvestigationRunId: null, status: "triggered" });
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
    const [stored] = await readRuns();
    expect(stored).toMatchObject({ status: "completed", agentStateSnapshot: expect.objectContaining({ summary: expect.stringContaining("Database pool exhausted.") }) });
    expect(beforeReopen(incident, stored)).toBe(true);
    const events = await findings();
    expect(events).toHaveLength(1);
    expect(events[0].eventData).toMatchObject({ beforeReopen: true });
  });

  it("waits for a reopen that is still being saved, then sees it", async () => {
    await resolve();
    let holding: Promise<unknown> = Promise.resolve();
    await run(async () => {
      let locked!: () => void;
      const ready = new Promise<void>((done) => { locked = done; });
      holding = mockDatabase.transaction(async (tx) => {
        await reopen(tx);
        locked();
        // Commit only once the finishing run is blocked on the incident row.
        for (let waiting = 0; !waiting; ) {
          await new Promise((done) => setTimeout(done, 20));
          [{ waiting }] = await client<{ waiting: number }[]>`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`;
        }
      });
      await ready;
    });
    await holding;
    expect(await readIncident()).toMatchObject({ rootCauseSummary: null, triageInvestigationRunId: null, status: "triggered" });
    expect(notifyIncidentEvent).not.toHaveBeenCalled();
  }, 20_000);

  it.each([["still open", nothing], ["resolved but not reopened", resolve]])("still publishes when the incident is %s", async (_case, during) => {
    expect(await run(during)).toMatchObject({ success: true });
    const incident = await readIncident();
    const [stored] = await readRuns();
    expect(incident.rootCauseSummary !== null || incident.triageInvestigationRunId === stored.id).toBe(true);
    expect((await findings())[0].eventData).not.toHaveProperty("beforeReopen");
  });
});

it("lets a new brief set the headline after a stale investigation finished in the new outage", async () => {
  answer(resolveAndReopen);
  await investigate();
  await brief(nothing, "## Summary\nNetwork link down.");
  expect(await readIncident()).toMatchObject({ rootCauseSummary: "Network link down.", status: "investigating" });
});

it("publishes a run started after the reopen", async () => {
  await resolveAndReopen();
  answer(nothing);
  await investigate();
  const incident = await readIncident();
  expect(incident.rootCauseSummary).toBe("Database pool exhausted.");
  expect(beforeReopen(incident, (await readRuns())[0])).toBe(false);
  expect(notifyIncidentEvent).toHaveBeenCalledTimes(1);
});
