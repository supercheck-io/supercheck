/** @jest-environment node */
import { decodeJwt, decodeProtectedHeader, exportPKCS8, generateKeyPair } from "jose";
import { appleProvider, isAppleSignInEnabled } from "./apple-sign-in";

const NAMES = ["APPLE_CLIENT_ID", "APPLE_TEAM_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY"];
const clear = () => NAMES.forEach((name) => delete process.env[name]);
beforeEach(clear);
afterAll(clear);

it("is off until all four settings are present", async () => {
  process.env.APPLE_CLIENT_ID = "io.supercheck.web";
  expect(isAppleSignInEnabled()).toBe(false);
  expect(await appleProvider()).toEqual({ clientId: "", enabled: false });
});

it("signs Apple's client secret with the team key, also when the key is on one line", async () => {
  const { privateKey } = await generateKeyPair("ES256", { extractable: true });
  Object.assign(process.env, { APPLE_CLIENT_ID: "io.supercheck.web", APPLE_TEAM_ID: "TEAM", APPLE_KEY_ID: "KEY", APPLE_PRIVATE_KEY: (await exportPKCS8(privateKey)).replace(/\n/g, "\\n") });
  expect(isAppleSignInEnabled()).toBe(true);
  const provider = await appleProvider();
  expect(provider).toMatchObject({ clientId: "io.supercheck.web", enabled: true });
  const secret = (provider as { clientSecret: string }).clientSecret;
  expect(decodeProtectedHeader(secret)).toMatchObject({ alg: "ES256", kid: "KEY" });
  const claims = decodeJwt(secret);
  expect(claims).toMatchObject({ iss: "TEAM", sub: "io.supercheck.web", aud: "https://appleid.apple.com" });
  // Apple refuses more than six months.
  expect(claims.exp! - claims.iat!).toBeLessThanOrEqual(15777000);
});

it("turns only Apple off when the key is unusable, without printing it", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  Object.assign(process.env, { APPLE_CLIENT_ID: "a", APPLE_TEAM_ID: "b", APPLE_KEY_ID: "c", APPLE_PRIVATE_KEY: "not-a-key" });
  expect(await appleProvider()).toEqual({ clientId: "", enabled: false });
  expect(JSON.stringify(log.mock.calls)).not.toContain("not-a-key");
  log.mockRestore();
});
