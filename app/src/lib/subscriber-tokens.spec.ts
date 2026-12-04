import {
  encryptWebhookSecret,
  hashVerificationToken,
  isUnsubscribeTokenShape,
  resolveWebhookSecret,
  signUnsubscribeToken,
  unsubscribeTokenCondition,
  verifyUnsubscribeToken,
} from "./subscriber-tokens";

const A = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const B = "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";

describe("verification token hash", () => {
  it("is the SHA-256 hex digest", () => {
    expect(hashVerificationToken("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("signed unsubscribe token", () => {
  it("verifies a valid token", () => {
    const token = signUnsubscribeToken(A);
    expect(verifyUnsubscribeToken(token)).toBe(A);
    expect(isUnsubscribeTokenShape(token)).toBe(true);
  });
  it("rejects a tampered signature", () => {
    const token = signUnsubscribeToken(A);
    const bad = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
    expect(verifyUnsubscribeToken(bad)).toBeNull();
    expect(unsubscribeTokenCondition(bad)).toBeNull();
  });
  it("rejects a signature issued for another subscriber", () => {
    const sigOfB = signUnsubscribeToken(B).split(".")[1];
    expect(verifyUnsubscribeToken(`${A}.${sigOfB}`)).toBeNull();
  });
  it("rejects malformed values", () => {
    for (const v of ["", "x", `${A}.`, `${A}.short`, "not-a-uuid." + "a".repeat(43)]) {
      expect(verifyUnsubscribeToken(v)).toBeNull();
    }
  });
  it("no longer accepts a legacy 64-hex stored token", () => {
    const legacy = "a".repeat(64);
    expect(isUnsubscribeTokenShape(legacy)).toBe(false);
    expect(verifyUnsubscribeToken(legacy)).toBeNull();
    expect(unsubscribeTokenCondition(legacy)).toBeNull();
  });
  it("stops verifying once the key changes", () => {
    const token = signUnsubscribeToken(A);
    const prev = process.env.SECRET_ENCRYPTION_KEY;
    process.env.SECRET_ENCRYPTION_KEY = "another-secret-encryption-key-0123456789";
    try {
      expect(verifyUnsubscribeToken(token)).toBeNull();
    } finally {
      process.env.SECRET_ENCRYPTION_KEY = prev;
    }
  });
  it("keeps verifying a link signed under the previous key after a rotation", () => {
    const prev = process.env.SECRET_ENCRYPTION_KEY;
    const oldKey = "o".repeat(40);
    const newKey = "n".repeat(40);
    try {
      process.env.SECRET_ENCRYPTION_KEY = oldKey;
      const token = signUnsubscribeToken(A);
      process.env.SECRET_ENCRYPTION_KEY = `${newKey},${oldKey}`;
      expect(verifyUnsubscribeToken(token)).toBe(A);
      expect(signUnsubscribeToken(A)).not.toBe(token); // new links use the current key
      const forged = token.slice(0, -1) + (token.endsWith("A") ? "B" : "A");
      expect(verifyUnsubscribeToken(forged)).toBeNull();
      process.env.SECRET_ENCRYPTION_KEY = newKey;
      expect(verifyUnsubscribeToken(token)).toBeNull();
    } finally {
      process.env.SECRET_ENCRYPTION_KEY = prev;
    }
  });
  it("fails loudly without a key", () => {
    const prev = process.env.SECRET_ENCRYPTION_KEY;
    delete process.env.SECRET_ENCRYPTION_KEY;
    try {
      expect(() => signUnsubscribeToken(A)).toThrow(/SECRET_ENCRYPTION_KEY/);
      expect(() => encryptWebhookSecret("s")).toThrow(/SECRET_ENCRYPTION_KEY/);
    } finally {
      process.env.SECRET_ENCRYPTION_KEY = prev;
    }
  });
});

describe("resolveWebhookSecret", () => {
  it("decrypts the encrypted column", () => {
    const enc = encryptWebhookSecret("s3cret");
    expect(enc).not.toContain("s3cret");
    expect(resolveWebhookSecret({ webhookSecretEncrypted: enc })).toBe("s3cret");
  });
  it("returns null when no secret is stored", () => {
    expect(resolveWebhookSecret({ webhookSecretEncrypted: null })).toBeNull();
  });
});
