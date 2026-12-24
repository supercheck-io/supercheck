import * as zlib from 'zlib';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  createSecretStream,
  maskSecrets,
  readZip,
  scrubSecretsFromReportDir,
  withEncodedSecretsBlob,
  LIVE_CONSOLE_MAX_CHARS,
} from './secret-stream';

describe('secret console stream', () => {
  it('redacts a secret split at every possible transport boundary and flushes its tail', async () => {
    const secret = 'private-token';
    for (let split = 1; split < secret.length; split++) {
      const chunks: string[] = [];
      const stream = createSecretStream({ TOKEN: secret }, async (text) => {
        chunks.push(text);
      });
      await stream.write(`before ${secret.slice(0, split)}`);
      await stream.write(`${secret.slice(split)} after`);
      await stream.flush();
      expect(chunks.join('')).toBe('before [SECRET] after');
    }
  });
  it('does not hold live output back for the length of a long secret', async () => {
    const blob = 'eyJ'.concat('A'.repeat(1500));
    const chunks: string[] = [];
    const stream = createSecretStream(
      { TOKEN: 'private-token', 'encoded secrets': blob },
      async (text) => {
        chunks.push(text);
      },
    );
    await stream.write('step 1 done\n');
    expect(chunks.join('')).toBe('step 1 done\n');
    await stream.write(`dump ${blob.slice(0, 40)}`);
    expect(chunks.join('')).toBe('step 1 done\ndump ');
    await stream.write(`${blob.slice(40)}\n`);
    await stream.flush();
    expect(chunks.join('')).toBe('step 1 done\ndump [SECRET]\n');
  });
  it('forwards immediately without secrets and handles overlapping values', async () => {
    const emit = jest.fn(async () => undefined);
    const plain = createSecretStream({}, emit);
    await plain.write('hello');
    expect(emit).toHaveBeenCalledWith('hello');
    const chunks: string[] = [];
    const stream = createSecretStream(
      { A: 'abc', B: 'bcdef' },
      async (text) => {
        chunks.push(text);
      },
    );
    await stream.write('abcdef');
    await stream.write(' xyz');
    await stream.flush();
    expect(chunks.join('')).not.toContain('abc');
    expect(chunks.join('')).not.toContain('bcdef');
  });
});

describe('scrubSecretsFromReportDir', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'scrub-'));
  });
  afterEach(() => fsp.rm(dir, { recursive: true, force: true }));
  const secrets = { TOKEN: 'a&b<c>"d\'e-secret' };
  // A real zip (deflated report.json and a data file), as the HTML reporter embeds it.
  const FIXTURE_ZIP =
    'UEsDBBQAAAAIACYTc10dcW7mSgAAAEkAAAALAAAAcmVwb3J0Lmpzb26rVkotKsovKlayiq5Wyk0tLk5MT1WyUgpKTU7NLEtNsVJwSk0sSi1SKM7WzQEK6BanJhellugaGhmbmCok5qUo5OYXpSrVxtYCAFBLAwQUAAAACAAmE3NdvUreChQAAAASAAAACwAAAGFiYzEyMy5qc29uq1YqLknJLy1RslJKzklNzFOqBQBQSwECFAMUAAAACAAmE3NdHXFu5koAAABJAAAACwAAAAAAAAAAAAAAgAEAAAAAcmVwb3J0Lmpzb25QSwECFAMUAAAACAAmE3NdvUreChQAAAASAAAACwAAAAAAAAAAAAAAgAFzAAAAYWJjMTIzLmpzb25QSwUGAAAAAAIAAgByAAAAsAAAAAAA';

  it('leaves bundled .js/.css untouched but scrubs raw and entity-escaped text', async () => {
    const bundle = 'var secret = "a&b<c>\\"d\'e-secret";';
    await fsp.writeFile(path.join(dir, 'app.js'), bundle);
    await fsp.writeFile(path.join(dir, 'app.css'), bundle);
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      `raw a&b<c>"d'e-secret / esc a&amp;b&lt;c&gt;&quot;d&#39;e-secret`,
    );
    await scrubSecretsFromReportDir(dir, secrets);
    expect(await fsp.readFile(path.join(dir, 'app.js'), 'utf8')).toBe(bundle);
    expect(await fsp.readFile(path.join(dir, 'app.css'), 'utf8')).toBe(bundle);
    expect(await fsp.readFile(path.join(dir, 'index.html'), 'utf8')).toBe(
      'raw [SECRET] / esc [SECRET]',
    );
  });

  it('scrubs secrets inside the zip Playwright embeds in index.html', async () => {
    const zip = FIXTURE_ZIP;
    const page = (b64: string) =>
      `<html></html>\n<template id="playwrightReportBase64">data:application/zip;base64,${b64}</template>`;
    await fsp.writeFile(path.join(dir, 'index.html'), page(zip));
    await scrubSecretsFromReportDir(dir, { KEY: 'sk-live-secret-12345' });
    const html = await fsp.readFile(path.join(dir, 'index.html'), 'utf8');
    const embedded = /base64,([A-Za-z0-9+/=]+)<\/template>/.exec(html)![1];
    const entries = readZip(Buffer.from(embedded, 'base64'));
    expect(entries.map((e) => e.name.toString())).toEqual([
      'report.json',
      'abc123.json',
    ]);
    expect(entries[0].data.toString()).toBe(
      '{"errors":[{"message":"Received: Bearer [SECRET] and more"}]}',
    );
    expect(entries[1].data.toString()).toBe('{"stdout":"clean"}');
    // The page around the blob is scrubbed too, and the blob itself is left alone.
    expect(html).toContain('<html></html>');
  });

  it('scrubs a page that inlines Playwright report.js, which names the template id too', async () => {
    const reportJs = await fsp.readFile(
      path.join(
        path.dirname(require.resolve('playwright-core/package.json')),
        'lib/vite/htmlReport/report.js',
      ),
      'utf8',
    );
    expect(reportJs).toContain('playwrightReportBase64');
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      `<script>${reportJs}</script>\n<template id="playwrightReportBase64">data:application/zip;base64,${FIXTURE_ZIP}</template>`,
    );
    await scrubSecretsFromReportDir(dir, { KEY: 'sk-live-secret-12345' });
    const html = await fsp.readFile(path.join(dir, 'index.html'), 'utf8');
    const embedded = /base64,([A-Za-z0-9+/=]+)<\/template>/.exec(html)![1];
    expect(readZip(Buffer.from(embedded, 'base64'))[0].data.toString()).toBe(
      '{"errors":[{"message":"Received: Bearer [SECRET] and more"}]}',
    );
  });

  it('fails closed when the embedded report zip is corrupt', async () => {
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      '<template id="playwrightReportBase64">data:application/zip;base64,AAAA</template>',
    );
    await expect(scrubSecretsFromReportDir(dir, secrets)).rejects.toThrow();
  });

  it('fails closed on a zip whose entries share one huge local entry', async () => {
    // One 100 MB entry (tiny deflated) listed four times in the central directory: 400 MB if inflated per entry.
    const data = zlib.deflateRawSync(Buffer.alloc(100 * 1024 * 1024));
    const name = Buffer.from('a.json');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt16LE(name.length, 28);
    const directory = Buffer.concat(
      Array(4).fill(Buffer.concat([entry, name])),
    );
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(4, 10);
    end.writeUInt32LE(local.length + name.length + data.length, 16);
    const zip = Buffer.concat([local, name, data, directory, end]);
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      `<template id="playwrightReportBase64">data:application/zip;base64,${zip.toString('base64')}</template>`,
    );
    await expect(scrubSecretsFromReportDir(dir, secrets)).rejects.toThrow(
      /too large|Cannot create a buffer/i,
    );
  });

  it('fails closed when the report markup is not recognised', async () => {
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      '<script>window.playwrightReportBase64 = "data:application/zip;base64,AAAA";</script>',
    );
    await expect(scrubSecretsFromReportDir(dir, secrets)).rejects.toThrow(
      'not recognised',
    );
  });

  it('fails closed when the report has more than one embedded zip', async () => {
    const tpl =
      '<template id="playwrightReportBase64">data:application/zip;base64,AAAA</template>';
    await fsp.writeFile(path.join(dir, 'index.html'), tpl + tpl);
    await expect(scrubSecretsFromReportDir(dir, secrets)).rejects.toThrow(
      'more than one embedded zip',
    );
  });

  it('fails closed when a Playwright index.html is too large to scrub', async () => {
    const big = path.join(dir, 'index.html');
    await fsp.writeFile(big, '<template id="playwrightReportBase64">');
    await fsp.truncate(big, 101 * 1024 * 1024);
    await expect(scrubSecretsFromReportDir(dir, secrets)).rejects.toThrow(
      'too large to scrub',
    );
  });

  it('skips an oversized index.html without the Playwright marker (a k6 dashboard)', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const big = path.join(dir, 'index.html');
    await fsp.writeFile(big, '');
    await fsp.truncate(big, 101 * 1024 * 1024);
    await expect(
      scrubSecretsFromReportDir(dir, secrets),
    ).resolves.toBeUndefined();
    warn.mockRestore();
  });

  it('still scrubs plain text of an index.html with no embedded report', async () => {
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      'dashboard a&b<c>"d\'e-secret',
    );
    await scrubSecretsFromReportDir(dir, secrets);
    expect(await fsp.readFile(path.join(dir, 'index.html'), 'utf8')).toBe(
      'dashboard [SECRET]',
    );
  });

  it('skips oversized text files with a warning instead of throwing', async () => {
    const warn = jest
      .spyOn(console, 'warn')
      .mockImplementation(() => undefined);
    const big = path.join(dir, 'big.html');
    await fsp.writeFile(big, '');
    await fsp.truncate(big, 21 * 1024 * 1024);
    await expect(
      scrubSecretsFromReportDir(dir, secrets),
    ).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('big.html'));
    warn.mockRestore();
  });
});

describe('withEncodedSecretsBlob', () => {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');

  it('adds the encoded secrets map so an env dump is redacted', () => {
    const blob = b64({ TOKEN: 'super-secret-value' });
    const secrets = withEncodedSecretsBlob(
      { TOKEN: 'super-secret-value' },
      { SUPERCHECK_SECRETS_B64: blob },
    );
    expect(Object.values(secrets)).toEqual(['super-secret-value', blob]);
  });

  it('leaves the map alone when the run has no secrets', () => {
    // base64 of {} is "e30=": redacting it would mangle unrelated output.
    expect(
      withEncodedSecretsBlob({}, { SUPERCHECK_SECRETS_B64: b64({}) }),
    ).toEqual({});
    expect(withEncodedSecretsBlob({ A: 'x' }, undefined)).toEqual({ A: 'x' });
  });
});

describe('maskSecrets', () => {
  it('masks every character of every occurrence, also where secrets overlap or repeat', () => {
    // All texts of 9 characters and secrets of up to 5 over two letters, against a plain search at every position.
    const words = (length: number) =>
      Array.from({ length: 2 ** length }, (_, n) =>
        n
          .toString(2)
          .padStart(length, '0')
          .replace(/0/g, 'a')
          .replace(/1/g, 'b'),
      );
    const secrets = [1, 2, 3, 4, 5].flatMap(words);
    const expected = (text: string, used: string[]) => {
      const chars = [...text];
      for (const secret of used)
        for (let i = 0; i <= text.length - secret.length; i++)
          if (text.startsWith(secret, i)) chars.fill('*', i, i + secret.length);
      return chars.join('').replace(/\*+/g, '[SECRET]');
    };
    for (const text of words(9))
      secrets.forEach((secret, i) => {
        const used = [secret, secrets[(i * 7 + 3) % secrets.length]];
        for (const list of [[secret], used])
          if (maskSecrets(text, list) !== expected(text, list))
            throw new Error(`${text} with ${list.join()}`);
      });
    expect(maskSecrets('a.b 31 a.b', ['a.b', ''])).toBe('[SECRET] 31 [SECRET]');
    expect(maskSecrets('', ['a'])).toBe('');
  });

  it('stays fast for a long repetitive secret in long output', () => {
    const text = 'a'.repeat(2 * 1024 * 1024);
    const started = performance.now();
    expect(maskSecrets(text, ['a'.repeat(8192)])).toBe('[SECRET]');
    // About 20 ms; comparing the secret again at every position takes seconds.
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

it('stops live output at the limit, says so once, and still hides secrets until then', async () => {
  const sent: string[] = [];
  const stream = createSecretStream({ TOKEN: 'private-token' }, (text) => {
    sent.push(text);
    return Promise.resolve();
  });
  await stream.write('private-token ');
  const chunk = 'x'.repeat(64 * 1024);
  for (let i = 0; i < 400; i++) await stream.write(chunk);
  await stream.write('private-token');
  await stream.flush();
  const all = sent.join('');
  expect(all.startsWith('[SECRET] ')).toBe(true);
  expect(all).not.toContain('private-token');
  expect(all.length).toBeLessThan(LIVE_CONSOLE_MAX_CHARS + 2 * chunk.length);
  expect(all.match(/live output stopped/g)).toHaveLength(1);
  expect(all.endsWith('the run continues]\n')).toBe(true);
});
