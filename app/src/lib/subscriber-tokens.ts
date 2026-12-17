import crypto from "node:crypto";
import { eq, type SQL } from "drizzle-orm";
import { statusPageSubscribers } from "@/db/schema";
import { deriveSigningKey, deriveVerificationKeys } from "@/lib/security/secret-crypto";
import { decryptValue, encryptValue } from "@/lib/encryption";
import { generateWebhookSecret } from "@/lib/webhook-utils";

/**
 * Status page subscriber secrets.
 * - Verification tokens are stored only as a SHA-256 hash (never log a raw token).
 * - Unsubscribe links are signed: `<subscriberId>.<signature>`, nothing is stored. The key derives
 *   from SECRET_ENCRYPTION_KEY, so links signed under the previous key still verify after a rotation.
 * - Webhook signing secrets are encrypted with SECRET_ENCRYPTION_KEY; a missing key throws.
 */

const SIGNING_CONTEXT = "status-page-unsubscribe-v1";
const WEBHOOK_SECRET_CONTEXT = "status-page-webhook-secret-v1";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SIGNED_TOKEN = new RegExp(`^(${UUID})\\.([A-Za-z0-9_-]{43})$`, "i");

export const hashVerificationToken = (token: string) =>
  crypto.createHash("sha256").update(token, "utf8").digest("hex");

const signWith = (key: Buffer, subscriberId: string) =>
  crypto
    .createHmac("sha256", key)
    .update(`unsubscribe:${subscriberId.toLowerCase()}`)
    .digest("base64url");

const sign = (subscriberId: string) =>
  signWith(deriveSigningKey(SIGNING_CONTEXT), subscriberId);

export const signUnsubscribeToken = (subscriberId: string) =>
  `${subscriberId}.${sign(subscriberId)}`;

/** Subscriber id when the signed token is authentic, otherwise null. */
export function verifyUnsubscribeToken(token: string): string | null {
  const match = SIGNED_TOKEN.exec(token);
  if (!match) return null;
  const given = Buffer.from(match[2]);
  const authentic = deriveVerificationKeys(SIGNING_CONTEXT).some((key) => {
    const expected = Buffer.from(signWith(key, match[1]));
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
  });
  return authentic ? match[1].toLowerCase() : null;
}

/** Row condition for a signed unsubscribe token; null when the token is malformed or forged. */
export function unsubscribeTokenCondition(token: string): SQL | null {
  const id = verifyUnsubscribeToken(token);
  return id ? eq(statusPageSubscribers.id, id) : null;
}

export const isUnsubscribeTokenShape = (token: string) => SIGNED_TOKEN.test(token);

export const encryptWebhookSecret = (secret: string) =>
  encryptValue(secret, WEBHOOK_SECRET_CONTEXT);

/** Plaintext signing secret for a subscriber, or null when none is stored. */
export function resolveWebhookSecret(subscriber: { webhookSecretEncrypted: string | null }): string | null {
  return subscriber.webhookSecretEncrypted
    ? decryptValue(subscriber.webhookSecretEncrypted, WEBHOOK_SECRET_CONTEXT)
    : null;
}

/**
 * Secret for a challenge to a pending subscription: the one stored at signup, so a retried challenge hands the
 * endpoint the same secret it may already hold. A new one is minted only when none can be read.
 */
export function pendingWebhookSecret(subscriber: { id?: string; webhookSecretEncrypted: string | null }): string {
  try {
    const stored = resolveWebhookSecret(subscriber);
    if (stored) return stored;
  } catch {
    // Unreadable ciphertext (key change): mint a fresh secret. Log the subscriber only, never secret material.
    console.warn(`Stored webhook secret unreadable for subscriber ${subscriber.id ?? "unknown"}; issuing a new one`);
  }
  return generateWebhookSecret();
}
