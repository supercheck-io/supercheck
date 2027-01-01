/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));

import { getSreInvestigationReportExportForRun } from "./investigation-queries";

const name = `report_evidence_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let scope: { organizationId: string; projectId: string; incidentId: string };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${name}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${name}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await promisify(execFile)(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 100000);

afterAll(async () => {
  if (client) await client.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

async function createScope() {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [incident] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Checkout down", severity: "sev2" })
    .returning();
  return { organizationId: org.id, projectId: project.id, incidentId: incident.id };
}

const addRun = async (values: Partial<typeof schema.sreInvestigationRuns.$inferInsert>, at = scope) => {
  const [run] = await mockDatabase
    .insert(schema.sreInvestigationRuns)
    .values({ ...at, agentType: "investigation", status: "completed", modelId: "m", ...values } as typeof schema.sreInvestigationRuns.$inferInsert)
    .returning();
  return run.id;
};

const addEvidence = async (title: string, investigationRunId: string | null, at = scope, createdAt = new Date()) => {
  const [row] = await mockDatabase
    .insert(schema.sreEvidenceItems)
    .values({ ...at, investigationRunId, sourceType: "native", sourceUri: "/runs/1", title, summary: title, evidenceType: "log", createdAt } as typeof schema.sreEvidenceItems.$inferInsert)
    .returning();
  return row.id;
};

const reportFor = async (investigationRunId: string) => {
  const report = await getSreInvestigationReportExportForRun({ organizationId: scope.organizationId, projectId: scope.projectId, investigationRunId });
  if (!report) throw new Error("no report");
  return { titles: report.reportExport.evidence.map((item) => item.title).sort(), count: report.reportExport.provenance.evidenceCount };
};

beforeEach(async () => {
  await client`TRUNCATE organization, "user" CASCADE`;
  scope = await createScope();
});

it("includes the evidence an investigation cites when triage had already stored it", async () => {
  const triage = await addRun({ agentType: "triage" });
  const cited = await addEvidence("Run failed: connection refused", triage);
  await addEvidence("Not cited", triage);
  const run = await addRun({ hypotheses: [{ key: "h1", title: "Database is down", state: "validated", rationale: "", evidenceIds: [cited] }] });
  await addEvidence("Collected by this run", run);

  expect(await reportFor(run)).toEqual({ titles: ["Collected by this run", "Run failed: connection refused"], count: 2 });
});

it("includes what a brief cites and what a search of the run found again", async () => {
  const earlier = await addRun({});
  const briefed = await addEvidence("Cited by the brief", earlier);
  const brief = await addRun({ agentType: "sre_ai", agentStateSnapshot: { citedEvidenceIds: [briefed, "not-an-id", 7] } });
  expect(await reportFor(brief)).toEqual({ titles: ["Cited by the brief"], count: 1 });

  const found = await addEvidence("Found again", earlier);
  const repeat = await addRun({});
  await mockDatabase.insert(schema.sreInvestigationToolCalls).values({
    investigationRunId: repeat, connectorType: "loki", toolName: "agent.connector.search", inputHash: "h", status: "success", evidenceItemId: found, executedAt: new Date(),
  } as typeof schema.sreInvestigationToolCalls.$inferInsert);
  expect(await reportFor(repeat)).toEqual({ titles: ["Found again"], count: 1 });
});

it("keeps cited evidence when the run collected more than a report holds", async () => {
  const cited = await addEvidence("Cited", await addRun({ agentType: "triage" }), scope, new Date(Date.now() - 3_600_000));
  const run = await addRun({ hypotheses: [{ key: "h1", title: "t", state: "validated", rationale: "", evidenceIds: [cited] }] });
  for (let i = 0; i < 50; i += 1) await addEvidence(`Collected ${i}`, run);
  const report = await reportFor(run);
  expect(report.count).toBe(51);
  expect(report.titles).toHaveLength(50);
  expect(report.titles).toContain("Cited");
});

it("never includes evidence of another organization or incident, even when its id is cited", async () => {
  const other = await createScope();
  const foreign = await addEvidence("Foreign", null, other);
  const [incident] = await mockDatabase
    .insert(schema.sreIncidents)
    .values({ organizationId: scope.organizationId, projectId: scope.projectId, incidentNumber: 2, title: "Other", severity: "sev2" })
    .returning();
  const sibling = await addEvidence("Other incident", null, { ...scope, incidentId: incident.id });
  const run = await addRun({ hypotheses: [{ key: "h1", title: "t", state: "validated", rationale: "", evidenceIds: [foreign, sibling] }] });
  expect(await reportFor(run)).toEqual({ titles: [], count: 0 });
  // The run itself is not readable from the other organization either.
  expect(await getSreInvestigationReportExportForRun({ organizationId: other.organizationId, projectId: other.projectId, investigationRunId: run })).toBeNull();
});

it("reports only its own evidence for a run without an incident", async () => {
  const run = await addRun({ incidentId: null });
  await addEvidence("Own", run);
  await addEvidence("Not its own", null);
  expect(await reportFor(run)).toEqual({ titles: ["Own"], count: 1 });
});
