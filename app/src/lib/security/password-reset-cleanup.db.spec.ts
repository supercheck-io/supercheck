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
const logAuditEvent = jest.fn().mockResolvedValue(undefined);
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: (...args: unknown[]) => logAuditEvent(...args) }));

import {
  countPendingCredentialRevocations,
  retryPendingCredentialRevocations,
  revokeCredentialsAfterPasswordReset,
  revokeCredentialsAfterPasswordResetSafely,
} from "./password-reset-cleanup";

const execFileAsync = promisify(execFile);
const dbName = `reset_cleanup_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let client: ReturnType<typeof postgres>;
let aliceId: string;
let bobId: string;
let orgId: string;
let projectId: string;
let jobId: string;
const oauthClientId = "reset-cleanup-client";

/**
 * One of each credential kind for the user, created `createdOffsetSeconds` from now (negative = already
 * existed before a reset happening now; positive = created after it).
 */
async function seedCredentials(userId: string, createdOffsetSeconds = 0) {
  const tag = randomUUID();
  const at = client`now() + make_interval(secs => ${createdOffsetSeconds})`;
  await client`INSERT INTO oauth_consent (client_id, user_id, reference_id, scopes, created_at, updated_at)
    VALUES (${oauthClientId}, ${userId}, ${`${projectId}:${tag}`}, ARRAY['mcp:read'], ${at}, ${at})`;
  await client`INSERT INTO oauth_refresh_token (token, client_id, user_id, scopes, expires_at, created_at)
    VALUES (${`r-${tag}`}, ${oauthClientId}, ${userId}, ARRAY['mcp:read'], now() + interval '30 days', ${at})`;
  await client`INSERT INTO oauth_access_token (token, client_id, user_id, reference_id, scopes, expires_at, created_at)
    VALUES (${`a-${tag}`}, ${oauthClientId}, ${userId}, ${projectId}, ARRAY['mcp:read'], now() + interval '15 minutes', ${at})`;
  await client`INSERT INTO apikey (id, key, user_id, project_id, created_at, updated_at)
    VALUES (${randomUUID()}, ${`cli-${tag}`}, ${userId}, ${projectId}, ${at}, ${at})`;
  await client`INSERT INTO apikey (id, key, user_id, job_id, project_id, created_at, updated_at)
    VALUES (${randomUUID()}, ${`trigger-${tag}`}, ${userId}, ${jobId}, ${projectId}, ${at}, ${at})`;
  await client`INSERT INTO device_authorizations (device_code_hash, user_code_hash, client_id, status, expires_at, approved_user_id, approved_at)
    VALUES (${`d-${tag}`.slice(0, 64)}, ${`u-${tag}`.slice(0, 64)}, 'supercheck-cli', 'approved', now() + interval '10 minutes', ${userId}, ${at})`;
  await client`INSERT INTO verification (id, identifier, value, expires_at, created_at)
    VALUES (${randomUUID()}, ${`reset-password:${tag}`}, ${userId}, now() + interval '1 hour', ${at}),
           (${randomUUID()}, ${`email-verification:${tag}`}, ${userId}, now() + interval '1 hour', ${at})`;
}

async function newUser(name: string) {
  const id = randomUUID();
  await client`INSERT INTO "user" (id, name, email) VALUES (${id}, ${name}, ${`${name}-${id}@example.com`})`;
  return id;
}

async function counts(userId: string) {
  const [row] = await client<Record<string, number>[]>`
    SELECT
      (SELECT count(*)::int FROM oauth_consent WHERE user_id = ${userId}) AS consents,
      (SELECT count(*)::int FROM oauth_refresh_token WHERE user_id = ${userId}) AS refresh,
      (SELECT count(*)::int FROM oauth_access_token WHERE user_id = ${userId}) AS access,
      (SELECT count(*)::int FROM apikey WHERE user_id = ${userId} AND job_id IS NULL) AS cli,
      (SELECT count(*)::int FROM apikey WHERE user_id = ${userId} AND job_id IS NOT NULL) AS trigger,
      (SELECT count(*)::int FROM device_authorizations WHERE approved_user_id = ${userId}) AS grants,
      (SELECT count(*)::int FROM verification WHERE value = ${userId} AND identifier LIKE 'reset-password:%') AS resets,
      (SELECT count(*)::int FROM verification WHERE value = ${userId} AND identifier LIKE 'email-verification:%') AS other`;
  return row;
}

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
  client = postgres(target.toString(), { max: 4, onnotice: () => {} });
  mockDatabase = drizzle(client, { schema });
  aliceId = randomUUID();
  bobId = randomUUID();
  orgId = randomUUID();
  projectId = randomUUID();
  jobId = randomUUID();
  await client`INSERT INTO "user" (id, name, email) VALUES (${aliceId}, 'Alice', ${`a-${aliceId}@example.com`}), (${bobId}, 'Bob', ${`b-${bobId}@example.com`})`;
  await client`INSERT INTO organization (id, name, slug, created_at) VALUES (${orgId}, 'Org', ${`org-${orgId}`}, now())`;
  await client`INSERT INTO projects (id, organization_id, name, slug, status) VALUES (${projectId}, ${orgId}, 'Alpha', ${`a-${projectId}`}, 'active')`;
  await client`INSERT INTO jobs (id, organization_id, project_id, name, created_by_user_id) VALUES (${jobId}, ${orgId}, ${projectId}, 'Nightly', ${aliceId})`;
  await client`INSERT INTO oauth_client (client_id, name, redirect_uris) VALUES (${oauthClientId}, 'Agent', ARRAY['http://127.0.0.1:9000/callback'])`;
}, 100000);

afterAll(async () => {
  await client?.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

describe("revokeCredentialsAfterPasswordReset", () => {
  it("ends the user's MCP, CLI, device-grant and reset credentials but keeps trigger keys, other verifications and other users", async () => {
    await seedCredentials(aliceId);
    await seedCredentials(bobId);

    await revokeCredentialsAfterPasswordReset(aliceId);

    expect(await counts(aliceId)).toEqual({ consents: 0, refresh: 0, access: 0, cli: 0, trigger: 1, grants: 0, resets: 0, other: 1 });
    expect(await counts(bobId)).toEqual({ consents: 1, refresh: 1, access: 1, cli: 1, trigger: 1, grants: 1, resets: 1, other: 1 });
  });

  it("does not fail the reset when cleanup fails: it audits, records a marker, and a later sweep finishes the job", async () => {
    const victim = randomUUID();
    await client`INSERT INTO "user" (id, name, email) VALUES (${victim}, 'Vic', ${`v-${victim}@example.com`})`;
    await seedCredentials(victim);
    // Make the cleanup transaction fail by breaking the table it deletes from first.
    await client.unsafe("ALTER TABLE oauth_access_token RENAME TO oauth_access_token_off");
    try {
      await expect(revokeCredentialsAfterPasswordResetSafely(victim)).resolves.toBeUndefined();
    } finally {
      await client.unsafe("ALTER TABLE oauth_access_token_off RENAME TO oauth_access_token");
    }
    expect(logAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ action: "password_reset_credential_revocation_failed", userId: victim, success: false }));
    expect((await counts(victim)).cli).toBe(1);

    expect(await retryPendingCredentialRevocations()).toEqual({ done: 1, failed: 0 });
    expect(await counts(victim)).toMatchObject({ consents: 0, refresh: 0, access: 0, cli: 0, trigger: 1, grants: 0 });
    // The marker is consumed, so a second sweep does nothing.
    expect(await retryPendingCredentialRevocations()).toEqual({ done: 0, failed: 0 });
    expect(await countPendingCredentialRevocations()).toBe(0);
  });
});

describe("credentials created after the reset", () => {
  // A refresh grant does not extend the old refresh token: it marks it revoked and inserts a NEW row stamped
  // with the time of the refresh, with no link back. So "created after the reset" cannot tell the owner's new
  // connection from a thief refreshing a stolen token, and the cleanup must not spare it.
  it("removes a refresh chain a thief rotated after the reset, which looks newer than the reset", async () => {
    const thief = await newUser("rotated");
    const code = `code-${randomUUID()}`;
    await client`INSERT INTO oauth_refresh_token (token, client_id, user_id, scopes, authorization_code_id, expires_at, created_at, revoked, rotated_at)
      VALUES (${`r0-${randomUUID()}`}, ${oauthClientId}, ${thief}, ARRAY['mcp:read'], ${code}, now() + interval '30 days', now() - interval '1 hour', now() + interval '1 hour', now() + interval '1 hour')`;
    const [rotated] = await client<{ id: string }[]>`
      INSERT INTO oauth_refresh_token (token, client_id, user_id, scopes, authorization_code_id, expires_at, created_at)
      VALUES (${`r1-${randomUUID()}`}, ${oauthClientId}, ${thief}, ARRAY['mcp:read'], ${code}, now() + interval '30 days', now() + interval '1 hour')
      RETURNING id`;
    await client`INSERT INTO oauth_access_token (token, client_id, user_id, reference_id, refresh_id, scopes, expires_at, created_at)
      VALUES (${`a1-${randomUUID()}`}, ${oauthClientId}, ${thief}, ${projectId}, ${rotated.id}, ARRAY['mcp:read'], now() + interval '15 minutes', now() + interval '1 hour')`;

    await revokeCredentialsAfterPasswordReset(thief);

    expect(await counts(thief)).toMatchObject({ refresh: 0, access: 0 });
  });

  it("removes everything the user has, including what was created after the reset", async () => {
    const user = await newUser("everything");
    await seedCredentials(user, -3600);
    await seedCredentials(user, 3600);

    await revokeCredentialsAfterPasswordReset(user);

    // Only the trigger keys (kept by design) and unrelated verifications remain.
    expect(await counts(user)).toEqual({ consents: 0, refresh: 0, access: 0, cli: 0, trigger: 2, grants: 0, resets: 0, other: 2 });
  });

  it("is also what a later retry of a failed revocation does: an app reconnected meanwhile is revoked too", async () => {
    const user = await newUser("retry");
    await seedCredentials(user, -3600);
    await client.unsafe("ALTER TABLE oauth_access_token RENAME TO oauth_access_token_off");
    try {
      await revokeCredentialsAfterPasswordResetSafely(user);
    } finally {
      await client.unsafe("ALTER TABLE oauth_access_token_off RENAME TO oauth_access_token");
    }
    await seedCredentials(user, 3600); // reconnected before the hourly sweep ran

    expect(await retryPendingCredentialRevocations()).toEqual({ done: 1, failed: 0 });
    expect(await counts(user)).toMatchObject({ consents: 0, refresh: 0, access: 0, cli: 0, grants: 0 });
  });
});

describe("pending revocation markers", () => {
  const withBrokenTable = async (run: () => Promise<void>) => {
    await client.unsafe("ALTER TABLE oauth_access_token RENAME TO oauth_access_token_off");
    try {
      await run();
    } finally {
      await client.unsafe("ALTER TABLE oauth_access_token_off RENAME TO oauth_access_token");
    }
  };

  it("report a retry that fails again and stay until it succeeds", async () => {
    const user = await newUser("stuck");
    await seedCredentials(user, -3600);
    await withBrokenTable(async () => {
      await revokeCredentialsAfterPasswordResetSafely(user);
      expect(await retryPendingCredentialRevocations()).toEqual({ done: 0, failed: 1 });
    });
    expect(await countPendingCredentialRevocations()).toBe(1);

    expect(await retryPendingCredentialRevocations()).toEqual({ done: 1, failed: 0 });
    expect(await countPendingCredentialRevocations()).toBe(0);
  });

  it("are retried even after their expiry date has passed", async () => {
    const user = await newUser("overdue");
    await seedCredentials(user, -3600);
    await withBrokenTable(() => revokeCredentialsAfterPasswordResetSafely(user));
    // The old behaviour ignored a marker after 7 days, leaving a stolen credential alive and the sweep green.
    await client`UPDATE verification SET expires_at = now() - interval '30 days' WHERE identifier = ${`pending-credential-revocation:${user}`}`;

    expect(await retryPendingCredentialRevocations()).toEqual({ done: 1, failed: 0 });
    expect(await counts(user)).toMatchObject({ consents: 0, refresh: 0, access: 0, cli: 0, grants: 0 });
  });

  it("ends trusted devices and pending second-factor challenges, keeping other verifications", async () => {
    const user = await newUser("two-factor");
    await client`INSERT INTO verification (id, identifier, value, expires_at, created_at) VALUES
      (${randomUUID()}, ${`trust-device-${randomUUID()}`}, ${user}, now() + interval '1 day', now()),
      (${randomUUID()}, ${`2fa-${randomUUID()}`}, ${user}, now() + interval '10 minutes', now()),
      (${randomUUID()}, ${`email-verification:${randomUUID()}`}, ${user}, now() + interval '1 hour', now())`;
    await revokeCredentialsAfterPasswordReset(user);
    const left = await client<{ identifier: string }[]>`SELECT identifier FROM verification WHERE value = ${user}`;
    expect(left.map((row) => row.identifier.split(":")[0])).toEqual(["email-verification"]);
  });
});
