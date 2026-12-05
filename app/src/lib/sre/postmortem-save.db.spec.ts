/** @jest-environment node */
// CI-only: needs TEST_DATABASE_URL (run with `npm run test:db`).
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";

let mockDatabase: ReturnType<typeof drizzle>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));

import { savePostmortem } from "./postmortem-save";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `postmortem_save_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
const org = randomUUID();
const project = randomUUID();
const actor = { organizationId: org, projectId: project, userId: randomUUID() };
const sections = (summary: string) => ({ summary, impact: "", timeline: "", root_cause: "", contributing_factors: "", follow_ups: "" });

async function newIncident(postmortem: unknown) {
  const id = randomUUID();
  const number = Math.floor(Math.random() * 1_000_000_000);
  await client`INSERT INTO sre_incidents (id, organization_id, project_id, incident_number, title, severity, status, postmortem)
    VALUES (${id}, ${org}, ${project}, ${number}, 't', 'sev2', 'resolved', ${postmortem === null ? null : JSON.stringify(postmortem)}::jsonb)`;
  return id;
}
const stored = async (id: string) => (await client`SELECT postmortem FROM sre_incidents WHERE id = ${id}`)[0]!.postmortem as { sections: { summary: string }; updatedAt: string } | null;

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

describe("post-mortem stale-save guard", () => {
  const original = { sections: { summary: "original" }, updatedAt: "2026-12-01T10:00:00.000Z" };

  it("saves when expectedUpdatedAt matches the stored version", async () => {
    const id = await newIncident(original);
    const result = await savePostmortem(actor, id, sections("mine"), original.updatedAt);
    expect(result.ok).toBe(true);
    expect((await stored(id))!.sections.summary).toBe("mine");
  });

  it("answers a conflict and leaves the stored post-mortem unchanged when it is stale", async () => {
    const id = await newIncident(original);
    const result = await savePostmortem(actor, id, sections("late"), "2026-11-30T09:00:00.000Z");
    expect(result).toMatchObject({ ok: false, code: "conflict", stale: true });
    expect(await stored(id)).toEqual(original);
  });

  it("saves with null when there is no post-mortem, and rejects null once one exists", async () => {
    const empty = await newIncident(null);
    expect((await savePostmortem(actor, empty, sections("first"), null)).ok).toBe(true);
    expect((await stored(empty))!.sections.summary).toBe("first");
    const existing = await newIncident(original);
    expect(await savePostmortem(actor, existing, sections("x"), null)).toMatchObject({ ok: false, stale: true });
    expect(await stored(existing)).toEqual(original);
  });

  it("treats a legacy post-mortem without updatedAt as the version a null token read", async () => {
    const legacy = await newIncident({ sections: { summary: "old" } });
    expect((await savePostmortem(actor, legacy, sections("edit"), null)).ok).toBe(true);
    expect((await stored(legacy))!.sections.summary).toBe("edit");
  });

  it("overwrites when expectedUpdatedAt is omitted", async () => {
    const id = await newIncident(original);
    expect((await savePostmortem(actor, id, sections("overwritten"))).ok).toBe(true);
    expect((await stored(id))!.sections.summary).toBe("overwritten");
  });

  it("lets exactly one of two concurrent saves from the same version win", async () => {
    const id = await newIncident(original);
    const results = await Promise.all([
      savePostmortem(actor, id, sections("a"), original.updatedAt),
      savePostmortem(actor, id, sections("b"), original.updatedAt),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });

  it("never hands two accepted saves the same token when a guarded and an unguarded save race", async () => {
    const id = await newIncident(original);
    const results = await Promise.all([
      savePostmortem(actor, id, sections("guarded"), original.updatedAt),
      savePostmortem(actor, id, sections("unguarded")),
    ]);
    const tokens = results.flatMap((r) => (r.ok ? [r.postmortem.updatedAt] : []));
    expect(tokens.length).toBeGreaterThan(0);
    expect(new Set(tokens).size).toBe(tokens.length);
  });
  it("refuses a save when the incident is reopened between the read and the write", async () => {
    const id = await newIncident(original);
    const realSelect = mockDatabase.select.bind(mockDatabase) as (...args: unknown[]) => unknown;
    // Reopens the incident right after savePostmortem's first read resolves, before its update runs.
    const wrap = (query: any): any => new Proxy(query, {
      get(target, prop) {
        if (prop === "then") {
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve(target)
              .then(async (rows) => { await client`UPDATE sre_incidents SET status = 'investigating' WHERE id = ${id}`; return rows; })
              .then(resolve, reject);
        }
        const value = target[prop];
        return typeof value === "function" ? (...args: unknown[]) => wrap(value.apply(target, args)) : value;
      },
    });
    jest.spyOn(mockDatabase, "select").mockImplementationOnce(((...args: unknown[]) => wrap(realSelect(...args))) as never);
    const result = await savePostmortem(actor, id, sections("late"));
    expect(result).toMatchObject({ ok: false, code: "conflict" });
    expect(await stored(id)).toEqual(original);
  });
});
