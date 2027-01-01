import * as Application from "expo-application";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import * as WebBrowser from "expo-web-browser";
import { Platform } from "react-native";

import { api } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";
import { takeLink } from "@/lib/links";
import { ServerError, serverName } from "@/lib/server";
import { lastServer, startSession, type Session } from "@/lib/session";

const REDIRECT = "supercheck://auth";

const toBase64Url = (base64: string) => base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function randomText(bytes: number) {
  return toBase64Url(btoa(String.fromCharCode(...Crypto.getRandomBytes(bytes))));
}

/**
 * The code from the browser's answer, or null when it is not the answer to this attempt. Throws when another server than
 * `server` gave it: a server can send the browser on to another one, where the person is signed in, and would be handed
 * that one's code together with the secret that makes it work (RFC 9207).
 */
export function readCode(url: string, state: string, server: string): string | null {
  if (!url.startsWith(`${REDIRECT}?`)) return null;
  const params = new URLSearchParams(url.slice(REDIRECT.length + 1));
  if (params.get("state") !== state) return null;
  const from = params.get("iss");
  // Supercheck Cloud may be older than this answer. Nobody else's code is worth anything to it.
  if (from === server || (from === null && server === SERVER_URL)) return params.get("code");
  throw new ServerError(`${serverName(server)} sent you to another server to sign in. ${from ? `If that is right, enter its address instead: ${from}` : "Check the address."}`);
}

/**
 * Signs in through the phone's browser, so every way to sign in on the web works here too and the app never sees a
 * password. The browser returns a code that is useless without the secret kept here (PKCE, RFC 7636).
 * False when the person closed the browser.
 */
export async function signIn(server = SERVER_URL): Promise<boolean> {
  const verifier = randomText(32);
  const state = randomText(16);
  const challenge = toBase64Url(await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 }));
  const page = `${server}/mobile/authorize?code_challenge=${challenge}&state=${state}`;
  const result = await WebBrowser.openAuthSessionAsync(page, REDIRECT);
  if (result.type !== "success") return false;
  const code = readCode(result.url, state, server);
  if (!code) throw new Error("The sign-in did not finish. Try again.");
  const session = await api<Session>("/api/mobile/auth/token", {
    method: "POST",
    server,
    body: {
      code,
      code_verifier: verifier,
      device: {
        name: (Device.deviceName ?? Device.modelName ?? "Phone").trim().slice(0, 80) || "Phone",
        platform: Platform.OS === "ios" ? "ios" : "android",
        ...(Application.nativeApplicationVersion ? { appVersion: Application.nativeApplicationVersion.slice(0, 32) } : {}),
      },
    },
  });
  // What the last server sent would open, or be acknowledged, on this one.
  if (server !== lastServer()) {
    takeLink();
    Notifications.clearLastNotificationResponse();
    await Notifications.dismissAllNotificationsAsync().catch(() => undefined);
  }
  startSession({ cookie: session.cookie, deviceId: session.deviceId, server });
  return true;
}
