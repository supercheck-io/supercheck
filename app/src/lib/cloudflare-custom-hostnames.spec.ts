const isCloudHosted = jest.fn(() => true);
jest.mock("@/lib/feature-flags", () => ({ isCloudHosted: () => isCloudHosted() }));
const holderLookup = jest.fn();
jest.mock("@/utils/db", () => ({ db: { query: { statusPages: { findFirst: (...a: unknown[]) => holderLookup(...a) } } } }));
let statusDomain = "supercheck.io";
jest.mock("@/lib/status-page-domain", () => ({ getEffectiveStatusPageDomain: () => statusDomain }));
import {
  certificateState,
  ensureCustomHostname,
  getCustomHostnameStatus,
  isCloudflareSaasEnabled,
  removeCustomHostname,
  removeCustomHostnameQuietly,
  resetCloudflareZoneCacheForTests,
  sweepOrphanCustomHostnames,
} from "./cloudflare-custom-hostnames";

const ok = (result: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, result }) });
const zone = ok([{ id: "zone-1" }]);
const fetchMock = jest.fn();

describe("cloudflare custom hostnames", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    process.env.CLOUDFLARE_SAAS_API_TOKEN = "test-token";
    isCloudHosted.mockReturnValue(true);
    resetCloudflareZoneCacheForTests();
  });
  afterAll(() => { delete process.env.CLOUDFLARE_SAAS_API_TOKEN; });

  it("is enabled only on Cloud with a token", () => {
    expect(isCloudflareSaasEnabled()).toBe(true);
    process.env.CLOUDFLARE_SAAS_API_TOKEN = "  ";
    expect(isCloudflareSaasEnabled()).toBe(false);
    process.env.CLOUDFLARE_SAAS_API_TOKEN = "test-token";
    isCloudHosted.mockReturnValue(false);
    expect(isCloudflareSaasEnabled()).toBe(false);
  });

  it("creates a DV certificate over HTTP validation when the hostname is new", async () => {
    fetchMock.mockResolvedValueOnce(zone).mockResolvedValueOnce(ok([])).mockResolvedValueOnce(
      ok({ id: "h1", hostname: "status.acme.test", status: "pending", ssl: { status: "initializing" } })
    );
    await expect(ensureCustomHostname("status.acme.test")).resolves.toEqual({ status: "pending", sslStatus: "initializing" });
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.cloudflare.com/client/v4/zones?name=supercheck.io");
    expect(fetchMock.mock.calls[1][0]).toBe("https://api.cloudflare.com/client/v4/zones/zone-1/custom_hostnames?hostname=status.acme.test&per_page=50");
    const [url, init] = fetchMock.mock.calls[2];
    expect(url).toBe("https://api.cloudflare.com/client/v4/zones/zone-1/custom_hostnames");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer test-token");
    expect(JSON.parse(init.body)).toEqual({ hostname: "status.acme.test", ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } });
  });

  it("returns the hostname a concurrent verify created when the create is rejected", async () => {
    fetchMock
      .mockResolvedValueOnce(zone)
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ success: false, errors: [{ code: 1406, message: "Duplicate custom hostname found." }] }) })
      .mockResolvedValueOnce(ok([{ id: "h1", hostname: "status.acme.test", status: "pending", ssl: { status: "pending_validation" } }]));
    await expect(ensureCustomHostname("status.acme.test")).resolves.toEqual({ status: "pending", sslStatus: "pending_validation" });
  });

  it("finds the enclosing zone when the status page domain is a subdomain", async () => {
    statusDomain = "status.example.dev";
    fetchMock.mockResolvedValueOnce(ok([])).mockResolvedValueOnce(ok([{ id: "zone-2" }])).mockResolvedValueOnce(ok([]));
    await expect(getCustomHostnameStatus("status.acme.test")).resolves.toBeNull();
    expect(fetchMock.mock.calls[0][0]).toMatch(/zones\?name=status\.example\.dev$/);
    expect(fetchMock.mock.calls[1][0]).toMatch(/zones\?name=example\.dev$/);
    expect(fetchMock.mock.calls[2][0]).toContain("/zones/zone-2/custom_hostnames");
    statusDomain = "supercheck.io";
  });

  it("restarts validation for a hostname Cloudflare marked as moved", async () => {
    fetchMock
      .mockResolvedValueOnce(zone)
      .mockResolvedValueOnce(ok([{ id: "h1", hostname: "status.acme.test", status: "moved" }]))
      .mockResolvedValueOnce(ok({ id: "h1", hostname: "status.acme.test", status: "pending", ssl: { status: "pending_validation" } }));
    await expect(ensureCustomHostname("status.acme.test")).resolves.toEqual({ status: "pending", sslStatus: "pending_validation" });
    const [url, init] = fetchMock.mock.calls[2];
    expect(url).toBe("https://api.cloudflare.com/client/v4/zones/zone-1/custom_hostnames/h1");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body)).toEqual({ ssl: { method: "http", type: "dv", settings: { min_tls_version: "1.2" } } });
  });

  it.each(["validation_timed_out", "issuance_timed_out", "expired"])("restarts a certificate stuck at %s", async (sslStatus) => {
    fetchMock
      .mockResolvedValueOnce(zone)
      .mockResolvedValueOnce(ok([{ id: "h1", hostname: "status.acme.test", status: "active", ssl: { status: sslStatus } }]))
      .mockResolvedValueOnce(ok({ id: "h1", hostname: "status.acme.test", status: "active", ssl: { status: "pending_validation" } }));
    await expect(ensureCustomHostname("status.acme.test")).resolves.toEqual({ status: "active", sslStatus: "pending_validation" });
    expect(fetchMock.mock.calls[2][1].method).toBe("PATCH");
  });

  it("reports a stuck certificate as missing so the user can retry, and in-progress ones as pending", () => {
    expect(certificateState({ status: "active", sslStatus: "validation_timed_out" })).toBe("missing");
    expect(certificateState({ status: "active", sslStatus: "expired" })).toBe("missing");
    expect(certificateState({ status: "pending", sslStatus: "pending_validation" })).toBe("pending");
    expect(certificateState({ status: "active", sslStatus: "active" })).toBe("active");
  });

  it("sweeps only old hostnames that no status page holds", async () => {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const fresh = new Date().toISOString();
    holderLookup.mockImplementation(async () => undefined).mockResolvedValueOnce({ id: "page-1" });
    fetchMock
      .mockResolvedValueOnce(zone)
      .mockResolvedValueOnce(ok([
        { id: "held", hostname: "held.acme.test", created_at: old },
        { id: "orphan", hostname: "orphan.acme.test", created_at: old },
        { id: "fresh", hostname: "fresh.acme.test", created_at: fresh },
      ]))
      .mockResolvedValueOnce(ok({ id: "orphan" }));
    await expect(sweepOrphanCustomHostnames()).resolves.toBe(1);
    const deletes = fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([u]) => u);
    expect(deletes).toEqual(["https://api.cloudflare.com/client/v4/zones/zone-1/custom_hostnames/orphan"]);
  });

  it("registers a hostname again when its page verified while the delete was in flight", async () => {
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    // Listed and re-checked as unserved, then verified by the time the delete returns.
    holderLookup.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined).mockResolvedValueOnce({ id: "page-1" });
    fetchMock
      .mockResolvedValueOnce(zone)
      .mockResolvedValueOnce(ok([{ id: "h1", hostname: "back.acme.test", created_at: old }]))
      .mockResolvedValueOnce(ok({ id: "h1" }))
      .mockResolvedValueOnce(ok([]))
      .mockResolvedValueOnce(ok({ id: "h2", hostname: "back.acme.test", status: "pending" }));
    await expect(sweepOrphanCustomHostnames()).resolves.toBe(0);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET", "DELETE", "GET", "POST"]);
  });

  it("does not create a duplicate and caches the zone id", async () => {
    const existing = ok([{ id: "h1", hostname: "status.acme.test", status: "active", ssl: { status: "active" } }]);
    fetchMock.mockResolvedValueOnce(zone).mockResolvedValueOnce(existing).mockResolvedValueOnce(existing);
    await ensureCustomHostname("status.acme.test");
    await expect(getCustomHostnameStatus("status.acme.test")).resolves.toEqual({ status: "active", sslStatus: "active" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("ignores a partial hostname match from the search", async () => {
    fetchMock.mockResolvedValueOnce(zone).mockResolvedValueOnce(ok([{ id: "h2", hostname: "x.status.acme.test" }]));
    await expect(getCustomHostnameStatus("status.acme.test")).resolves.toBeNull();
  });

  it("deletes by id and reports when nothing was registered", async () => {
    fetchMock.mockResolvedValueOnce(zone).mockResolvedValueOnce(ok([{ id: "h1", hostname: "status.acme.test" }])).mockResolvedValueOnce(ok({ id: "h1" }));
    await expect(removeCustomHostname("status.acme.test")).resolves.toBe(true);
    expect(fetchMock.mock.calls[2][0]).toBe("https://api.cloudflare.com/client/v4/zones/zone-1/custom_hostnames/h1");
    expect(fetchMock.mock.calls[2][1].method).toBe("DELETE");
    fetchMock.mockResolvedValueOnce(ok([]));
    await expect(removeCustomHostname("status.acme.test")).resolves.toBe(false);
  });

  it("raises Cloudflare errors without the token and retries the zone lookup after a failure", async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }) });
    const error = await ensureCustomHostname("status.acme.test").catch((e: Error) => e);
    expect(String(error)).toMatch(/failed \(403\): 10000 Authentication error/);
    expect(String(error)).not.toMatch(/test-token/);
    fetchMock.mockResolvedValueOnce(zone).mockResolvedValueOnce(ok([{ id: "h1", hostname: "status.acme.test", status: "active" }]));
    await expect(getCustomHostnameStatus("status.acme.test")).resolves.toEqual({ status: "active", sslStatus: null });
  });

  it("quiet removal leaves a hostname that a status page still holds", async () => {
    holderLookup.mockResolvedValueOnce({ id: "other-page" });
    await removeCustomHostnameQuietly("status.acme.test");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("quiet removal never throws and skips self-hosted installs", async () => {
    holderLookup.mockResolvedValue(undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new Error("network down"));
    await expect(removeCustomHostnameQuietly("status.acme.test")).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
    fetchMock.mockReset();
    isCloudHosted.mockReturnValue(false);
    await removeCustomHostnameQuietly("status.acme.test");
    await removeCustomHostnameQuietly(null);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
