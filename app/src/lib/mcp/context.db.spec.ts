import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@/db/schema";

let mockDatabase: ReturnType<typeof drizzle>;
const mockProjectAccess = jest.fn();
jest.mock("@/utils/db", () => ({ get db() { return mockDatabase; } }));
jest.mock("@/lib/rbac/middleware", () => ({
  resolveProjectPermissionContext: (...args: unknown[]) => mockProjectAccess(...args),
  checkPermissionWithContext: () => true,
}));
import { MCP_PROJECT_CLAIM } from "./config";
import { resolveMcpCallContext } from "./context";

const name = `mcp_context_${randomUUID().replaceAll("-", "")}`;
const userId = randomUUID(); const projectId = randomUUID(); const organizationId = randomUUID();
const claims = { sub: userId, azp: "client", [MCP_PROJECT_CLAIM]: projectId };
let admin: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL required");
  admin = postgres(process.env.TEST_DATABASE_URL, { max: 1 });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.TEST_DATABASE_URL); url.pathname = `/${name}`;
  client = postgres(url.toString(), { max: 1 });
  mockDatabase = drizzle(client, { schema });
  await client.unsafe(`CREATE TABLE "user" (id uuid PRIMARY KEY, banned boolean, ban_expires timestamp);
    CREATE TABLE oauth_client (client_id text PRIMARY KEY, disabled boolean);
    CREATE TABLE oauth_consent (user_id uuid, client_id text, reference_id text, scopes text[]);`);
});
afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (admin) { await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); await admin.end({ timeout: 5 }); }
});
beforeEach(async () => {
  jest.clearAllMocks();
  await client`TRUNCATE "user", oauth_client, oauth_consent`;
  await client`INSERT INTO "user" (id, banned) VALUES (${userId},false)`;
  await client`INSERT INTO oauth_client VALUES ('client',false)`;
  await client`INSERT INTO oauth_consent VALUES (${userId},'client',${projectId},ARRAY['mcp:read'])`;
  mockProjectAccess.mockResolvedValue({ userId, organizationId, project: { id: projectId, userRole: "project_viewer" } });
});

it.each(["disable", "delete"])("rechecks a client after %s despite an unchanged token and consent", async action => {
  expect((await resolveMcpCallContext(claims)).projectId).toBe(projectId);
  if (action === "disable") await client`UPDATE oauth_client SET disabled=true WHERE client_id='client'`;
  else await client`DELETE FROM oauth_client WHERE client_id='client'`;
  mockProjectAccess.mockClear();
  await expect(resolveMcpCallContext(claims)).rejects.toMatchObject({ reason: "client_unavailable" });
  expect(mockProjectAccess).not.toHaveBeenCalled();
  expect(await client`SELECT * FROM oauth_consent`).toHaveLength(1);
});

it("still rechecks revoked consent after validating the client", async () => {
  await resolveMcpCallContext(claims);
  await client`DELETE FROM oauth_consent`;
  await expect(resolveMcpCallContext(claims)).rejects.toMatchObject({ reason: "consent_revoked" });
});

describe("a ban is read from the user row on every call", () => {
  it("rejects a banned user, and lets the same user back in once the ban has expired", async () => {
    await client`UPDATE "user" SET banned=true, ban_expires=now() + interval '1 day' WHERE id=${userId}`;
    await expect(resolveMcpCallContext(claims)).rejects.toMatchObject({ reason: "user_unavailable" });

    await client`UPDATE "user" SET ban_expires=now() - interval '1 minute' WHERE id=${userId}`;
    expect((await resolveMcpCallContext(claims)).projectId).toBe(projectId);
  });

  it("keeps a ban with no expiry in force", async () => {
    await client`UPDATE "user" SET banned=true, ban_expires=NULL WHERE id=${userId}`;
    await expect(resolveMcpCallContext(claims)).rejects.toMatchObject({ reason: "user_unavailable" });
  });

  it("drops a permission from a live token once the user re-approves without it (consent ∩ token)", async () => {
    const live = { ...claims, scope: "mcp:read mcp:incidents:write mcp:sre offline_access" };
    await client`UPDATE oauth_consent SET scopes=ARRAY['mcp:read','mcp:incidents:write','mcp:sre','offline_access'] WHERE user_id=${userId}`;
    expect((await resolveMcpCallContext(live)).scopes).toEqual(["mcp:read", "mcp:incidents:write", "mcp:sre"]);
    // Re-approval with AI SRE unticked overwrites the consent row; the same token loses it on its next call.
    await client`UPDATE oauth_consent SET scopes=ARRAY['mcp:read','mcp:incidents:write','offline_access'] WHERE user_id=${userId}`;
    expect((await resolveMcpCallContext(live)).scopes).toEqual(["mcp:read", "mcp:incidents:write"]);
    // A token never gains a scope it was not issued, even if the consent later grants it.
    await client`UPDATE oauth_consent SET scopes=ARRAY['mcp:read','mcp:sre'] WHERE user_id=${userId}`;
    expect((await resolveMcpCallContext({ ...claims, scope: "mcp:read" })).scopes).toEqual(["mcp:read"]);
  });
});
