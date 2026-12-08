/** @jest-environment node */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { v7 as uuidv7 } from "uuid";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { decodeJwt } from "jose";
import { NextRequest } from "next/server";
import * as schema from "@/db/schema";

// Same server config as utils/auth.ts, which binds the real database at import time.
const BASE = "http://localhost:3000";
const SECRET = "chatgpt-oauth-db-spec-secret-0123456789abcdef";
process.env.BETTER_AUTH_URL = BASE;
process.env.APP_URL = BASE;
process.env.MCP_SERVER_ENABLED = "true";

let mockDatabase: ReturnType<typeof drizzle<typeof schema>>;
let mockAuth: ReturnType<typeof buildAuth>;
let mockCookie = "";
jest.mock("@/utils/db", () => ({
  get db() {
    return mockDatabase;
  },
}));
jest.mock("@/utils/auth", () => ({
  get auth() {
    return mockAuth;
  },
}));
jest.mock("next/headers", () => ({
  headers: async () => new Headers({ cookie: mockCookie, origin: BASE }),
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

import { createMcpAuthPlugins } from "./auth-plugins";
import { resolveConsentProject } from "./connect-project";
import { MCP_PROJECT_CLAIM } from "./config";
import { POST as consentRoute } from "@/app/api/oauth/mcp/consent/route";

const execFileAsync = promisify(execFile);
const dbName = `chatgpt_oauth_${randomUUID().replaceAll("-", "")}`;
let maintenance: ReturnType<typeof postgres>;
let sql: ReturnType<typeof postgres>;

const RESOURCE = `${BASE}/api/mcp`;
const CLIENT_ID = "https://chatgpt.com/oauth/3wvx0ey5RvBy/client.json";
const REDIRECT = "https://chatgpt.com/connector/oauth/3wvx0ey5RvBy";

/** ChatGPT's published Client ID Metadata Document. */
const chatgptDocument = {
  client_id: CLIENT_ID,
  client_name: "ChatGPT",
  client_uri: "https://chatgpt.com/",
  redirect_uris: [REDIRECT],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  token_endpoint_auth_signing_alg: "RS256",
  jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};

const fetchCalls: string[] = [];
/** Serves one document at the client.json URL; everything else is a 404. */
const serve = (document: Record<string, unknown>) => async (input: string | URL | Request) => {
  const url = input instanceof Request ? input.url : String(input);
  fetchCalls.push(url);
  if (url !== CLIENT_ID) return new Response("not found", { status: 404 });
  return new Response(JSON.stringify(document), { status: 200, headers: { "content-type": "application/json" } });
};

function buildAuth(document: Record<string, unknown> = chatgptDocument) {
  return betterAuth({
    secret: SECRET,
    baseURL: BASE,
    database: drizzleAdapter(mockDatabase, {
      provider: "pg",
      schema: { ...schema.authSchema, ...schema.oauthSchema, organization: schema.organization, member: schema.member, invitation: schema.invitation },
    }),
    emailAndPassword: { enabled: true },
    advanced: { database: { generateId: () => uuidv7() } },
    rateLimit: { enabled: false },
    plugins: createMcpAuthPlugins({
      resource: RESOURCE,
      dynamicRegistration: false,
      resolveProjectReference: resolveConsentProject,
      fetchClientMetadataResource: serve(document) as never,
    }),
  });
}

const send = (route: string, init: RequestInit = {}) =>
  mockAuth.handler(new Request(`${BASE}${route}`, { redirect: "manual", ...init, headers: { origin: BASE, cookie: mockCookie, ...(init.headers as object) } }));

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};

/** GET /oauth2/authorize exactly as ChatGPT sends it: no resource parameter. */
async function authorize(challenge: string, scope = "mcp:read offline_access") {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    scope,
    state: "chatgpt-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  expect(query.has("resource")).toBe(false);
  return send(`/api/auth/oauth2/authorize?${query}`);
}

/** The connect screen's POST, through the real route handler. */
async function consent(oauthQuery: string, projectId: string) {
  return consentRoute(
    new NextRequest(`${BASE}/api/oauth/mcp/consent`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie: mockCookie },
      body: JSON.stringify({ accept: true, projectId, scopes: ["mcp:read"], oauth_query: oauthQuery }),
    }),
  );
}

/** Token request as ChatGPT sends it once it picks "none": form body, no assertion, no secret. */
const token = (params: Record<string, string>) =>
  send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });

let userId: string;
let projectId: string;

/** authorize -> consent -> code for a fresh PKCE pair. */
async function approve(scope?: string) {
  const { verifier, challenge } = pkce();
  const authorizeResponse = await authorize(challenge, scope);
  expect([authorizeResponse.status, authorizeResponse.headers.get("location")]).toEqual([302, expect.stringContaining("/oauth/consent")]);
  const consentUrl = new URL(authorizeResponse.headers.get("location") ?? "", BASE);
  expect(consentUrl.pathname).toBe("/oauth/consent");
  const approved = await consent(consentUrl.search.slice(1), projectId);
  expect(approved.status).toBe(200);
  const { url } = (await approved.json()) as { url: string };
  const callback = new URL(url);
  expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT);
  expect(callback.searchParams.get("state")).toBe("chatgpt-state");
  return { verifier, code: callback.searchParams.get("code") as string };
}

const exchange = ({ verifier, code }: { verifier: string; code: string }) =>
  token({ grant_type: "authorization_code", code, client_id: CLIENT_ID, redirect_uri: REDIRECT, code_verifier: verifier });

const storedClient = async () => (await sql`SELECT token_endpoint_auth_method AS method, jwks_uri, jwks FROM oauth_client WHERE client_id = ${CLIENT_ID}`)[0];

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
    timeout: 90_000,
  });
  sql = postgres(target.toString(), { max: 10, onnotice: () => {} });
  mockDatabase = drizzle(sql, { schema });
  mockAuth = buildAuth();

  // A signed-in user who owns an organization with one project.
  const email = `${randomUUID()}@example.com`;
  const password = "Chatgpt-Spec-Passw0rd-1";
  const json = { "content-type": "application/json" };
  const signUp = await send("/api/auth/sign-up/email", { method: "POST", headers: json, body: JSON.stringify({ email, password, name: "Ada" }) });
  expect(signUp.status).toBe(200);
  const signIn = await send("/api/auth/sign-in/email", { method: "POST", headers: json, body: JSON.stringify({ email, password }) });
  mockCookie = signIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  userId = ((await signIn.json()) as { user: { id: string } }).user.id;
  const orgId = randomUUID();
  projectId = randomUUID();
  await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${orgId}, 'Org', ${`org-${orgId}`}, now())`;
  await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${randomUUID()}, ${orgId}, ${userId}, 'org_owner', now())`;
  await sql`INSERT INTO projects (id, organization_id, name, slug, is_default, status) VALUES (${projectId}, ${orgId}, 'Alpha', ${`a-${projectId}`}, true, 'active')`;
}, 120_000);

afterAll(async () => {
  if (sql) await sql.end({ timeout: 5 });
  if (maintenance) {
    await maintenance.unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await maintenance.end({ timeout: 5 });
  }
});

beforeEach(async () => {
  fetchCalls.length = 0;
  await sql`DELETE FROM oauth_access_token`;
  await sql`DELETE FROM oauth_refresh_token`;
  await sql`DELETE FROM oauth_consent`;
  await sql`DELETE FROM verification WHERE identifier NOT LIKE '%@%' AND expires_at < now()`;
  await sql`DELETE FROM oauth_client WHERE client_id = ${CLIENT_ID}`;
  mockAuth = buildAuth(); // A fresh instance has an empty metadata cache, like a restarted pod.
});

describe("ChatGPT connecting to the MCP OAuth server", () => {
  it("completes authorize, consent, token and refresh as a public client", async () => {
    const grant = await approve();
    const exchanged = await exchange(grant);
    const body = (await exchanged.json()) as { access_token?: string; refresh_token?: string; error?: string };
    expect({ status: exchanged.status, error: body.error }).toEqual({ status: 200, error: undefined });
    expect(body.access_token).toBeTruthy();
    expect(body.refresh_token).toBeTruthy();

    // No resource was sent, yet the token is bound to the MCP server and names the chosen project.
    const claims = decodeJwt(body.access_token as string);
    expect(claims.aud).toEqual(RESOURCE);
    expect(claims[MCP_PROJECT_CLAIM]).toBe(projectId);
    expect(claims.sub).toBe(userId);
    expect(String(claims.scope).split(" ")).toContain("mcp:read");

    const refreshed = await token({ grant_type: "refresh_token", refresh_token: body.refresh_token as string, client_id: CLIENT_ID });
    const refreshedBody = (await refreshed.json()) as { access_token?: string; refresh_token?: string; error?: string };
    expect({ status: refreshed.status, error: refreshedBody.error }).toEqual({ status: 200, error: undefined });
    expect(decodeJwt(refreshedBody.access_token as string)[MCP_PROJECT_CLAIM]).toBe(projectId);

    const row = await storedClient();
    expect(row).toMatchObject({ method: "none", jwks_uri: null, jwks: null });
    expect(fetchCalls.every((url) => url === CLIENT_ID)).toBe(true);
  });

  it("issues a refresh token even when the client does not ask for offline_access, as ChatGPT does not", async () => {
    const exchanged = await exchange(await approve("mcp:read"));
    const body = (await exchanged.json()) as { access_token?: string; refresh_token?: string };
    expect(exchanged.status).toBe(200);
    expect(body.access_token).toBeTruthy();
    expect(body.refresh_token).toBeTruthy();
  });

  it("is refused with invalid_client when the document does not list none (the bug the rewrite fixes)", async () => {
    mockAuth = buildAuth({ ...chatgptDocument, token_endpoint_auth_methods_supported: ["private_key_jwt"] });
    const exchanged = await exchange(await approve());
    expect(await exchanged.clone().json()).toMatchObject({
      error: "invalid_client",
      error_description: "client registered for private_key_jwt cannot use none",
    });
    expect((await storedClient()).method).toBe("private_key_jwt");
  });

  describe("a client row already stored as private_key_jwt", () => {
    const seedStale = () => sql`INSERT INTO oauth_client
      (client_id, client_discovery_id, name, uri, redirect_uris, grant_types, response_types, scopes, token_endpoint_auth_method, jwks_uri, created_at, updated_at)
      VALUES (${CLIENT_ID}, 'cimd', 'ChatGPT', 'https://chatgpt.com/', ARRAY[${REDIRECT}], ARRAY['authorization_code','refresh_token'], ARRAY['code'],
        ARRAY['mcp:read','mcp:incidents:write','mcp:sre','offline_access'], 'private_key_jwt', 'https://chatgpt.com/oauth/jwks.json', now(), now())`;

    it("is corrected by the first request after a restart, when no metadata is cached", async () => {
      await seedStale();
      const exchanged = await exchange(await approve());
      expect(exchanged.status).toBe(200);
      // The rewritten document carries no jwks_uri, and the update does not clear the old one; it is unused for "none".
      expect((await storedClient()).method).toBe("none");
      expect(fetchCalls).toContain(CLIENT_ID);
    });

    it("stays wrong while this process holds a fresh cache entry, and is corrected once it expires (60 minutes)", async () => {
      expect((await exchange(await approve())).status).toBe(200); // Populates this process's cache.
      await sql`UPDATE oauth_client SET token_endpoint_auth_method = 'private_key_jwt', jwks_uri = 'https://chatgpt.com/oauth/jwks.json' WHERE client_id = ${CLIENT_ID}`;
      fetchCalls.length = 0;

      const cached = await exchange(await approve());
      expect(await cached.clone().json()).toMatchObject({ error: "invalid_client" });
      expect(fetchCalls).toEqual([]); // The cache answered; the document was not fetched again.
      expect((await storedClient()).method).toBe("private_key_jwt");

      const realNow = Date.now.bind(Date);
      const clock = jest.spyOn(Date, "now").mockImplementation(() => realNow() + 61 * 60_000);
      try {
        const expired = await exchange(await approve());
        expect(expired.status).toBe(200);
      } finally {
        clock.mockRestore();
      }
      expect(fetchCalls).toContain(CLIENT_ID);
      expect((await storedClient()).method).toBe("none");
    });
  });
});
