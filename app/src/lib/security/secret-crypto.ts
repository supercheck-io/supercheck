import crypto from "node:crypto";

import { isSelfHosted } from "@/lib/feature-flags";

const KEY_ENV = "SECRET_ENCRYPTION_KEY";
const RAW_KEY_LENGTH = 32; // accept >=32 bytes input
const DERIVED_KEY_LENGTH = 16; // AES-128 key size
const IV_LENGTH = 12; // recommended for GCM
const HKDF_INFO = Buffer.from("supercheck:secret:v1");
const KEY_ID_LABEL = Buffer.from("supercheck:secret:kid:v1");
const KEY_ID_PATTERN = /^[0-9a-f]{8}$/;
const MAX_KEYS = 2; // current key plus one previous key

export type SecretEnvelope = {
  encrypted: true;
  version: 1;
  payload: string; // base64 encoded JSON
  context?: string;
};

type RawEnvelope = {
  v: 1;
  kid?: string; // id of the key that encrypted it; absent on ciphertexts written before key ids
  iv: string;
  tag: string;
  data: string;
};

type EncryptionOptions = {
  context?: string;
};

type KeyEntry = { id: string; base: Buffer };

let placeholderWarned = false;

// Short, non-reversible id recorded in each envelope so decrypt can pick the right key.
function keyIdOf(base: Buffer): string {
  return crypto
    .createHash("sha256")
    .update(KEY_ID_LABEL)
    .update(base)
    .digest("hex")
    .slice(0, 8);
}

// "current" or "current,previous". A value with a part shorter than a valid key is one
// legacy key that happens to contain a comma, so existing installs keep working.
function splitKeys(value: string): string[] {
  if (!value.includes(",")) return [value];
  const parts = value.split(",").map((part) => part.trim());
  // A stray comma ("NEW," or "NEW, ") is a typo, not a legacy key; falling back would move the key.
  if (parts.some((part) => part.length === 0)) {
    throw new Error(
      `${KEY_ENV} has an empty key in its comma-separated list. Remove the stray comma or add the missing key.`,
    );
  }
  if (parts.some((part) => part.length < RAW_KEY_LENGTH)) return [value];
  if (parts.length > MAX_KEYS) {
    throw new Error(
      `${KEY_ENV} accepts at most the current key and one previous key.`
    );
  }
  return parts;
}

function resolveKey(key: string): Buffer {
  if (key.length < RAW_KEY_LENGTH) {
    throw new Error(
      `${KEY_ENV} must be at least ${RAW_KEY_LENGTH} characters long.`
    );
  }

  const buffer =
    /^[0-9a-fA-F]+$/.test(key) && key.length >= RAW_KEY_LENGTH * 2
      ? Buffer.from(key.slice(0, RAW_KEY_LENGTH * 2), "hex")
      : Buffer.from(key, "utf8");

  if (buffer.length < RAW_KEY_LENGTH) {
    throw new Error(
      `${KEY_ENV} must resolve to at least ${RAW_KEY_LENGTH} bytes of key material.`
    );
  }

  return buffer.subarray(0, RAW_KEY_LENGTH);
}

function getKeyring(): { current: KeyEntry; candidates: KeyEntry[] } {
  const value = process.env[KEY_ENV];

  if (!value) {
    throw new Error(
      `${KEY_ENV} environment variable is not set. Please configure it to enable encryption.`
    );
  }

  const [currentRaw, previousRaw] = splitKeys(value);

  const isPlaceholder = /change[_-]?this/i.test(currentRaw);
  // Cloud production never legitimately uses the compose default.
  if (isPlaceholder && process.env.NODE_ENV === "production" && !isSelfHosted()) {
    throw new Error(
      `${KEY_ENV} is set to a placeholder value. Generate one with: openssl rand -hex 32.`
    );
  }

  // Existing self-hosted installs may still run on the old compose default and hold data
  // encrypted with it, so rejecting it would make that data unreadable. Warn instead.
  if (!placeholderWarned && isPlaceholder) {
    placeholderWarned = true;
    console.warn(
      `${KEY_ENV} is set to a placeholder value and is not secret. Generate one with: openssl rand -hex 32. Changing it without keeping the old value as the previous key makes existing encrypted secrets unreadable.`
    );
  }

  const currentBase = resolveKey(currentRaw);
  const current = { id: keyIdOf(currentBase), base: currentBase };
  const candidates = [current];

  if (previousRaw !== undefined) {
    const previousBase = resolveKey(previousRaw);
    const previous = { id: keyIdOf(previousBase), base: previousBase };
    if (previous.id !== current.id) candidates.push(previous);
    // A legacy key that contains a comma with both parts long looks like a list; the whole
    // value stays readable for ciphertext written before key ids.
    const wholeBase = resolveKey(value);
    candidates.push({ id: keyIdOf(wholeBase), base: wholeBase });
    // A legacy single key stored with surrounding whitespace was read untrimmed; keep that
    // reading for ciphertext written before key ids.
    for (const raw of value.split(",")) {
      if (raw.trim() === raw) continue;
      const base = resolveKey(raw);
      candidates.push({ id: keyIdOf(base), base });
    }
  }

  return { current, candidates };
}

function deriveKey(baseKey: Buffer, context?: string): Buffer {
  if (!context) {
    return baseKey.subarray(0, DERIVED_KEY_LENGTH);
  }

  const salt = crypto.createHash("sha256").update(context).digest();
  const derived = crypto.hkdfSync(
    "sha256",
    baseKey,
    salt,
    HKDF_INFO,
    DERIVED_KEY_LENGTH
  );

  return Buffer.from(derived);
}

function encodeEnvelope(envelope: RawEnvelope): string {
  return Buffer.from(JSON.stringify(envelope), "utf8").toString("base64");
}

function decodeEnvelope(payload: string): RawEnvelope {
  const decoded = Buffer.from(payload, "base64").toString("utf8");
  const parsed = JSON.parse(decoded) as RawEnvelope;

  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.v !== 1 ||
    (parsed.kid !== undefined &&
      (typeof parsed.kid !== "string" || !KEY_ID_PATTERN.test(parsed.kid))) ||
    typeof parsed.iv !== "string" ||
    typeof parsed.tag !== "string" ||
    typeof parsed.data !== "string"
  ) {
    throw new Error("Invalid encrypted payload");
  }

  return parsed;
}

export function encryptSecret(
  value: string,
  options: EncryptionOptions = {}
): SecretEnvelope {
  const { current } = getKeyring();
  const key = deriveKey(current.base, options.context);

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-128-gcm", key, iv);

  const ciphertext = Buffer.concat([
    cipher.update(value, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  const payload = encodeEnvelope({
    v: 1,
    iv: Buffer.from(iv).toString("base64"),
    tag: Buffer.from(authTag).toString("base64"),
    data: Buffer.from(ciphertext).toString("base64"),
    kid: current.id,
  });

  return {
    encrypted: true,
    version: 1,
    payload,
    context: options.context,
  };
}

export function decryptSecret(
  envelope: SecretEnvelope,
  options: EncryptionOptions = {}
): string {
  if (!envelope?.encrypted) {
    throw new Error("Invalid encrypted envelope");
  }

  const { candidates } = getKeyring();
  const context = options.context ?? envelope.context ?? undefined;

  const raw = decodeEnvelope(envelope.payload);
  const iv = Buffer.from(raw.iv, "base64");
  const tag = Buffer.from(raw.tag, "base64");
  const data = Buffer.from(raw.data, "base64");

  // With a key id, only that key may be used. Without one (written before key ids),
  // try each configured key; GCM authentication rejects the wrong ones.
  let tryKeys = candidates;
  if (raw.kid !== undefined) {
    const match = candidates.find((entry) => entry.id === raw.kid);
    if (!match) {
      throw new Error(
        "Encrypted payload was written with a key that is not configured."
      );
    }
    tryKeys = [match];
  }

  let lastError: unknown;
  for (const entry of tryKeys) {
    try {
      const decipher = crypto.createDecipheriv(
        "aes-128-gcm",
        deriveKey(entry.base, context),
        iv,
        { authTagLength: 16 },
      );
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(data), decipher.final()]).toString(
        "utf8"
      );
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Re-encrypts an envelope under the current key. Returns null when it already uses the
 * current key, so a batch job can skip rows that need no write.
 */
export function reencryptSecret(
  envelope: SecretEnvelope,
  options: EncryptionOptions = {}
): SecretEnvelope | null {
  if (!envelope?.encrypted) {
    throw new Error("Invalid encrypted envelope");
  }
  if (decodeEnvelope(envelope.payload).kid === getKeyring().current.id) {
    return null;
  }
  const context = options.context ?? envelope.context ?? undefined;
  return encryptSecret(decryptSecret(envelope, { context }), { context });
}

export function encryptJson<T>(
  data: T,
  options: EncryptionOptions = {}
): SecretEnvelope {
  return encryptSecret(JSON.stringify(data), options);
}

export function decryptJson<T>(
  envelope: SecretEnvelope,
  options: EncryptionOptions = {}
): T {
  const json = decryptSecret(envelope, options);
  return JSON.parse(json) as T;
}

export function isSecretEnvelope(value: unknown): value is SecretEnvelope {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Partial<SecretEnvelope>).encrypted === true &&
    (value as Partial<SecretEnvelope>).version === 1 &&
    typeof (value as Partial<SecretEnvelope>).payload === "string"
  );
}

export function maskSecret(value: string, visible: number = 4): string {
  if (!value) return "***";

  if (value.length <= visible) {
    return "*".repeat(Math.max(3, value.length));
  }

  const prefix = value.slice(0, Math.floor(visible / 2));
  const suffix = value.slice(-Math.ceil(visible / 2));
  const stars = Math.max(3, value.length - visible);

  return `${prefix}${"*".repeat(stars)}${suffix}`;
}

/** Context-separated key for HMAC signing (never used for encryption). */
export function deriveSigningKey(context: string): Buffer {
  return deriveKey(getKeyring().current.base, context);
}

/** Signing keys to verify against after a rotation: current first, then the previous key. */
export function deriveVerificationKeys(context: string): Buffer[] {
  return getKeyring().candidates.map((entry) => deriveKey(entry.base, context));
}
