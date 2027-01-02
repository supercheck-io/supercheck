import { createHash } from "node:crypto";
import * as Notifications from "expo-notifications";
import * as WebBrowser from "expo-web-browser";

import { endSession, getSession } from "@/lib/session";
import { redirectSystemPath } from "@/app/+native-intent";
import { keepLink, takeLink } from "@/lib/links";
import { readCode, signIn } from "@/lib/sign-in";

jest.mock("expo-web-browser", () => ({ openAuthSessionAsync: jest.fn() }));
jest.mock("expo-notifications", () => ({ clearLastNotificationResponse: jest.fn(), dismissAllNotificationsAsync: jest.fn(async () => undefined) }));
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
  expect(getSession()).toEqual({ cookie: { name: "s", value: "v" }, deviceId: "d", server: "https://app.supercheck.io" });
});

it("does not sign in with another attempt's answer or when the browser was closed", async () => {
  fetchMock.mockClear();
  browser.mockResolvedValueOnce({ type: "success", url: "supercheck://auth?code=stolen&state=other" });
  await expect(signIn()).rejects.toThrow("did not finish");
  browser.mockResolvedValueOnce({ type: "cancel" });
  await expect(signIn()).resolves.toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(readCode("supercheck://auth.evil?code=a&state=b", "b", "https://app.supercheck.io")).toBeNull();
});

it("sends the code to the person's own server and remembers that server with the session", async () => {
  fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ cookie: { name: "s", value: "v" }, deviceId: "d2", server: "https://elsewhere.example.com" }) });
  browser.mockImplementation(async (page: string) => {
    expect(page).toMatch(/^https:\/\/sc\.example\.com\/mobile\/authorize\?/);
    return { type: "success", url: `supercheck://auth?code=one-time&state=${new URL(page).searchParams.get("state")}&iss=https%3A%2F%2Fsc.example.com` };
  });
  keepLink("/open/incident/of-the-last-server");
  await expect(signIn("https://sc.example.com")).resolves.toBe(true);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(["https://sc.example.com/api/mobile/auth/token"]);
  expect(getSession()).toMatchObject({ deviceId: "d2", server: "https://sc.example.com" });
  expect(takeLink()).toBeNull();
  // What Supercheck Cloud had sent would be acknowledged on this server.
  expect(Notifications.dismissAllNotificationsAsync).toHaveBeenCalledTimes(1);
  expect(Notifications.clearLastNotificationResponse).toHaveBeenCalledTimes(1);
  keepLink("/on-call");
  await signIn("https://sc.example.com");
  expect(takeLink()).toBe("/on-call");
  expect(Notifications.dismissAllNotificationsAsync).toHaveBeenCalledTimes(1);
});

it("opens a web link tapped while signed out after the sign-in to its own server, not to the last one", async () => {
  const link = () => redirectSystemPath({ path: "https://app.supercheck.io/on-call", initial: false });
  const signInTo = async (server: string) => {
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200, text: async () => JSON.stringify({ cookie: { name: "s", value: "v" }, deviceId: "d3" }) });
    browser.mockImplementation(async (page: string) => ({ type: "success", url: `supercheck://auth?code=one-time&state=${new URL(page).searchParams.get("state")}&iss=${encodeURIComponent(server)}` }));
    await expect(signIn(server)).resolves.toBe(true);
  };
  await signInTo("https://sc.example.com");
  await endSession();
  link();
  await signInTo("https://sc.example.com");
  expect(takeLink()).toBeNull();
  await endSession();
  link();
  await signInTo("https://app.supercheck.io");
  expect(takeLink()).toBe("/on-call");
});

it.each([
  ["https://evil.example.com", "https://app.supercheck.io"],
  ["https://evil.example.com", null],
  ["https://app.supercheck.io", "https://evil.example.com"],
])("never hands %s a code that %s gave", async (server, from) => {
  fetchMock.mockReset();
  const before = getSession();
  // The server sends the browser on with the app's own request, so the state is right.
  browser.mockImplementation(async (page: string) => ({ type: "success", url: `supercheck://auth?code=one-time&state=${new URL(page).searchParams.get("state")}${from ? `&iss=${encodeURIComponent(from)}` : ""}` }));
  await expect(signIn(server)).rejects.toThrow("sent you to another server");
  expect(fetchMock).not.toHaveBeenCalled();
  expect(getSession()).toBe(before);
});
