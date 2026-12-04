/**
 * Key id and rotation tests for secret-crypto. Keep in step with
 * app/src/lib/security/secret-crypto.rotation.spec.ts: both services read the same rows.
 */
import {
  decryptSecret,
  encryptSecret,
  reencryptSecret,
  type SecretEnvelope,
} from './secret-crypto';

const KEY_ENV = 'SECRET_ENCRYPTION_KEY';
const OLD_KEY = 'a'.repeat(32);
const NEW_KEY = 'b'.repeat(32);
const THIRD_KEY = 'c'.repeat(32);

// Produced by the encryption code before key ids existed, under OLD_KEY (no kid field).
const LEGACY_PAYLOAD =
  'eyJ2IjoxLCJpdiI6IktNQUh4Ym00OXhOQ2gvR0IiLCJ0YWciOiJkb1U5bXJMd1J5MHVwZVBZTjd5VXd3PT0iLCJkYXRhIjoiZHB4WWh5K3lwNllwUFJ0QW1BPT0ifQ==';
const LEGACY_CTX_PAYLOAD =
  'eyJ2IjoxLCJpdiI6IkdwWk5Eb29GYm5wNU9vQ2wiLCJ0YWciOiJ5SW5DLzc0ZXZtME8yQ0RsYW8vWmtnPT0iLCJkYXRhIjoiYTM5Y3BVM091ejdXNUE9PSJ9';

const legacy = (payload: string, context?: string): SecretEnvelope => ({
  encrypted: true,
  version: 1,
  payload,
  context,
});

const parse = (envelope: SecretEnvelope) =>
  JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf8'));
const withPayload = (
  envelope: SecretEnvelope,
  edit: (raw: Record<string, unknown>) => void,
): SecretEnvelope => {
  const raw = parse(envelope);
  edit(raw);
  return {
    ...envelope,
    payload: Buffer.from(JSON.stringify(raw), 'utf8').toString('base64'),
  };
};

describe('secret-crypto key ids and rotation', () => {
  const original = process.env[KEY_ENV];

  beforeEach(() => {
    process.env[KEY_ENV] = OLD_KEY;
  });
  afterAll(() => {
    if (original === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = original;
  });

  describe('legacy ciphertext (no key id)', () => {
    it('decrypts with the current key, with and without a context', () => {
      expect(parse(legacy(LEGACY_PAYLOAD)).kid).toBeUndefined();
      expect(decryptSecret(legacy(LEGACY_PAYLOAD))).toBe('legacy-secret');
      expect(decryptSecret(legacy(LEGACY_CTX_PAYLOAD, 'org:1'))).toBe(
        'legacy-ctx',
      );
    });

    it('decrypts from the previous key after the key is rotated', () => {
      process.env[KEY_ENV] = `${NEW_KEY},${OLD_KEY}`;
      expect(decryptSecret(legacy(LEGACY_PAYLOAD))).toBe('legacy-secret');
    });

    it('fails when the key that wrote it is not configured', () => {
      process.env[KEY_ENV] = NEW_KEY;
      expect(() => decryptSecret(legacy(LEGACY_PAYLOAD))).toThrow();
    });
  });

  describe('new ciphertext', () => {
    it('records an 8 hex key id and round-trips', () => {
      const envelope = encryptSecret('value', { context: 'ctx' });
      expect(parse(envelope).kid).toMatch(/^[0-9a-f]{8}$/);
      expect(parse(envelope).v).toBe(1);
      expect(decryptSecret(envelope)).toBe('value');
    });

    it('gives different keys different ids and equal keys equal ids', () => {
      const a = parse(encryptSecret('v')).kid;
      expect(parse(encryptSecret('v')).kid).toBe(a);
      process.env[KEY_ENV] = NEW_KEY;
      expect(parse(encryptSecret('v')).kid).not.toBe(a);
    });

    it('never writes the key material into the envelope', () => {
      const serialized = JSON.stringify(encryptSecret('v'));
      expect(serialized).not.toContain(OLD_KEY);
      expect(Buffer.from(parse(encryptSecret('v')).kid)).toHaveLength(8);
    });
  });

  describe('rotation', () => {
    it('writes with the current key and still reads the previous key', () => {
      const oldEnvelope = encryptSecret('old-value');
      process.env[KEY_ENV] = `${NEW_KEY},${OLD_KEY}`;

      const fresh = encryptSecret('new-value');
      expect(parse(fresh).kid).not.toBe(parse(oldEnvelope).kid);
      expect(decryptSecret(fresh)).toBe('new-value');
      expect(decryptSecret(oldEnvelope)).toBe('old-value');
    });

    it('tolerates whitespace around the list and a repeated key', () => {
      process.env[KEY_ENV] = `${NEW_KEY} , ${NEW_KEY}`;
      expect(decryptSecret(encryptSecret('v'))).toBe('v');
    });

    it('fails with the wrong key (key id not configured)', () => {
      const envelope = encryptSecret('value');
      process.env[KEY_ENV] = NEW_KEY;
      expect(() => decryptSecret(envelope)).toThrow('not configured');
    });

    it('drops the key that is two rotations old', () => {
      const envelope = encryptSecret('value');
      process.env[KEY_ENV] = `${NEW_KEY},${OLD_KEY}`;
      process.env[KEY_ENV] = `${THIRD_KEY},${NEW_KEY}`;
      expect(() => decryptSecret(envelope)).toThrow('not configured');
    });

    it('rejects more than a current and one previous key', () => {
      process.env[KEY_ENV] = [NEW_KEY, OLD_KEY, THIRD_KEY].join(',');
      expect(() => encryptSecret('v')).toThrow('at most the current key');
    });

    it('keeps a legacy key that contains a comma as a single key', () => {
      const key = `${'x'.repeat(20)},${'y'.repeat(20)}`;
      process.env[KEY_ENV] = key;
      const envelope = encryptSecret('v');
      expect(decryptSecret(envelope)).toBe('v');
    });
  });

  it('reads key-less ciphertext written under a legacy key that looks like a list', () => {
    // An old install used the whole value "<64 hex>,<32 chars>" as one utf8 key, whose first
    // 32 bytes are the first 32 characters; the same bytes come from this 32-char key.
    process.env[KEY_ENV] = 'ab'.repeat(16);
    const envelope = withPayload(encryptSecret('v'), (raw) => delete raw.kid);
    process.env[KEY_ENV] = `${'ab'.repeat(32)},${'c'.repeat(32)}`;
    expect(decryptSecret(envelope)).toBe('v');
  });

  it('reads key-less ciphertext written under a legacy key stored with trailing whitespace', () => {
    // The old code never trimmed a single key, so "<64 hex>\n" was utf8 and its first 32
    // characters were the key; trimming it as a list part would hex-decode it instead.
    process.env[KEY_ENV] = 'ab'.repeat(16);
    const envelope = withPayload(encryptSecret('v'), (raw) => delete raw.kid);
    process.env[KEY_ENV] = `${NEW_KEY},${'ab'.repeat(32)}\n`;
    expect(decryptSecret(envelope)).toBe('v');
  });

  it.each([
    `${NEW_KEY},`,
    `${NEW_KEY}, `,
    `,${NEW_KEY}`,
    `${NEW_KEY},,${OLD_KEY}`,
  ])('rejects a list with an empty key: %j', (value) => {
    process.env[KEY_ENV] = value;
    expect(() => encryptSecret('v')).toThrow(/empty key/);
  });

  describe('tamper detection', () => {
    it.each(['iv', 'tag', 'data'])('rejects a modified %s', (field) => {
      const envelope = withPayload(encryptSecret('value'), (raw) => {
        const bytes = Buffer.from(raw[field] as string, 'base64');
        bytes[0] ^= 0xff;
        raw[field] = bytes.toString('base64');
      });
      expect(() => decryptSecret(envelope)).toThrow();
    });

    it('rejects a key id swapped to the other configured key', () => {
      const oldEnvelope = encryptSecret('value');
      process.env[KEY_ENV] = `${NEW_KEY},${OLD_KEY}`;
      const newKid = parse(encryptSecret('x')).kid;
      const forged = withPayload(oldEnvelope, (raw) => {
        raw.kid = newKid;
      });
      expect(() => decryptSecret(forged)).toThrow();
    });

    it('rejects a truncated auth tag', () => {
      const forged = withPayload(encryptSecret('value'), (raw) => {
        raw.tag = Buffer.from(raw.tag as string, 'base64')
          .subarray(0, 4)
          .toString('base64');
      });
      expect(() => decryptSecret(forged)).toThrow();
    });

    it('rejects a changed context', () => {
      const envelope = encryptSecret('value', { context: 'org:1' });
      expect(() => decryptSecret(envelope, { context: 'org:2' })).toThrow();
    });
  });

  describe('key id parsing', () => {
    it.each([
      ['empty', ''],
      ['too short', 'abcdef0'],
      ['too long', 'abcdef012'],
      ['upper case', 'ABCDEF01'],
      ['not hex', 'zzzzzzzz'],
      ['a number', 12345678],
      ['null', null],
      ['an object', {}],
    ])('rejects a key id that is %s', (_name, kid) => {
      const forged = withPayload(encryptSecret('v'), (raw) => {
        raw.kid = kid;
      });
      expect(() => decryptSecret(forged)).toThrow('Invalid encrypted payload');
    });

    it('rejects an unknown but well-formed key id', () => {
      const forged = withPayload(encryptSecret('v'), (raw) => {
        raw.kid = '00000000';
      });
      expect(() => decryptSecret(forged)).toThrow('not configured');
    });

    it('treats a missing key id as legacy and a malformed payload as invalid', () => {
      expect(() =>
        decryptSecret({ encrypted: true, version: 1, payload: 'bm90LWpzb24=' }),
      ).toThrow();
      expect(() => decryptSecret({} as SecretEnvelope)).toThrow(
        'Invalid encrypted envelope',
      );
    });
  });

  describe('reencryptSecret', () => {
    it('moves an old-key envelope to the current key, keeping context', () => {
      const oldEnvelope = encryptSecret('value', { context: 'org:1' });
      process.env[KEY_ENV] = `${NEW_KEY},${OLD_KEY}`;

      const rewritten = reencryptSecret(oldEnvelope);
      expect(rewritten).not.toBeNull();
      expect(rewritten?.context).toBe('org:1');

      process.env[KEY_ENV] = NEW_KEY; // previous key no longer needed
      expect(decryptSecret(rewritten as SecretEnvelope)).toBe('value');
    });

    it('upgrades legacy ciphertext', () => {
      process.env[KEY_ENV] = `${NEW_KEY},${OLD_KEY}`;
      const rewritten = reencryptSecret(
        legacy(LEGACY_PAYLOAD),
      ) as SecretEnvelope;
      expect(parse(rewritten).kid).toMatch(/^[0-9a-f]{8}$/);
      process.env[KEY_ENV] = NEW_KEY;
      expect(decryptSecret(rewritten)).toBe('legacy-secret');
    });

    it('returns null when already on the current key', () => {
      expect(reencryptSecret(encryptSecret('v'))).toBeNull();
    });

    it('throws when the envelope cannot be decrypted', () => {
      const envelope = encryptSecret('v');
      process.env[KEY_ENV] = NEW_KEY;
      expect(() => reencryptSecret(envelope)).toThrow();
    });
  });
});
