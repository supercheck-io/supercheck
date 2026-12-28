/** @jest-environment node */
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));

import { collectNativeEvidence } from "./native-evidence-collector";
import { listStoredSreEvidence } from "@/sre/tools/evidence-tools";

const execFileAsync = promisify(execFile);
const dbName = `deploy_evidence_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${dbName}"`);
  const target = new URL(process.env.TEST_DATABASE_URL);
  target.pathname = `/${dbName}`;
  const appRoot = path.resolve(__dirname, "../../..");
  await execFileAsync(process.execPath, [path.join(appRoot, "scripts/db-migrate.js")], {
    cwd: appRoot,
    env: { ...process.env, DATABASE_URL: target.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90000,
  });
  client = postgres(target.toString(), { max: 5, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
}, 120000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

it("cites deploys of the primary and affected services from the day before the incident, never other projects", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [other] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P2" }).returning();
  const [primary, affected, unrelated] = await mockDatabase.insert(schema.sreServices).values([
    { organizationId: org.id, projectId: project.id, name: "checkout-api" },
    { organizationId: org.id, projectId: project.id, name: "payments" },
    { organizationId: org.id, projectId: project.id, name: "search" },
  ]).returning();
  const [foreign] = await mockDatabase.insert(schema.sreServices).values({ organizationId: org.id, projectId: other.id, name: "checkout-api" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Checkout errors", severity: "sev2", status: "triggered",
    primaryServiceId: primary.id, createdAt: hoursAgo(1),
  }).returning();
  await mockDatabase.insert(schema.sreIncidentResources).values({ incidentId: incident.id, resourceType: "service", resourceId: affected.id });
  const deploy = (serviceId: string, projectId: string, at: Date, version: string, commitMessage?: string) =>
    ({ serviceId, projectId, deployedAt: at, source: "ci" as const, version, commitMessage });
  await mockDatabase.insert(schema.sreServiceDeployments).values([
    deploy(primary.id, project.id, hoursAgo(1.5), "v2.0.0", "Ship it, token=abc123"),
    deploy(affected.id, project.id, hoursAgo(20), "p-9"),
    deploy(primary.id, project.id, hoursAgo(40), "v1.9.0"), // older than a day before the incident
    deploy(unrelated.id, project.id, hoursAgo(1.5), "s-1"), // not linked to the incident
    deploy(foreign.id, other.id, hoursAgo(1.5), "x-1"), // another project
    deploy(primary.id, project.id, hoursAgo(0.9), "v2.0.1"), // after the incident started
  ]);

  const result = await collectNativeEvidence({ organizationId: org.id, projectId: project.id, incidentId: incident.id });
  // Deploys lead the evidence list, so the brief (which keeps the first 20 items) always sees them.
  expect(result!.evidence.slice(0, 2).every((e) => e.evidenceType === "deployment")).toBe(true);
  const deploys = result!.evidence.filter((e) => e.evidenceType === "deployment");
  expect(deploys.map((e) => e.title)).toEqual([
    "Deploy of checkout-api: v2.0.0 (succeeded)",
    "Deploy of payments: p-9 (succeeded)",
  ]);
  expect(deploys[0].summary).toBe("checkout-api was deployed to production 30 minutes before the incident started.");
  expect(deploys[0].confidence).toBe(0.8);
  expect(deploys[1].confidence).toBe(0.5);
  expect(deploys[0].rawContentExcerpt).toContain("[REDACTED]");
  expect(deploys[0].rawContentExcerpt).not.toContain("abc123");
});

it("starts the deploy window 24 hours before the incident", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "OrgW", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [svc] = await mockDatabase.insert(schema.sreServices).values({ organizationId: org.id, projectId: project.id, name: "api" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Errors", severity: "sev2", status: "triggered",
    primaryServiceId: svc.id, createdAt: hoursAgo(1),
  }).returning();
  await mockDatabase.insert(schema.sreServiceDeployments).values([
    { serviceId: svc.id, projectId: project.id, deployedAt: hoursAgo(26), source: "ci" as const, version: "v-25h" }, // 25h before the incident
    { serviceId: svc.id, projectId: project.id, deployedAt: hoursAgo(24), source: "ci" as const, version: "v-23h" }, // 23h before
  ]);
  const result = await collectNativeEvidence({ organizationId: org.id, projectId: project.id, incidentId: incident.id });
  expect(result!.evidence.filter((e) => e.evidenceType === "deployment").map((e) => e.title)).toEqual(["Deploy of api: v-23h (succeeded)"]);
});

it("looks at the time an incident was reopened, not at its first outage", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "OrgR", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [svc] = await mockDatabase.insert(schema.sreServices).values({ organizationId: org.id, projectId: project.id, name: "api" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Errors", severity: "sev2", status: "triggered",
    primaryServiceId: svc.id, createdAt: hoursAgo(144), reopenedAt: hoursAgo(1),
  }).returning();
  const alert = { organizationId: org.id, projectId: project.id, sourceType: "webhook" as const, title: "Errors", severity: "sev2" as const, status: "resolved" as const };
  const [first] = await mockDatabase.insert(schema.sreAlertEvents).values({ ...alert, fingerprintHash: "a".repeat(64), dedupKey: "first", firedAt: hoursAgo(144) }).returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: first.id, role: "trigger" });
  await mockDatabase.insert(schema.sreServiceDeployments).values([
    { serviceId: svc.id, projectId: project.id, deployedAt: hoursAgo(145), source: "ci" as const, version: "v-old" },
    { serviceId: svc.id, projectId: project.id, deployedAt: hoursAgo(2), source: "ci" as const, version: "v-new" },
  ]);
  const scope = { organizationId: org.id, projectId: project.id, incidentId: incident.id };
  // Reopened by a person: the only alert belongs to the first outage.
  const manual = await collectNativeEvidence(scope);
  expect(manual!.window.since.getTime()).toBeGreaterThan(hoursAgo(4).getTime());
  expect(manual!.evidence.filter((e) => e.evidenceType === "deployment").map((e) => e.summary)).toEqual(["api was deployed to production 60 minutes before the incident started."]);

  // Reopened by a new alert, which fired shortly before the reopen: the alert is the anchor, as for a new incident.
  const [second] = await mockDatabase.insert(schema.sreAlertEvents).values({ ...alert, fingerprintHash: "b".repeat(64), dedupKey: "second", firedAt: hoursAgo(1.1) }).returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: second.id, role: "related" });
  expect((await collectNativeEvidence(scope))!.window.source).toBe("alert.firedAt");
});

it("reaches past the reopen when the linked alert is from before it", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "OrgL", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [svc] = await mockDatabase.insert(schema.sreServices).values({ organizationId: org.id, projectId: project.id, name: "api" }).returning();
  const [monitor] = await mockDatabase.insert(schema.monitors).values({ organizationId: org.id, projectId: project.id, name: "API", type: "http_request", target: "https://example.com", status: "down" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Errors", severity: "sev2", status: "triggered",
    primaryServiceId: svc.id, createdAt: hoursAgo(1.5), reopenedAt: hoursAgo(1),
  }).returning();
  const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({
    organizationId: org.id, projectId: project.id, sourceType: "monitor", sourceId: monitor.id, title: "API: Monitor down", severity: "sev2", status: "firing",
    fingerprintHash: "c".repeat(64), dedupKey: "down", firedAt: hoursAgo(1.5),
  }).returning();
  await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: alert.id, role: "trigger" });
  await mockDatabase.insert(schema.monitorResults).values({ monitorId: monitor.id, checkedAt: hoursAgo(0.95), status: "down", isUp: false } as never);
  await mockDatabase.insert(schema.sreServiceDeployments).values({ serviceId: svc.id, projectId: project.id, deployedAt: hoursAgo(1.1), source: "ci" as const, version: "v-bad" });

  const { evidence } = (await collectNativeEvidence({ organizationId: org.id, projectId: project.id, incidentId: incident.id }))!;
  expect(evidence.filter((e) => e.evidenceType === "deployment").map((e) => e.title)).toEqual(["Deploy of api: v-bad (succeeded)"]);
  expect(evidence.filter((e) => e.title.startsWith("Monitor result"))).toHaveLength(1);
});

it("leaves the runbook link out of the evidence an investigation reads", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "OrgB", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const alertConfig = { enabled: true, runbookUrl: "https://wiki.example.com/private-runbook" } as never;
  const [monitor] = await mockDatabase.insert(schema.monitors).values({ organizationId: org.id, projectId: project.id, name: "API", type: "http_request", target: "https://example.com", status: "down", alertConfig }).returning();
  const [job] = await mockDatabase.insert(schema.jobs).values({ organizationId: org.id, projectId: project.id, name: "Nightly", alertConfig }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Errors", severity: "sev2", status: "triggered",
  }).returning();
  for (const [sourceType, sourceId] of [["monitor", monitor.id], ["job", job.id]] as const) {
    const [alert] = await mockDatabase.insert(schema.sreAlertEvents).values({
      organizationId: org.id, projectId: project.id, sourceType, sourceId, title: "Down", severity: "sev2", status: "firing",
      fingerprintHash: sourceId.replaceAll("-", "").repeat(2), dedupKey: sourceId, firedAt: hoursAgo(1),
    }).returning();
    await mockDatabase.insert(schema.sreIncidentAlerts).values({ incidentId: incident.id, alertEventId: alert.id, role: "trigger" });
  }
  const { evidence } = (await collectNativeEvidence({ organizationId: org.id, projectId: project.id, incidentId: incident.id }))!;
  expect(evidence.filter((e) => e.title.includes("configuration")).length).toBeGreaterThanOrEqual(2);
  expect(JSON.stringify(evidence)).not.toContain("private-runbook");
});

it("lists stored deploy evidence first, so a short newest-first cut for investigations keeps it", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org2", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Errors", severity: "sev2", status: "triggered",
  }).returning();
  const base = { organizationId: org.id, projectId: project.id, incidentId: incident.id, sourceType: "native" as const, sourceUri: "supercheck://x" };
  await mockDatabase.insert(schema.sreEvidenceItems).values([
    { ...base, title: "Deploy of api: v2 (succeeded)", evidenceType: "deployment", observedAt: hoursAgo(3) },
    ...Array.from({ length: 10 }, (_, i) => ({ ...base, title: `Monitor result ${i}`, evidenceType: "metric" as const, observedAt: hoursAgo(i / 10) })),
  ]);
  const listed = await listStoredSreEvidence({ organizationId: org.id, projectId: project.id, incidentId: incident.id, sourceMode: "native", limit: 8 });
  expect(listed).toHaveLength(8);
  expect(listed[0].evidenceType).toBe("deployment");
  expect(listed[1].title).toBe("Monitor result 0");
});

it("leads with at most three deploys, one per deploy, and never lets deploys crowd out telemetry or connector evidence", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org3", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Errors", severity: "sev2", status: "triggered",
  }).returning();
  const base = { organizationId: org.id, projectId: project.id, incidentId: incident.id, sourceUri: "supercheck://x" };
  // One instant for every deploy: separate hoursAgo() calls can land a millisecond apart and reorder them.
  const deployedAt = hoursAgo(5);
  const deploy = (n: number, status: string, createdAt: Date) => ({ ...base, sourceType: "native" as const, evidenceType: "deployment" as const,
    title: `Deploy ${n} (${status})`, citationQuery: `sre_service_deployments.id = d${n}`, observedAt: deployedAt, createdAt });
  await mockDatabase.insert(schema.sreEvidenceItems).values([
    // Deploy 1 stored twice: in progress, then re-collected after it finished.
    deploy(1, "in progress", hoursAgo(2)), deploy(1, "succeeded", hoursAgo(1)),
    ...Array.from({ length: 7 }, (_, i) => deploy(i + 2, "succeeded", hoursAgo(3))),
    ...Array.from({ length: 6 }, (_, i) => ({ ...base, sourceType: "native" as const, title: `Monitor result ${i}`, evidenceType: "metric" as const, observedAt: hoursAgo(i / 10) })),
    ...Array.from({ length: 9 }, (_, i) => ({ ...base, sourceType: "github" as const, title: `Commit ${i}`, evidenceType: "deployment" as const, observedAt: hoursAgo(10 + i) })),
    { ...base, sourceType: "datadog" as const, title: "Error rate spike", evidenceType: "metric" as const, observedAt: hoursAgo(0.1) },
  ]);
  const scope = { organizationId: org.id, projectId: project.id, incidentId: incident.id };
  const native = await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 8 });
  const deploys = native.filter((e) => e.evidenceType === "deployment");
  expect(deploys).toHaveLength(3);
  expect(deploys[0].title).toBe("Deploy 1 (succeeded)"); // the newest copy, once
  expect(native.filter((e) => e.title.startsWith("Monitor result"))).toHaveLength(5);
  // Connector evidence keeps plain newest-first order: commits do not push out telemetry.
  const connector = await listStoredSreEvidence({ ...scope, sourceMode: "connector", limit: 3 });
  expect(connector[0].title).toBe("Error rate spike");
});

it("leads with the deploys closest to the incident and fills spare room with the rest", async () => {
  const [org] = await mockDatabase.insert(schema.organization).values({ name: "Org4", createdAt: new Date() }).returning();
  const [project] = await mockDatabase.insert(schema.projects).values({ organizationId: org.id, name: "P" }).returning();
  const [incident] = await mockDatabase.insert(schema.sreIncidents).values({
    organizationId: org.id, projectId: project.id, incidentNumber: 1, title: "Errors", severity: "sev2", status: "triggered",
  }).returning();
  const base = { organizationId: org.id, projectId: project.id, incidentId: incident.id, sourceUri: "supercheck://x", sourceType: "native" as const };
  // Collected newest deploy first, so insert time runs opposite to deploy time.
  await mockDatabase.insert(schema.sreEvidenceItems).values([
    ...[1, 2, 3, 4, 5].map((n) => ({ ...base, evidenceType: "deployment" as const, title: `Deploy ${n}`,
      citationQuery: `sre_service_deployments.id = e${n}`, observedAt: hoursAgo(n), createdAt: new Date(Date.now() - (6 - n) * 1000) })),
    { ...base, evidenceType: "metric" as const, title: "Monitor result", observedAt: hoursAgo(0.1) },
  ]);
  const scope = { organizationId: org.id, projectId: project.id, incidentId: incident.id };
  const list = await listStoredSreEvidence({ ...scope, sourceMode: "native", limit: 8 });
  expect(list.map((e) => e.title)).toEqual(["Deploy 1", "Deploy 2", "Deploy 3", "Monitor result", "Deploy 4", "Deploy 5"]);
});
