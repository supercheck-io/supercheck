import * as Application from "expo-application";
import * as Crypto from "expo-crypto";
import * as Device from "expo-device";
import * as WebBrowser from "expo-web-browser";
import { Platform } from "react-native";

import { api } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";
import { startSession, type Session } from "@/lib/session";

const REDIRECT = "supercheck://auth";

const toBase64Url = (base64: string) => base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

function randomText(bytes: number) {
  return toBase64Url(btoa(String.fromCharCode(...Crypto.getRandomBytes(bytes))));
}

/** The code from the browser's answer, or null when it is not the answer to this attempt. */
export function readCode(url: string, state: string): string | null {
  if (!url.startsWith(`${REDIRECT}?`)) return null;
  const params = new URLSearchParams(url.slice(REDIRECT.length + 1));
  return params.get("state") === state ? params.get("code") : null;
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
  const code = readCode(result.url, state);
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
  startSession({ cookie: session.cookie, deviceId: session.deviceId, ...(server === SERVER_URL ? {} : { server }) });
  return true;
}
