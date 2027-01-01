import * as zlib from 'zlib';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  createSecretStream,
  readZip,
  OUTPUT_TRUNCATED_NOTE,
  redactConsoleText,
  scrubJson,
  scrubSecretsFromReportDir,
  withEncodedSecretsBlob,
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

  it('scrubs secrets that overlap', async () => {
    const overlapping = { A: 'first-shared', B: 'shared-end', C: 'x/first' };
    const text = 'GET /x/first-shared-end ok';
    for (const file of ['index.html', 'report.json'])
      await fsp.writeFile(path.join(dir, file), text);
    await scrubSecretsFromReportDir(dir, overlapping);
    for (const file of ['index.html', 'report.json'])
      expect(await fsp.readFile(path.join(dir, file), 'utf8')).toBe(
        'GET /[SECRET] ok',
      );
  });

  it('scrubs a secret with colour codes inside it, as Playwright shows the part of a value that differs', async () => {
    const token = { TOKEN: 'tok-8f3kd92jQx71' };
    const message =
      'Expected: \u001b[32m"tok-8f3k\u001b[7mZ\u001b[27m92jQx71"\u001b[39m\nReceived: \u001b[31m"tok-8f3k\u001b[7md\u001b[27m92jQx71"\u001b[39m';
    const masked = message.replace(/tok-8f3k\S{4}d\S{5}92jQx71/, '[SECRET]');
    const long = '\u001b[1m'.repeat(1000);
    const files = {
      'report.json': [
        JSON.stringify({ message }),
        JSON.stringify({ message: masked }),
      ],
      'error.txt': [message, masked],
      'long.txt': [
        `a tok-${long}8f3kd92jQx71 b ${long}`,
        `a [SECRET] b ${long}`,
      ],
      // Long texts are searched in parts of this size.
      'border.txt': [
        `${'x'.repeat(1024 * 1024 - 8)}tok-8f3k\u001b[7md\u001b[27m92jQx71 b`,
        `${'x'.repeat(1024 * 1024 - 8)}[SECRET] b`,
      ],
      'clean.json': [JSON.stringify({ long }), JSON.stringify({ long })],
    };
    for (const [file, [text]] of Object.entries(files))
      await fsp.writeFile(path.join(dir, file), text);
    await scrubSecretsFromReportDir(dir, token);
    for (const [file, [, expected]] of Object.entries(files))
      expect(await fsp.readFile(path.join(dir, file), 'utf8')).toBe(expected);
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

  it.each([
    ['index.html', 101], // a k6 dashboard: no Playwright marker
    ['report.html', 101], // the same dashboard, under the name the app opens
    ['big.txt', 21],
    ['summary.json', 21],
  ])('stores a note in place of a %s of %i MB', async (name, size) => {
    const big = path.join(dir, name);
    await fsp.writeFile(big, secrets.TOKEN);
    await fsp.truncate(big, size * 1024 * 1024);
    await scrubSecretsFromReportDir(dir, secrets);
    const stored = await fsp.readFile(big, 'utf8');
    const note = `This file is larger than ${size - 1} MB, so it was not stored: it could not be checked for secret values.`;
    expect(name.endsWith('.json') ? JSON.parse(stored) : stored).toEqual(
      name.endsWith('.json') ? { error: note } : note,
    );
  });

  it('scrubs a text attachment whatever its extension, and leaves a binary one alone', async () => {
    // Playwright: text/csv gives .csv, application/problem+json gives .dat.
    const text = `é,${secrets.TOKEN}`;
    // The sample ends in the middle of the last character.
    const long = 'a'.repeat(8191) + text;
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 13]),
      Buffer.from(secrets.TOKEN),
    ]);
    const pdf = Buffer.concat([
      Buffer.from('%PDF-1.7\n%'),
      Buffer.from([0xe2, 0xe3, 0xcf, 0xd3]),
      Buffer.from(secrets.TOKEN),
    ]);
    const put = (name: string, data: string | Buffer) =>
      fsp.writeFile(path.join(dir, name), data);
    await put('a.csv', text);
    await put('b.dat', long);
    await put('c.png', png);
    await put('d.pdf', pdf);
    await put('empty.log', '');
    // Windows-1252, with the secret as a quoted field.
    await put(
      'old.csv',
      Buffer.from(`café,"${secrets.TOKEN.replace(/"/g, '""')}"`, 'latin1'),
    );
    await fsp.mkdir(path.join(dir, 'data'));
    await put('data/e.js', text);
    await scrubSecretsFromReportDir(dir, secrets);
    const read = (name: string) => fsp.readFile(path.join(dir, name));
    expect((await read('a.csv')).toString()).toBe('é,[SECRET]');
    expect((await read('old.csv')).toString()).toContain('"[SECRET]"');
    expect((await read('data/e.js')).toString()).toBe('é,[SECRET]');
    expect((await read('b.dat')).toString()).toBe(
      `${'a'.repeat(8191)}é,[SECRET]`,
    );
    expect(await read('c.png')).toEqual(png);
    expect(await read('d.pdf')).toEqual(pdf);
    expect(await read('empty.log')).toHaveLength(0);
  });

  it('stores a note in place of a large text attachment, not of a large video', async () => {
    const size = 21 * 1024 * 1024;
    await fsp.writeFile(path.join(dir, 'a.dat'), Buffer.alloc(size, 'a'));
    await fsp.writeFile(path.join(dir, 'b.webm'), Buffer.alloc(size));
    await scrubSecretsFromReportDir(dir, secrets);
    expect(await fsp.readFile(path.join(dir, 'a.dat'), 'utf8')).toContain(
      'was not stored',
    );
    expect((await fsp.stat(path.join(dir, 'b.webm'))).size).toBe(size);
  });

  it('keeps a large file when the project has no secrets', async () => {
    const big = path.join(dir, 'big.txt');
    await fsp.writeFile(big, 'text');
    await fsp.truncate(big, 21 * 1024 * 1024);
    await scrubSecretsFromReportDir(dir, {});
    expect((await fsp.stat(big)).size).toBe(21 * 1024 * 1024);
  });
});

describe('scrubJson', () => {
  it('stays fast on many short texts with an escape', () => {
    const checks = Array.from({ length: 5_000 }, (_, i) => `\u001b[31m${i}`);
    const start = performance.now();
    expect(scrubJson(checks, { A: 'token-alpha' })).toEqual(checks);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  const secrets = { A: 'token-alpha', B: 'token-bravo', C: 'metrics' };

  it('keeps every entry whose name differs only in a secret', () => {
    expect(
      scrubJson(
        {
          'time{t:token-alpha}': 1,
          'time{t:token-bravo}': 2,
          'time{t:[SECRET]} (2)': 3,
          time: 4,
        },
        secrets,
      ),
    ).toEqual({
      'time{t:[SECRET]}': 1,
      'time{t:[SECRET]} (2)': 2,
      'time{t:[SECRET]} (2) (2)': 3,
      time: 4,
    });
  });

  it("keeps the format's own names, and only in their place", () => {
    expect(
      scrubJson(
        {
          metrics: { 'my metrics': 'metrics', metrics: 1, count: 2 },
          checks: { metrics: { metrics: 3 } },
          list: [{ metrics: 4 }],
        },
        secrets,
        { metrics: { count: {} } },
      ),
    ).toEqual({
      metrics: { 'my [SECRET]': '[SECRET]', '[SECRET]': 1, count: 2 },
      checks: { '[SECRET]': { '[SECRET]': 3 } },
      list: [{ '[SECRET]': 4 }],
    });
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

describe('redactConsoleText', () => {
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
          if (
            redactConsoleText(text, Object.fromEntries(list.entries())) !==
            expected(text, list)
          )
            throw new Error(`${text} with ${list.join()}`);
      });
    expect(redactConsoleText('a.b 31 a.b', { A: 'a.b', B: '' })).toBe(
      '[SECRET] 31 [SECRET]',
    );
    expect(redactConsoleText('', { A: 'a' })).toBe('');
  });

  it('stays fast for a long repetitive secret in long output', () => {
    const text = 'a'.repeat(2 * 1024 * 1024);
    const started = performance.now();
    expect(redactConsoleText(text, { A: 'a'.repeat(8192) })).toBe('[SECRET]');
    // About 60 ms; comparing the secret again at every position takes about 7 seconds.
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('stays fast for long output with many colour codes', () => {
    const text = '\u001b[32mok\u001b[39m step\n'.repeat(50_000);
    const started = performance.now();
    expect(redactConsoleText(text, { A: 'token123' })).toBe(text);
    // About 50 ms; searching for the next secret again at every code takes tens of seconds.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it.each([
    ['URL', 'https://x.test/?k=p%40ss%20w%2Frd! end'],
    ['lower-case URL', 'https://x.test/?k=p%40ss%20w%2frd! end'],
    ['query string', 'https://x.test/?k=p%40ss+w%2Frd%21 end'],
    ['base64', 'Basic cEBzcyB3L3JkIQ== end'],
    ['unpadded base64', 'Basic cEBzcyB3L3JkIQ end'],
  ])('masks a secret that is %s encoded', (_name, text) => {
    const out = redactConsoleText(text, { PASSWORD: 'p@ss w/rd!' });
    expect(out).toMatch(/^(https:\/\/x\.test\/\?k=|Basic )\[SECRET\] end$/);
  });

  it.each(['base64', 'base64url'] as const)(
    'masks a secret inside a longer text that is %s encoded, as in a basic login header',
    (encoding) => {
      const secret = 'p>ss?w0rd~~é';
      for (const before of ['', 'u:', 'me:', 'user:'])
        for (const after of ['', '\n', ':x', ':xy']) {
          const text = Buffer.from(before + secret + after).toString(encoding);
          const out = redactConsoleText(`Basic ${text} end`, { T: secret });
          expect(out).toMatch(/^Basic [\w+/-]*\[SECRET\][\w+/=-]* end$/);
          // What stays decodes to the text around the secret and at most a part of one character on each side.
          const [head, tail] = out.slice(6, -4).split('[SECRET]');
          expect(head.length).toBeLessThanOrEqual(
            Math.ceil((Buffer.byteLength(before) * 8) / 6),
          );
          expect(tail.replace(/=+$/, '').length).toBeLessThanOrEqual(
            Math.ceil((Buffer.byteLength(after) * 8) / 6) + 1,
          );
        }
    },
  );

  it('does not look for a short secret inside longer encoded text', () => {
    // "test1" inside "a test1" would be the five characters "ZXN0M".
    const text = Buffer.from('a test1').toString('base64');
    expect(redactConsoleText(text, { T: 'test1' })).toBe(text);
  });

  it('masks unpadded base64 that has characters base64url replaces', () => {
    expect(redactConsoleText('fn5+YWJjZA end', { T: '~~~abcd' })).toBe(
      '[SECRET] end',
    );
  });

  it('does not mask ordinary words for the encoded form of a very short secret', () => {
    expect(redactConsoleText('RabbitMQ 1', { FLAG: '1' })).toBe(
      'RabbitMQ [SECRET]',
    );
  });

  it.each([
    ['Hunter2pass', '\u001b[Hunter2pass end', '\u001b[[SECRET] end'],
    ['mysecret', '\u001b[31mysecret end', '\u001b[31[SECRET] end'],
    ['[Abc12345', '\u001b[Abc12345 end', '\u001b[SECRET] end'],
    ['123456', '\u001b[123456m end', '\u001b[[SECRET]m end'],
  ])(
    'masks %s where a broken escape takes in its start',
    (secret, text, out) => {
      expect(redactConsoleText(text, { T: secret })).toBe(out);
    },
  );

  it('masks a secret with colour codes inside it and leaves other colours alone', () => {
    const mask = (text: string) => redactConsoleText(text, { T: 'token123' });
    expect(mask('\u001b[32mok\u001b[39m token\u001b[31m123 end')).toBe(
      '\u001b[32mok\u001b[39m [SECRET]\u001b[0m end',
    );
    expect(mask('\u001b[31mtoken123\u001b[39m end')).toBe(
      '\u001b[31m[SECRET]\u001b[39m end',
    );
  });
});

describe('live console output', () => {
  const live = async (secrets: Record<string, string>, chunks: string[]) => {
    const out: string[] = [];
    const stream = createSecretStream(secrets, async (text) => {
      out.push(text);
    });
    for (const chunk of chunks) await stream.write(chunk);
    await stream.flush();
    return out.join('');
  };

  it('is masked like the stored output wherever the chunks are cut', async () => {
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    // The quote matters: its other encoded forms do not start with the character itself.
    const parts = ['a', 'b', '"', '1', 'm', '[', '\u001b', '\u001b[31m'];
    const word = (length: number) =>
      Array.from({ length }, () => parts[random(parts.length)]).join('');
    for (let n = 0; n < 4000; n++) {
      const secrets = {
        A: word(1 + random(4)),
        B: word(1 + random(5)),
      };
      const text = word(16);
      const chunks: string[] = [];
      for (let at = 0; at < text.length;) {
        const size = 1 + random(6);
        chunks.push(text.slice(at, at + size));
        at += size;
      }
      const stored = redactConsoleText(text, secrets);
      if ((await live(secrets, chunks)) !== stored)
        throw new Error(JSON.stringify({ secrets, chunks, stored }));
    }
  });

  it('masks an encoded secret cut between two chunks', async () => {
    expect(
      await live({ T: 'p@ss/word' }, ['GET /?t=p%40ss', '%2Fword HTTP']),
    ).toBe('GET /?t=[SECRET] HTTP');
  });

  it('shows text at once that cannot become a secret, also after a masked one', async () => {
    const out: string[] = [];
    const stream = createSecretStream({ T: 'aa' }, async (text) => {
      out.push(text);
    });
    await stream.write('x aaaaaa');
    expect(out.join('')).toBe('x [SECRET]');
    await stream.write('a\u001b[0m done');
    expect(out.join('')).toBe('x [SECRET]\u001b[0m done');
  });

  it('holds back little and stays fast when a script prints only escapes', async () => {
    let shown = 0;
    const stream = createSecretStream({ T: 'token123' }, async (text) => {
      shown += text.length;
    });
    const started = performance.now();
    await stream.write('t');
    const chunk = '\u001b[m'.repeat(5_000);
    for (let n = 0; n < 200; n++) {
      await stream.write(chunk);
      expect((n + 1) * chunk.length + 1 - shown).toBeLessThan(200);
    }
    // About 50 ms for 3 MB; keeping every escape takes tens of seconds and gigabytes.
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it('stays fast when a long secret is printed in tiny pieces', async () => {
    const secret = Array.from({ length: 4_000 }, (_, n) => `k${n}`).join('');
    const pieces = secret.match(/.{1,10}/g)!;
    const started = performance.now();
    expect(await live({ T: secret }, pieces)).toBe('[SECRET]');
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('stays fast when a long secret is printed line by line in colour', async () => {
    const lines = Array.from({ length: 2_000 }, (_, n) =>
      `${n}`.padEnd(64, 'x'),
    );
    const cpu = process.cpuUsage();
    const out = await live(
      { T: lines.join('\n') },
      lines.map((line, n) => `\u001b[31m${line}${n < 1_999 ? '\n' : ''}`),
    );
    expect(out).toBe('\u001b[31m[SECRET]\u001b[0m');
    // About 0.3 s; searching everything again for every line takes over 10 s.
    expect(process.cpuUsage(cpu).user / 1000).toBeLessThan(3000);
  });

  it.each([
    ['x'.repeat(5000), 'no'],
    ['x'.repeat(2500) + '\u001b[1m' + 'x'.repeat(2500), 'no\n'],
  ])(
    'shows text at once when a long partial match ends',
    async (start, end) => {
      const shown: string[] = [];
      const stream = createSecretStream(
        { T: 'x'.repeat(8192) + 'b' },
        async (text) => {
          shown.push(text);
        },
      );
      await stream.write(start);
      expect(shown.join('')).toBe('');
      await stream.write(end);
      expect(shown.join('')).toBe(start + end);
    },
  );

  it.each([
    ['token-', '1234567', 'the start of a secret'],
    ['dG9rZW4', '1234567', 'the start of an encoded one'],
    ['tok\u001b[31men', '1234567', 'the start of one with a colour code'],
  ])('drops %j where the size limit cut the output: %s%s', (start) => {
    const secrets = { T: 'token-1234567' };
    expect(redactConsoleText(`line one\n${start}`, secrets, true)).toBe(
      `line one\n${OUTPUT_TRUNCATED_NOTE}`,
    );
    // A script that prints the note itself keeps its output.
    const printed = `line one\n${start}${OUTPUT_TRUNCATED_NOTE}`;
    expect(redactConsoleText(printed, secrets)).toBe(printed);
  });
});
