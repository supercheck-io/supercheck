import { NextRequest } from "next/server";

describe("proxy custom domain routing", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = {
      ...originalEnv,
      SELF_HOSTED: "true",
      APP_URL: "https://app.supercheck.dev",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("rewrites suffix-overlap hostnames as custom domains", async () => {
    process.env.STATUS_PAGE_DOMAIN = "example.com";

    const { proxy } = await import("./proxy");
    const request = new NextRequest("https://myexample.com/", {
      headers: {
        host: "myexample.com",
        "x-forwarded-host": "myexample.com",
      },
    });

    const response = proxy(request);

    expect(response.headers.get("x-middleware-rewrite")).toContain(
      "/status/custom-domain/myexample.com"
    );
  });

  it("refuses a NUL character in an API query, which Postgres cannot store", async () => {
    const { proxy } = await import("./proxy");
    const send = (path: string) => proxy(new NextRequest(`https://app.supercheck.dev${path}`, { headers: { host: "app.supercheck.dev", origin: "https://app.supercheck.dev" } }));

    const refused = send("/api/tests?search=a%00b");
    expect(refused.status).toBe(400);
    // Without it a browser client on an allowed origin sees a CORS failure instead of the reason.
    expect(refused.headers.get("Access-Control-Allow-Origin")).toBe("https://app.supercheck.dev");
    expect(send("/api/tests?search=a%2500b").status).toBe(200);
    expect(send("/login?next=%00").status).toBe(200);
  });

  it("does not treat the reserved status page namespace as a custom domain", async () => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";

    const { proxy } = await import("./proxy");
    const request = new NextRequest("https://f134b5f9f2b048069deaf7cfb924a0b3.supercheck.example.com/", {
      headers: {
        host: "f134b5f9f2b048069deaf7cfb924a0b3.supercheck.example.com",
        "x-forwarded-host": "f134b5f9f2b048069deaf7cfb924a0b3.supercheck.example.com",
      },
    });

    const response = proxy(request);

    expect(response.headers.get("x-middleware-rewrite")).toContain(
      "/status/f134b5f9f2b048069deaf7cfb924a0b3"
    );
  });

  it.each(["www", "staging", "login"])("answers 404 for the non-status-page subdomain %s instead of serving the app", async (label) => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    for (const path of ["/", "/sign-in", "/api/auth/get-session"]) {
      const request = new NextRequest(`https://${label}.supercheck.example.com${path}`, { headers: { host: `${label}.supercheck.example.com` } });
      const response = proxy(request);
      expect(response.status).toBe(404);
      expect(response.headers.get("x-middleware-rewrite")).toBeNull();
    }
  });

  it("opens a chosen address as a status page, and never as the app", async () => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const host = "harbor-goods.supercheck.example.com";
    for (const [path, route] of [["/", "/status/harbor-goods"], ["/incidents/1", "/status/harbor-goods/incidents/1"], ["/sign-in", "/status/harbor-goods/sign-in"]]) {
      const response = proxy(new NextRequest(`https://${host}${path}`, { headers: { host } }));
      expect(new URL(response.headers.get("x-middleware-rewrite")!).pathname).toBe(route);
    }
  });

  it.each(["my_shop", "ab", "-shop", "a.b", "a".repeat(41), "xn--80ak6aa92e"])("does not look up %s, which cannot be an address", async (label) => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const host = `${label}.supercheck.example.com`;
    expect(proxy(new NextRequest("https://app.supercheck.dev/", { headers: { host } })).status).toBe(404);
  });

  it("treats a trailing-dot host like the plain name", async () => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const response = proxy(new NextRequest("https://staging.supercheck.example.com./api/auth/get-session", { headers: { host: "staging.supercheck.example.com." } }));
    expect(response.status).toBe(404);
  });

  it.each([
    ["f134b5f9f2b048069deaf7cfb924a0b3.supercheck.example.com"],
    ["harbor-goods.supercheck.example.com"],
    ["status.customer.com"],
  ])("on status host %s serves only the public status page API", async (host) => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const call = (path: string) => {
      const response = proxy(new NextRequest(`https://${host}${path}`, { headers: { host } }));
      // "served" = passed straight to the API route, not rewritten under /status/...
      return response.status === 404 ? 404 : response.headers.get("x-middleware-rewrite") ? "rewritten" : "served";
    };
    expect(call("/api/auth/get-session")).toBe(404);
    expect(call("/api/auth/sign-in/email")).toBe(404);
    expect(call("/api/auth/sign-in/email.js")).toBe(404);
    expect(call("/api/projects")).toBe(404);
    expect(call("/api/status-pages/f134b5f9f2b048069deaf7cfb924a0b3/rss")).toBe("served");
    expect(call("/api/status-pages/f134b5f9f2b048069deaf7cfb924a0b3/ical")).toBe("served");
    expect(call("/api/status-pages/unsubscribe/tok")).toBe("served");
    expect(call("/api/assets/status-pages/abc/logo.png")).toBe("served");
    expect(call("/api/status-pages/f134b5f9f2b048069deaf7cfb924a0b3")).toBe(404);
  });

  it("runs the proxy for /api paths that end in a file extension", async () => {
    const { config } = await import("./proxy");
    expect(config.matcher).toContain("/api/:path*");
  });

  it("still serves the main app when its host sits under the status page domain", async () => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.dev";
    const { proxy } = await import("./proxy");
    const response = proxy(new NextRequest("https://app.supercheck.dev/sign-in", { headers: { host: "app.supercheck.dev" } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("does not treat custom domains that merely start with localhost as the app", async () => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const request = new NextRequest("https://localhost-status.example.com/", { headers: { host: "localhost-status.example.com" } });
    expect(proxy(request).headers.get("x-middleware-rewrite")).toContain("/status/custom-domain/localhost-status.example.com");
  });

  it("keeps a custom domain on its own page when the path names a longer hostname", async () => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const own = new NextRequest("https://status.acme.com/status/custom-domain/status.acme.com/incidents/x", { headers: { host: "status.acme.com" } });
    expect(proxy(own).headers.get("x-middleware-rewrite")).toBeNull();
    const other = new NextRequest("https://status.acme.com/status/custom-domain/status.acme.com.evil.io", { headers: { host: "status.acme.com" } });
    expect(proxy(other).headers.get("x-middleware-rewrite")).toContain("/status/custom-domain/status.acme.com/status/custom-domain/status.acme.com.evil.io");
  });

  it("uses the first entry of a comma-separated x-forwarded-host", async () => {
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const request = new NextRequest("https://status.acme.com/", { headers: { host: "internal", "x-forwarded-host": "status.acme.com, proxy.internal" } });
    expect(proxy(request).headers.get("x-middleware-rewrite")).toContain("/status/custom-domain/status.acme.com");
  });

  it("falls back to NEXT_PUBLIC_APP_URL for the main app hostname", async () => {
    delete process.env.APP_URL;
    process.env.NEXT_PUBLIC_APP_URL = "https://console.acme.com";
    process.env.STATUS_PAGE_DOMAIN = "supercheck.example.com";
    const { proxy } = await import("./proxy");
    const request = new NextRequest("https://console.acme.com/", { headers: { host: "console.acme.com" } });
    expect(proxy(request).headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("does not treat IPv4 hosts as custom domains", async () => {
    process.env.STATUS_PAGE_DOMAIN = "example.com";

    const { proxy } = await import("./proxy");
    const request = new NextRequest("https://203.0.113.10/", {
      headers: {
        host: "203.0.113.10",
        "x-forwarded-host": "203.0.113.10",
      },
    });

    const response = proxy(request);

    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  });

  it("does not treat single-label hosts as custom domains", async () => {
    process.env.STATUS_PAGE_DOMAIN = "example.com";

    const { proxy } = await import("./proxy");
    const request = new NextRequest("https://preview/", {
      headers: {
        host: "preview",
        "x-forwarded-host": "preview",
      },
    });

    const response = proxy(request);

    expect(response.headers.get("x-middleware-rewrite")).toBeNull();
  });
});

describe("proxy CORS for the MCP endpoint", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    jest.resetModules();
    process.env = {
      ...originalEnv,
      SELF_HOSTED: "true",
      APP_URL: "https://app.example.com",
      BETTER_AUTH_URL: "https://app.example.com",
      CORS_ALLOWED_ORIGINS: "https://shared.example.com",
      MCP_ALLOWED_ORIGINS: "https://inspector.example.com",
    };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  const preflight = async (path: string, origin: string) => {
    const { proxy } = await import("./proxy");
    return proxy(
      new NextRequest(`https://app.example.com${path}`, {
        method: "OPTIONS",
        headers: { origin, host: "app.example.com" },
      }),
    );
  };

  it.each(["https://app.example.com", "https://inspector.example.com"])(
    "advertises %s for /api/mcp",
    async (origin) => {
      const response = await preflight("/api/mcp", origin);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    },
  );

  it("advertises only POST and OPTIONS for /api/mcp, other routes keep the full list", async () => {
    const mcp = await preflight("/api/mcp", "https://app.example.com");
    expect(mcp.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
    expect(mcp.headers.get("allow")).toBe("POST, OPTIONS");
    expect(mcp.headers.get("access-control-allow-headers")).toContain("Mcp-Session-Id");
    const other = await preflight("/api/tests", "https://app.example.com");
    expect(other.headers.get("access-control-allow-methods")).toBe("GET, POST, PUT, PATCH, DELETE, OPTIONS");
    expect(other.headers.get("allow")).toBeNull();
  });

  it("does not advertise an origin that is only in the general CORS list", async () => {
    const response = await preflight("/api/mcp", "https://shared.example.com");
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("keeps the general CORS list for other API routes", async () => {
    const shared = await preflight("/api/tests", "https://shared.example.com");
    expect(shared.headers.get("access-control-allow-origin")).toBe("https://shared.example.com");
    const inspector = await preflight("/api/tests", "https://inspector.example.com");
    expect(inspector.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("still lists the MCP origins when no resource URL is configured", async () => {
    delete process.env.BETTER_AUTH_URL;
    const listed = await preflight("/api/mcp", "https://inspector.example.com");
    expect(listed.headers.get("access-control-allow-origin")).toBe("https://inspector.example.com");
    const own = await preflight("/api/mcp", "https://app.example.com");
    expect(own.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("adds the MCP exposed headers on a non-preflight request from an allowed origin", async () => {
    const { proxy } = await import("./proxy");
    const response = proxy(
      new NextRequest("https://app.example.com/api/mcp", {
        method: "POST",
        headers: { origin: "https://inspector.example.com", host: "app.example.com" },
      }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBe("https://inspector.example.com");
    expect(response.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });
});

describe("proxy trailing slash", () => {
  const request = (path: string) => new NextRequest(`https://app.supercheck.dev${path}`, { headers: { host: "app.supercheck.dev" } });

  it.each([
    ["/tests/?tab=1", "https://app.supercheck.dev/tests?tab=1"],
    ["/api/projects/", "https://app.supercheck.dev/api/projects"],
    ["/.well-known/oauth-protected-resource/api/mcp/", "https://app.supercheck.dev/.well-known/oauth-protected-resource/api/mcp"],
    ["/relayx/", "https://app.supercheck.dev/relayx"],
  ])("redirects %s to the canonical path, as Next does by default", async (path, location) => {
    process.env.APP_URL = "https://app.supercheck.dev";
    const { proxy } = await import("./proxy");
    const response = proxy(request(path));
    expect(response.status).toBe(308);
    expect(response.headers.get("location")).toBe(location);
  });

  it.each(["/", "/relay/e/?ip=0", "/relay/i/v0/e/"])("leaves %s alone", async (path) => {
    process.env.APP_URL = "https://app.supercheck.dev";
    const { proxy } = await import("./proxy");
    const response = proxy(request(path));
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
  });
});
