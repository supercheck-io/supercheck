/** @jest-environment node */
import { NextRequest } from "next/server";
import { GET } from "./route";

const call = async () => (await GET(new NextRequest("https://app.example.com/api/config/app"))).json();

describe("GET /api/config/app: MCP flag", () => {
  const original = process.env.MCP_SERVER_ENABLED;
  afterEach(() => {
    if (original === undefined) delete process.env.MCP_SERVER_ENABLED;
    else process.env.MCP_SERVER_ENABLED = original;
  });

  it("reports the MCP server as off unless it is enabled", async () => {
    delete process.env.MCP_SERVER_ENABLED;
    expect((await call()).mcp).toEqual({ enabled: false });
    process.env.MCP_SERVER_ENABLED = "false";
    expect((await call()).mcp).toEqual({ enabled: false });
  });

  it("reports it as on when enabled, using the same parsing as the server itself", async () => {
    for (const value of ["true", "1", "on"]) {
      process.env.MCP_SERVER_ENABLED = value;
      expect((await call()).mcp).toEqual({ enabled: true });
    }
  });

  it("leaves the rest of the configuration in place", async () => {
    const body = await call();
    expect(body).toEqual(expect.objectContaining({ hosting: expect.any(Object), registration: expect.any(Object), limits: expect.any(Object) }));
  });
});

describe("GET /api/config/app: invite email verification", () => {
  const keys = ["SELF_HOSTED", "SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM_EMAIL"] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  afterEach(() => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it("is off only on a self-hosted server without SMTP", async () => {
    process.env.SELF_HOSTED = "true";
    for (const k of keys.slice(1)) delete process.env[k];
    expect((await call()).registration.emailVerification).toBe(false);
  });

  it("is on in Cloud mode even without SMTP", async () => {
    process.env.SELF_HOSTED = "false";
    for (const k of keys.slice(1)) delete process.env[k];
    expect((await call()).registration.emailVerification).toBe(true);
  });
});

it("tells the phone app whether it may sign in here", async () => {
  const saved = { SELF_HOSTED: process.env.SELF_HOSTED, MOBILE_APP_ENABLED: process.env.MOBILE_APP_ENABLED };
  process.env.SELF_HOSTED = "true";
  delete process.env.MOBILE_APP_ENABLED;
  // Installed apps read both names, so neither may change.
  expect(await call()).toMatchObject({ hosting: { selfHosted: true }, mobileApp: { enabled: false } });
  process.env.MOBILE_APP_ENABLED = "true";
  expect((await call()).mobileApp).toEqual({ enabled: true });
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

it("reports the hourly invitation limit the invite route enforces", async () => {
  const original = process.env.INVITE_RATE_LIMIT_MAX;
  process.env.INVITE_RATE_LIMIT_MAX = "25";
  expect((await call()).limits.maxInvitationsPerHour).toBe(25);
  process.env.INVITE_RATE_LIMIT_MAX = "nope";
  expect((await call()).limits.maxInvitationsPerHour).toBe(10);
  if (original === undefined) delete process.env.INVITE_RATE_LIMIT_MAX;
  else process.env.INVITE_RATE_LIMIT_MAX = original;
});
