/** @jest-environment node */
const mockHandler = jest.fn();
jest.mock("@/lib/mcp/discovery", () => ({
  authorizationServerMetadata: (...a: unknown[]) => mockHandler("as", ...a),
  protectedResourceMetadata: (...a: unknown[]) => mockHandler("prm", ...a),
  discoveryPreflight: () => new Response(null, { status: 204 }),
}));

import * as assetlinks from "./assetlinks.json/route";
import * as authorizationServer from "./oauth-authorization-server/api/auth/route";
import * as protectedResource from "./oauth-protected-resource/api/mcp/route";
import * as openaiChallenge from "./openai-apps-challenge/route";

describe("well-known discovery routes", () => {
  it("publish each document at the path RFC 8414 and RFC 9728 derive from the issuer and the resource", () => {
    mockHandler.mockReturnValue("ok");
    expect(authorizationServer.GET(new Request("https://x/"))).toBe("ok");
    expect(mockHandler).toHaveBeenLastCalledWith("as", expect.any(Request));
    expect(protectedResource.GET(new Request("https://x/"))).toBe("ok");
    expect(mockHandler).toHaveBeenLastCalledWith("prm", expect.any(Request));
  });

  it("names the Android app that may open links to this host", async () => {
    const [entry] = await assetlinks.GET().json();
    expect(entry.relation).toEqual(["delegate_permission/common.handle_all_urls"]);
    expect(entry.target).toMatchObject({ namespace: "android_app", package_name: "io.supercheck.app" });
    for (const print of entry.target.sha256_cert_fingerprints) expect(print).toMatch(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  });

  it("answer the CORS preflight", () => {
    expect(authorizationServer.OPTIONS().status).toBe(204);
    expect(protectedResource.OPTIONS().status).toBe(204);
  });

  it("are never cached or prerendered, since they depend on the flag and the request", () => {
    expect(authorizationServer.dynamic).toBe("force-dynamic");
    expect(protectedResource.dynamic).toBe("force-dynamic");
  });

  it("serve the OpenAI domain challenge as the bare token in plain text", async () => {
    const res = openaiChallenge.GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe(openaiChallenge.OPENAI_APPS_CHALLENGE);
  });
});
