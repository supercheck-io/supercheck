/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
let reopen: () => Promise<unknown> = async () => undefined;
const org = randomUUID();
const project = randomUUID();
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("next/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("@/lib/project-context", () => ({
  requireProjectContext: async () => ({ userId: "u", organizationId: org, orgPendingDeletion: false, project: { id: project, userRole: "org_owner" } }),
}));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: () => true }));
jest.mock("@/lib/sre/sre-rate-limiter", () => ({ checkSrePostmortemRateLimit: async () => ({ allowed: true }) }));
jest.mock("@/app/api/sre/_auth", () => ({ requireSreSubscription: async () => ({}) }));
// The reopen lands while the draft is being generated: after the action's read, before its write.
jest.mock("@/lib/sre/postmortem", () => ({
  ...jest.requireActual("@/lib/sre/postmortem"),
  generatePostmortemDraft: async () => {
    await reopen();
    return { sections: { summary: "draft", impact: "", timeline: "", root_cause: "", contributing_factors: "", follow_ups: "" }, source: "template" };
  },
}));

import { generateSrePostmortem } from "@/actions/sre-postmortem";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `postmortem_regen_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const original = { sections: { summary: "human edit" }, updatedAt: "2026-12-01T10:00:00.000Z" };

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  maintenance = postgres(process.env.TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
  await maintenance.unsafe(`CREATE DATABASE "${databaseName}"`);
  const url = new URL(process.env.TEST_DATABASE_URL);
  url.pathname = `/${databaseName}`;
  await promisify(execFile)(process.execPath, [path.join(APP_ROOT, "scripts/db-migrate.js")], {
    cwd: APP_ROOT,
    env: { ...process.env, DATABASE_URL: url.toString(), SELF_HOSTED: "true", NODE_ENV: "test" },
    timeout: 90_000,
  });
  client = postgres(url.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client);
  await client.unsafe("SET session_replication_role = replica");
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'o', ${org}, ${new Date().toISOString()})`;
  await client`INSERT INTO projects (id, organization_id, name, slug) VALUES (${project}, ${org}, 'p', ${project})`;
});

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

const reopened = { success: false, error: "Resolve the incident before drafting a post-mortem" };
describe.each([["with a version token", original.updatedAt], ["without one", undefined]])("regenerate reopened mid-generation, %s", (_label, token) => {
  it("is refused and writes nothing", async () => {
    const id = randomUUID();
    await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, postmortem)
      VALUES (${id}, ${org}, ${project}, ${Math.floor(Math.random() * 1_000_000_000)}, 't', 'sev2', 'resolved', ${JSON.stringify(original)}::jsonb)`;
    reopen = () => client`UPDATE sre_incidents SET status = 'investigating' WHERE id = ${id}`;
    const result = await generateSrePostmortem({ incidentId: id, ...(token && { expectedUpdatedAt: token }) });
    expect(result).toEqual(reopened);
    const [row] = await client`SELECT postmortem FROM sre_incidents WHERE id = ${id}`;
    expect(row!.postmortem).toEqual(original);
  });
});

it("answers stale and writes nothing when a save lands during generation", async () => {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, postmortem)
    VALUES (${id}, ${org}, ${project}, ${Math.floor(Math.random() * 1_000_000_000)}, 't', 'sev2', 'resolved', ${JSON.stringify(original)}::jsonb)`;
  const newer = { sections: { summary: "later edit" }, updatedAt: "2026-12-01T11:00:00.000Z" };
  reopen = () => client`UPDATE sre_incidents SET postmortem = ${JSON.stringify(newer)}::jsonb WHERE id = ${id}`;
  const result = await generateSrePostmortem({ incidentId: id, expectedUpdatedAt: original.updatedAt });
  expect(result).toEqual({ success: false, stale: true, error: expect.stringContaining("Reload") });
  expect((await client`SELECT postmortem FROM sre_incidents WHERE id = ${id}`)[0]!.postmortem).toEqual(newer);
});

it("regenerates a legacy post-mortem without updatedAt when the caller sends null", async () => {
  const id = randomUUID();
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, postmortem)
    VALUES (${id}, ${org}, ${project}, ${Math.floor(Math.random() * 1_000_000_000)}, 't', 'sev2', 'resolved', ${JSON.stringify({ sections: { summary: "old" } })}::jsonb)`;
  reopen = async () => undefined;
  expect(await generateSrePostmortem({ incidentId: id, expectedUpdatedAt: null })).toMatchObject({ success: true });
  expect((await client`SELECT postmortem FROM sre_incidents WHERE id = ${id}`)[0]!.postmortem.sections.summary).toBe("draft");
});
