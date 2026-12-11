/** @jest-environment node */
jest.mock("@/utils/auth", () => ({ auth: {} }));
const mockLimit = jest.fn();
const mockIP = jest.fn();
jest.mock("@/lib/api-key-rate-limiter", () => ({ apiKeyRateLimiter: { checkAndIncrement: (...args: unknown[]) => mockLimit(...args) } }));
jest.mock("@/lib/session-security", () => ({ getClientIP: (...args: unknown[]) => mockIP(...args) }));
const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("better-auth/next-js", () => ({ toNextJsHandler: () => ({ GET: (...args: unknown[]) => mockGet(...args), POST: (...args: unknown[]) => mockPost(...args) }) }));
const mockImpersonated = jest.fn();
const mockSession = jest.fn();
jest.mock("@/lib/rbac/middleware", () => ({ isImpersonatedSession: (...args: unknown[]) => mockImpersonated(...args) }));
jest.mock("@/lib/session-cache", () => ({ getCachedAuthSession: (...args: unknown[]) => mockSession(...args) }));
import { GET, POST } from "./route";
import { admin, organization } from "better-auth/plugins";
import { apiKey } from "@better-auth/api-key";
import { createMcpAuthPlugins } from "@/lib/mcp/auth-plugins";

describe("generic authentication organization safeguards", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockLimit.mockResolvedValue({ allowed: true });
    mockIP.mockReturnValue("192.0.2.5");
    mockSession.mockResolvedValue(null);
    mockImpersonated.mockResolvedValue(false);
    mockGet.mockResolvedValue(new Response("ok"));
    mockPost.mockResolvedValue(new Response("ok"));
  });
  // Enumerate the installed plugin, so upgrades cannot silently add a write bypass.
  const pluginRoutes = Object.values(organization().endpoints).filter(endpoint => endpoint.path);
  it.each(pluginRoutes.map(endpoint => [endpoint.path]))("enforces app policy for installed route %s", async path => {
    for (const [method, handler] of [["GET", GET], ["POST", POST]] as const) {
      const response = await handler(new Request(`https://app.supercheck.io/api/auth${path}/`, { method }));
      const allowed = path === "/organization/list" && method === "GET";
      expect(response.status).toBe(allowed ? 200 : 403);
    }
    expect(mockPost).not.toHaveBeenCalled();
  });
  it("denies a doubled-slash organization write", async () => {
    expect((await POST(new Request("https://app.supercheck.io/api/auth//organization/create", { method: "POST" }))).status).toBe(403);
    expect(mockPost).not.toHaveBeenCalled();
  });
  it.each(["future-write", "%69nvite-member", "update/member", "list"])("denies unknown, encoded and non-read organization requests: %s", async endpoint => {
    expect((await POST(new Request(`https://app.supercheck.io/api/auth/organization/${endpoint}`, { method: "POST" }))).status).toBe(403);
    expect(mockPost).not.toHaveBeenCalled();
  });
  // The api-key plugin can mint keys with any prefix, no RBAC and no audit; only the app's own routes may create them.
  const apiKeyRoutes = Object.values(apiKey().endpoints).filter((endpoint) => (endpoint as { path?: string }).path).map((endpoint) => (endpoint as { path: string }).path);
  it("covers the installed api-key plugin (guards against an empty enumeration)", () => {
    expect(apiKeyRoutes).toEqual(expect.arrayContaining(["/api-key/create"]));
  });
  it.each(apiKeyRoutes.map((path) => [path]))("denies installed api-key route %s for every method", async (path) => {
    for (const [method, handler] of [["GET", GET], ["POST", POST]] as const) {
      expect((await handler(new Request(`https://app.supercheck.io/api/auth${path}`, { method }))).status).toBe(403);
    }
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });
  it.each(["/api-key/create", "/api-key/%63reate", "/api-key/create/", "/api-key", "/api-key/anything-new"])("denies encoded, trailing-slash and unknown api-key paths: %s", async (path) => {
    expect((await POST(new Request(`https://app.supercheck.io/api/auth${path}`, { method: "POST" }))).status).toBe(403);
    expect(mockPost).not.toHaveBeenCalled();
  });
  // The admin plugin bypasses the app's last-admin guard and audit log; enumerate it so upgrades cannot add a route.
  const adminRoutes = Object.values(admin().endpoints).map((endpoint) => (endpoint as { path?: string }).path).filter((path): path is string => !!path);
  it("covers the installed admin plugin (guards against an empty enumeration)", () => {
    expect(adminRoutes).toEqual(expect.arrayContaining(["/admin/set-role", "/admin/impersonate-user", "/admin/stop-impersonating"]));
  });
  it.each(adminRoutes.filter((path) => path !== "/admin/stop-impersonating").map((path) => [path]))("denies installed admin route %s for every method", async (path) => {
    for (const [method, handler] of [["GET", GET], ["POST", POST]] as const) {
      expect((await handler(new Request(`https://app.supercheck.io/api/auth${path}`, { method }))).status).toBe(403);
    }
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });
  it.each(["/admin/set-role/", "//admin/set-role", "/admin/%73et-role", "/admin", "/admin/future-endpoint", "/ADMIN/set-role"])("denies encoded, trailing-slash and unknown admin paths: %s", async (path) => {
    expect((await POST(new Request(`https://app.supercheck.io/api/auth${path}`, { method: "POST" }))).status).toBe(403);
    expect(mockPost).not.toHaveBeenCalled();
  });
  it("still lets an admin leave an impersonation", async () => {
    expect((await POST(new Request("https://app.supercheck.io/api/auth/admin/stop-impersonating", { method: "POST" }))).status).toBe(200);
  });
  describe("account endpoints while impersonating", () => {
    const accountPaths = ["change-password", "change-email", "delete-user", "set-password", "list-sessions", "revoke-session", "revoke-sessions", "revoke-other-sessions", "two-factor/enable", "link-social", "get-access-token", "account-info", "refresh-token", "update-user", "delete-user/callback", "future-endpoint", "/change-password", "sign-in/email"];
    beforeEach(() => {
      mockSession.mockResolvedValue({ user: { id: "u1" } });
      mockImpersonated.mockResolvedValue(true);
    });
    it.each(accountPaths)("refuses %s with 403 impersonation_not_allowed", async (endpoint) => {
      const url = `https://app.supercheck.io/api/auth/${endpoint}`;
      for (const response of [await POST(new Request(url, { method: "POST" })), await GET(new Request(url))]) {
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: "impersonation_not_allowed" });
      }
      expect(mockPost).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    });
    it.each(accountPaths)("lets %s through for a normal session", async (endpoint) => {
      mockImpersonated.mockResolvedValue(false);
      expect((await POST(new Request(`https://app.supercheck.io/api/auth/${endpoint}`, { method: "POST" }))).status).toBe(200);
    });
    it("leaves anonymous callers to Better Auth", async () => {
      mockSession.mockResolvedValue(null);
      expect((await POST(new Request("https://app.supercheck.io/api/auth/change-password", { method: "POST" }))).status).toBe(200);
      expect(mockImpersonated).not.toHaveBeenCalled();
    });
    it.each(["get-session", "sign-out", "admin/stop-impersonating"])("allows %s without any session lookup", async (endpoint) => {
      expect((await POST(new Request(`https://app.supercheck.io/api/auth/${endpoint}`, { method: "POST" }))).status).toBe(200);
      expect(mockSession).not.toHaveBeenCalled();
      expect(mockImpersonated).not.toHaveBeenCalled();
    });
  });

  it("does not block unrelated routes that merely contain the text", async () => {
    expect((await POST(new Request("https://app.supercheck.io/api/auth/verify-key-not-a-plugin-route", { method: "POST" }))).status).toBe(200);
  });
  it.each(["sign-in/email", "sign-up/email", "sign-out", "get-session"])("preserves %s", async endpoint => {
    const request = new Request(`https://app.supercheck.io/api/auth/${endpoint}`);
    expect((await GET(request)).status).toBe(200);
    expect((await POST(request)).status).toBe(200);
    expect(mockGet).toHaveBeenCalledWith(request);
    expect(mockPost).toHaveBeenCalledWith(request);
  });

  // The guard only applies while the MCP server is on; with it off the plugins are not registered.
  const originalFlag = process.env.MCP_SERVER_ENABLED;
  beforeAll(() => { process.env.MCP_SERVER_ENABLED = "true"; });
  afterAll(() => { if (originalFlag === undefined) delete process.env.MCP_SERVER_ENABLED; else process.env.MCP_SERVER_ENABLED = originalFlag; });

  // The OAuth provider and JWT plugins add dozens of routes. Only what MCP clients need is reachable over
  // HTTP; enumerating the installed plugins means a new route in a future release is denied by default.
  type Endpoint = { path?: string; options?: { method?: string | string[] } };
  const mcpRoutes = createMcpAuthPlugins({
    resource: "https://app.example.com/api/mcp",
    dynamicRegistration: true,
    resolveProjectReference: async () => undefined,
  }).flatMap((plugin) =>
    Object.values(((plugin as { endpoints?: unknown }).endpoints ?? {}) as Record<string, Endpoint>)
      .filter((endpoint) => endpoint.path)
      .flatMap((endpoint) =>
        [endpoint.options?.method ?? "GET"].flat().filter((m) => m !== "*").map((method) => [method, endpoint.path as string] as const),
      ),
  );
  // Reachable over HTTP: the OAuth flow itself, plus discovery documents and the signing keys.
  const reachable = new Set([
    "GET /oauth2/authorize", "POST /oauth2/authorize", "POST /oauth2/token", "POST /oauth2/register",
    "POST /oauth2/revoke", "GET /jwks", "GET /.well-known/oauth-authorization-server",
    "GET /.well-known/openid-configuration", "GET /.well-known/oauth-protected-resource",
  ]);
  it("covers the installed OAuth and JWT plugins (guards against an empty enumeration)", () => {
    expect(mcpRoutes.length).toBeGreaterThan(25);
    expect(mcpRoutes).toEqual(expect.arrayContaining([["POST", "/oauth2/token"], ["POST", "/oauth2/consent"], ["GET", "/token"]]));
  });
  it.each(mcpRoutes.map(([method, path]) => [method, path]))("%s %s is exposed only if an MCP client needs it", async (method, path) => {
    const url = path.replace(/:[a-z_]+/g, "x");
    const handler = method === "GET" ? GET : POST;
    const response = await handler(new Request(`https://app.supercheck.io/api/auth${url}`, { method }));
    expect(response.status).toBe(reachable.has(`${method} ${path}`) ? 200 : 403);
  });
  it.each(["/oauth2/%64elete-consent", "/oauth2/delete-consent/", "/oauth2/anything-new", "/admin/oauth2/anything-new", "/oauth2"])("denies encoded, trailing-slash and unknown OAuth paths: %s", async (path) => {
    expect((await POST(new Request(`https://app.supercheck.io/api/auth${path}`, { method: "POST" }))).status).toBe(403);
    expect((await GET(new Request(`https://app.supercheck.io/api/auth${path}`))).status).toBe(403);
  });
  it("does not allow a method the endpoint was not allowlisted for", async () => {
    expect((await GET(new Request("https://app.supercheck.io/api/auth/oauth2/token"))).status).toBe(403);
    expect((await POST(new Request("https://app.supercheck.io/api/auth/oauth2/register", { method: "POST" }))).status).toBe(200);
  });

  it("denies sub-routes of the session-JWT endpoint, not just its exact path", async () => {
    for (const path of ["/token", "/token/refresh", "/token/anything-new"]) {
      expect((await GET(new Request(`https://app.supercheck.io/api/auth${path}`))).status).toBe(403);
    }
  });

  it("leaves the OAuth paths to Better Auth, which answers 404, while the MCP server is off", async () => {
    process.env.MCP_SERVER_ENABLED = "false";
    try {
      mockPost.mockClear();
      expect((await POST(new Request("https://app.supercheck.io/api/auth/oauth2/create-client", { method: "POST" }))).status).toBe(200);
      expect(mockPost).toHaveBeenCalledTimes(1);
    } finally {
      process.env.MCP_SERVER_ENABLED = "true";
    }
  });

  it("advertises only reachable endpoints in Better Auth's own metadata document", async () => {
    mockGet.mockResolvedValue(
      Response.json({
        issuer: "https://app.supercheck.io/api/auth",
        token_endpoint: "https://app.supercheck.io/api/auth/oauth2/token",
        introspection_endpoint: "https://app.supercheck.io/api/auth/oauth2/introspect",
        introspection_endpoint_auth_methods_supported: ["private_key_jwt"],
      }),
    );
    const body = await (await GET(new Request("https://app.supercheck.io/api/auth/.well-known/oauth-authorization-server"))).json();
    expect(body.token_endpoint).toBeDefined();
    expect(body).not.toHaveProperty("introspection_endpoint");
    expect(body).not.toHaveProperty("introspection_endpoint_auth_methods_supported");
  });

  it("rejects a malformed percent-encoded path with 400 instead of throwing", async () => {
    for (const handler of [GET, POST]) {
      const response = await handler(new Request("https://app.supercheck.io/api/auth/sign-in/%E0%A4%A", { method: handler === GET ? "GET" : "POST" }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "Invalid request path" });
    }
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockPost).not.toHaveBeenCalled();
  });
});

it("does not reach the provider after the shared OAuth rate limit is exhausted", async () => {
  process.env.MCP_SERVER_ENABLED = "true";
  mockPost.mockClear();
  mockLimit.mockResolvedValueOnce({ allowed: false, retryAfter: 10 });
  try {
    const response = await POST(new Request("https://app.example.com/api/auth/oauth2/token", { method: "POST" }));
    expect(response.status).toBe(429);
    expect(mockPost).not.toHaveBeenCalled();
  } finally {
    delete process.env.MCP_SERVER_ENABLED;
  }
});

describe("client session check for suspended accounts", () => {
  const getSession = () => GET(new Request("https://app.supercheck.io/api/auth/get-session"));
  it.each([
    ["an active permanent ban", { banned: true, banExpires: null }, null],
    ["an active temporary ban", { banned: true, banExpires: new Date(Date.now() + 60_000).toISOString() }, null],
  ])("reads as signed out with %s", async (_, ban, expected) => {
    mockGet.mockResolvedValueOnce(Response.json({ session: { id: "s" }, user: { id: "u", ...ban } }));
    expect(await (await getSession()).json()).toBe(expected);
  });
  it("keeps the session once a temporary ban has expired", async () => {
    const body = { session: { id: "s" }, user: { id: "u", banned: true, banExpires: new Date(Date.now() - 60_000).toISOString() } };
    mockGet.mockResolvedValueOnce(Response.json(body));
    expect(await (await getSession()).json()).toEqual(body);
  });
});
