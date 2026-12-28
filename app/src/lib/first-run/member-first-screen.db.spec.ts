/** @jest-environment node */
// DB-backed: needs TEST_DATABASE_URL at a Postgres server where databases can be created.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { v7 as uuidv7 } from "uuid";
import * as schema from "@/db/schema";

jest.mock("server-only", () => ({}));
let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/utils/auth", () => ({ auth: { api: { getSession: jest.fn() } } }));
let mockPolar = false;
jest.mock("@/lib/feature-flags", () => ({ ...jest.requireActual("@/lib/feature-flags"), isPolarEnabled: () => mockPolar }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));

import { setUserPersona } from "@/lib/setup/setup-state";
import { getMemberFirstScreen } from "./member-first-screen";

const APP_ROOT = path.resolve(__dirname, "../../..");
const databaseName = `member_screen_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;

const [org, otherOrg, storefront, checkout, warehouse, gone, elsewhere, owner, sam] = Array.from({ length: 9 }, () => uuidv7());
const at = (id: string, organizationId = org) => ({ id, organizationId });

/** Sam joins with this role; "2 minutes" ago unless told otherwise, so the clocks of the test and the database cannot matter. */
async function join(role: string, projects: Array<[id: string, role: string]> = [], ago = "2 minutes") {
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${uuidv7()}, ${org}, ${sam}, ${role}, now() - ${ago}::interval)`;
  for (const [id, projectRole] of projects) await client`INSERT INTO project_members (id, user_id, project_id, role, created_at) VALUES (${uuidv7()}, ${sam}, ${id}, ${projectRole}, now())`;
}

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
  mockDatabase = drizzle(client, { schema });
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, 'Harbor Goods', ${org}, now()), (${otherOrg}, 'Other', ${otherOrg}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug, is_default, created_at) VALUES
    (${storefront}, ${org}, 'Storefront', ${storefront}, true, now()), (${checkout}, ${org}, 'Checkout', ${checkout}, false, now() + interval '1 second'),
    (${warehouse}, ${org}, 'Warehouse', ${warehouse}, false, now() + interval '2 seconds'), (${gone}, ${org}, 'Gone', ${gone}, false, now()), (${elsewhere}, ${otherOrg}, 'Elsewhere', ${elsewhere}, true, now())`;
  await client`UPDATE projects SET status = 'deleted', deleted_at = now(), purge_after = now() + interval '7 days' WHERE id = ${gone}`;
  await client`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${owner}, 'Priya Nair', 'priya@example.com', true, now(), now()), (${sam}, 'Sam Ortiz', 'sam@example.com', true, now(), now())`;
  await client`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${uuidv7()}, ${org}, ${owner}, 'org_owner', now())`;
  await client`INSERT INTO invitation (id, organization_id, email, role, status, expires_at, inviter_id) VALUES (${uuidv7()}, ${org}, 'Sam@Example.com', 'project_editor', 'accepted', now() + interval '1 day', ${owner})`;
}, 100_000);

afterAll(async () => {
  delete process.env.SRE_ENABLED;
  await client?.end({ timeout: 5 });
  await maintenance?.unsafe(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
  await maintenance?.end({ timeout: 5 });
});

beforeEach(async () => {
  mockPolar = false;
  delete process.env.SRE_ENABLED;
  await client`DELETE FROM project_members`;
  await client`DELETE FROM member WHERE user_id = ${sam}`;
  await client`DELETE FROM user_preferences`;
});

describe("what each role sees", () => {
  it("an editor sees only the projects they can open", async () => {
    await join("project_editor", [[storefront, "project_editor"], [checkout, "project_editor"], [gone, "project_editor"], [elsewhere, "project_editor"]]);
    expect(await getMemberFirstScreen(sam, at(checkout))).toEqual({
      organizationName: "Harbor Goods", userName: "Sam Ortiz", role: "project_editor", projects: ["Storefront", "Checkout"], projectName: "Checkout", invitedBy: "Priya Nair", canBeOnCall: true,
    });
  });

  it("a viewer covers every project and is never on call", async () => {
    await join("project_viewer");
    expect(await getMemberFirstScreen(sam, at(storefront))).toMatchObject({ role: "project_viewer", projects: [], canBeOnCall: false });
  });

  it.each([["org_admin", []], ["project_admin", ["Storefront"]]] as const)("an %s can be on call", async (role, names) => {
    await join(role, role === "project_admin" ? [[storefront, role]] : []);
    expect(await getMemberFirstScreen(sam, at(storefront))).toMatchObject({ role, projects: names, canBeOnCall: true });
  });

  it("uses the lowest project role, so it promises nothing that is not true everywhere", async () => {
    await join("project_admin", [[storefront, "project_admin"], [checkout, "project_viewer"]]);
    expect(await getMemberFirstScreen(sam, at(storefront))).toMatchObject({ role: "project_viewer", projects: ["Storefront", "Checkout"], canBeOnCall: false });
  });

  it("leaves on-call out when the plan does not include it", async () => {
    mockPolar = true;
    await join("org_admin");
    expect((await getMemberFirstScreen(sam, at(storefront)))?.canBeOnCall).toBe(false);
  });

  it("leaves on-call out where the installation has it off", async () => {
    process.env.SRE_ENABLED = "false";
    await join("org_admin");
    expect((await getMemberFirstScreen(sam, at(storefront)))?.canBeOnCall).toBe(false);
  });
});

describe("who sees it", () => {
  it("a new member, once", async () => {
    await join("project_viewer");
    expect(await getMemberFirstScreen(sam, at(storefront))).not.toBeNull();
    await setUserPersona(sam, null);
    expect(await getMemberFirstScreen(sam, at(storefront))).toBeNull();
  });

  it("someone whose account is older than this membership", async () => {
    await setUserPersona(sam, "qa");
    await client`UPDATE user_preferences SET updated_at = now() - interval '30 days'`;
    await join("project_viewer");
    expect(await getMemberFirstScreen(sam, at(storefront))).not.toBeNull();
  });

  it("never an existing member, even without saved preferences", async () => {
    await join("project_editor", [[storefront, "project_editor"]], "25 hours");
    expect(await getMemberFirstScreen(sam, at(storefront))).toBeNull();
  });

  it("never the owner, someone outside the organization, or someone without an open project", async () => {
    expect(await getMemberFirstScreen(owner, at(storefront))).toBeNull();
    expect(await getMemberFirstScreen(sam, at(storefront))).toBeNull();
    await join("project_editor", [[storefront, "project_editor"]]);
    expect(await getMemberFirstScreen(sam, at(warehouse))).toBeNull();
    expect(await getMemberFirstScreen(sam, null)).toBeNull();
  });
});
