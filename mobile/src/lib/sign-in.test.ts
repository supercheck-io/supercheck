import { createHash } from "node:crypto";
import * as WebBrowser from "expo-web-browser";

import { getSession } from "@/lib/session";
import { readCode, signIn } from "@/lib/sign-in";

jest.mock("expo-web-browser", () => ({ openAuthSessionAsync: jest.fn() }));
jest.mock("expo-device", () => ({ deviceName: "Maya's iPhone" }));
jest.mock("expo-application", () => ({ nativeApplicationVersion: "1.0.0" }));
jest.mock("expo-crypto", () => {
  const node = jest.requireActual<typeof import("node:crypto")>("node:crypto");
  return {
    CryptoDigestAlgorithm: { SHA256: "sha256" },
    CryptoEncoding: { BASE64: "base64" },
    getRandomBytes: (size: number) => new Uint8Array(node.randomBytes(size)),
    digestStringAsync: async (_algorithm: string, text: string) => node.createHash("sha256").update(text).digest("base64"),
  };
});

const browser = WebBrowser.openAuthSessionAsync as jest.Mock;
const fetchMock = globalThis.fetch as unknown as jest.Mock;

it("proves with PKCE that the code came back to the app that asked for it", async () => {
  let challenge = "";
  browser.mockImplementation(async (page: string) => {
    const params = new URL(page).searchParams;
    challenge = params.get("code_challenge")!;
    return { type: "success", url: `supercheck://auth?code=one-time&state=${params.get("state")}` };
  });
  fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ cookie: { name: "s", value: "v" }, deviceId: "d", expiresAt: "" }) });
  await expect(signIn()).resolves.toBe(true);
  const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(sent).toMatchObject({ code: "one-time", device: { name: "Maya's iPhone", platform: "ios", appVersion: "1.0.0" } });
  expect(sent.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(createHash("sha256").update(sent.code_verifier).digest("base64url")).toBe(challenge);
  expect(getSession()).toEqual({ cookie: { name: "s", value: "v" }, deviceId: "d" });
});

it("does not sign in with another attempt's answer or when the browser was closed", async () => {
  fetchMock.mockClear();
  browser.mockResolvedValueOnce({ type: "success", url: "supercheck://auth?code=stolen&state=other" });
  await expect(signIn()).rejects.toThrow("did not finish");
  browser.mockResolvedValueOnce({ type: "cancel" });
  await expect(signIn()).resolves.toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(readCode("supercheck://auth.evil?code=a&state=b", "b")).toBeNull();
});

it("sends the code to the person's own server and remembers that server with the session", async () => {
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ cookie: { name: "s", value: "v" }, deviceId: "d2", server: "https://elsewhere.example.com" }) });
  browser.mockImplementation(async (page: string) => {
    expect(page).toMatch(/^https:\/\/sc\.example\.com\/mobile\/authorize\?/);
    return { type: "success", url: `supercheck://auth?code=one-time&state=${new URL(page).searchParams.get("state")}` };
  });
  await expect(signIn("https://sc.example.com")).resolves.toBe(true);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["https://sc.example.com/api/mobile/auth/token"]);
  expect(getSession()).toMatchObject({ deviceId: "d2", server: "https://sc.example.com" });
});
