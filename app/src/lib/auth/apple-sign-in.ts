import { importPKCS8, SignJWT } from "jose";

export const APPLE_ORIGIN = "https://appleid.apple.com";
/** Apple accepts at most six months. The app makes a new secret each time it starts. */
const SECRET_TTL_SECONDS = 180 * 24 * 60 * 60;

function appleConfig() {
  const clientId = process.env.APPLE_CLIENT_ID;
  const teamId = process.env.APPLE_TEAM_ID;
  const keyId = process.env.APPLE_KEY_ID;
  // Secret stores and .env files often keep the key on one line with \n in it.
  const privateKey = process.env.APPLE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  return clientId && teamId && keyId && privateKey ? { clientId, teamId, keyId, privateKey } : null;
}

/** Sign in with Apple is offered when all four of its settings are present. */
export const isAppleSignInEnabled = () => appleConfig() !== null;

/** Better Auth provider settings. Apple's client secret is a token signed with the team's key, not a fixed string. */
export async function appleProvider() {
  const config = appleConfig();
  if (!config) return { clientId: "", enabled: false };
  try {
    const key = await importPKCS8(config.privateKey, "ES256");
    const now = Math.floor(Date.now() / 1000);
    const clientSecret = await new SignJWT({})
      .setProtectedHeader({ alg: "ES256", kid: config.keyId })
      .setIssuer(config.teamId)
      .setSubject(config.clientId)
      .setAudience(APPLE_ORIGIN)
      .setIssuedAt(now)
      .setExpirationTime(now + SECRET_TTL_SECONDS)
      .sign(key);
    return { clientId: config.clientId, clientSecret, enabled: true };
  } catch (error) {
    // A wrong key must not stop the other ways to sign in. The key itself never reaches the log.
    console.error("Sign in with Apple is off: APPLE_PRIVATE_KEY could not be used.", error instanceof Error ? error.name : "");
    return { clientId: "", enabled: false };
  }
}
