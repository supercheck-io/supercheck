import * as fs from 'fs/promises';
import * as path from 'path';
import { crc32, deflateRawSync, inflateRawSync } from 'zlib';

const ESC = String.fromCharCode(27);
// ESC [ parameters letter, or a lone ESC. The bounds keep a stream from waiting on endless parameters.
const ANSI = new RegExp(`${ESC}(?:\\[[0-?]{0,64}[ -/]{0,8}[@-~])?`, 'g');
// An escape at the end of a chunk, which the next chunk may complete.
const OPEN_ANSI = new RegExp(`${ESC}(?:\\[[0-?]{0,64}[ -/]{0,8})?$`);

export const stripAnsi = (text: string) => text.replace(ANSI, '');

/**
 * Masks console text that arrives in chunks: every secret in any encoded form, also with colour codes inside it.
 * Occurrences that overlap or touch become one [SECRET]. Where the chunks are cut makes no difference, and only text
 * that may still grow into a secret is held back.
 */
function consoleMasker(secrets: Record<string, string>) {
  const forms = [
    ...new Set(secretRedactionVariants(secrets, 1).map(stripAnsi)),
  ].filter(Boolean);
  const cache = new Map<string, number[]>();
  const bordersOf = (form: string) => {
    let borders = cache.get(form);
    if (!borders) cache.set(form, (borders = secretBorders(form)));
    return borders;
  };
  // How much of the end of `text` starts a secret. A fixed tail as long as the longest secret would stall live output.
  const openLength = () => {
    let open = 0;
    for (const form of forms) {
      let matched = 0;
      for (
        let i = Math.max(0, text.length - form.length + 1);
        i < text.length;
        i++
      ) {
        while (matched > 0 && form[matched] !== text[i])
          matched = bordersOf(form)[matched - 1];
        if (form[matched] === text[i]) matched++;
      }
      open = Math.max(open, matched);
    }
    return open;
  };

  let openAnsi = '';
  let text = ''; // without escapes
  let codes: { at: number; code: string }[] = []; // the escapes and their places in `text`
  let done = 0; // this much of `text` is already returned as [SECRET], but another secret may start in it
  let inSecret = false;
  let droppedCode = false;

  return (chunk: string, last: boolean): string => {
    let raw = openAnsi + chunk;
    openAnsi = last ? '' : (OPEN_ANSI.exec(raw)?.[0] ?? '');
    raw = raw.slice(0, raw.length - openAnsi.length);
    let from = 0;
    for (const match of raw.matchAll(ANSI)) {
      text += raw.slice(from, match.index);
      codes.push({ at: text.length, code: match[0] });
      from = match.index + match[0].length;
    }
    text += raw.slice(from);

    const masked = secretMask(text, forms, bordersOf);
    const open = text.length - (last ? 0 : openLength());
    let end = masked.indexOf(0, Math.max(done, open));
    if (end === -1) end = text.length;

    let out = '';
    let at = done;
    let runEnd = done; // where the masked or unmasked run at `at` ends; found once per run, not once per escape
    const leaveSecret = () => {
      // A dropped code may have ended a colour, so the text after the secret starts from the default one.
      if (droppedCode) out += `${ESC}[0m`;
      droppedCode = inSecret = false;
    };
    const copyTo = (to: number) => {
      while (at < to) {
        const secret = masked[at] === 1;
        if (at >= runEnd) {
          runEnd = masked.indexOf(secret ? 0 : 1, at);
          if (runEnd === -1) runEnd = text.length;
        }
        const stop = Math.min(runEnd, to);
        if (!secret) {
          if (inSecret) leaveSecret();
          out += text.slice(at, stop);
        } else if (!inSecret) {
          out += '[SECRET]';
          inSecret = true;
        }
        at = stop;
      }
    };
    let used = 0;
    for (const { at: place, code } of codes) {
      if (place > end) break;
      copyTo(place);
      if (inSecret) {
        // Only the next character tells whether the secret goes on.
        if (place === end && !last) break;
        if (masked[place] === 1) droppedCode = true;
        else leaveSecret();
      }
      if (!inSecret) out += code;
      used++;
    }
    copyTo(end);
    if (last && inSecret) leaveSecret();

    const keep = Math.min(open, end);
    text = text.slice(keep);
    done = end - keep;
    codes = codes
      .slice(used)
      .map(({ at: place, code }) => ({ at: place - keep, code }));
    return out;
  };
}

/** Masks live console output; see consoleMasker. */
export function createSecretStream(
  secrets: Record<string, string>,
  emit: (text: string) => Promise<void>,
) {
  const mask = consoleMasker(secrets);
  return {
    async write(chunk: string) {
      const output = mask(chunk, false);
      if (output) await emit(output);
    },
    async flush() {
      const output = mask('', true);
      if (output) await emit(output);
    },
  };
}

/** Complete console output or an error message, masked like the live stream. */
export function redactConsoleText(
  text: string | null | undefined,
  secrets: Record<string, string>,
): string {
  return text ? consoleMasker(secrets)(text, true) : '';
}

const EMPTY_SECRETS_B64 = Buffer.from('{}').toString('base64');

/**
 * The run env carries every secret as one base64 JSON blob (SUPERCHECK_SECRETS_B64), so a script that
 * dumps its env would print them in a decodable form: redact the blob like a secret.
 */
export function withEncodedSecretsBlob(
  secrets: Record<string, string>,
  env: Record<string, string | undefined> | undefined,
): Record<string, string> {
  const blob = env?.SUPERCHECK_SECRETS_B64;
  // The key holds a space, so it cannot collide with a project variable name.
  return blob && blob !== EMPTY_SECRETS_B64
    ? { ...secrets, 'encoded secrets': blob }
    : secrets;
}

/** Shorter values would mangle unrelated output (e.g. "1", "true"), so they are not redacted in reports. */
export const MIN_REPORT_SECRET_LENGTH = 6;
const TEXT_REPORT_EXT = new Set(['.html', '.json', '.txt', '.md', '.xml']);

// Larger text files are skipped (with a warning) instead of read whole into memory.
const MAX_SCRUB_FILE_BYTES = 20 * 1024 * 1024;
// index.html can embed the whole Playwright report zip, so it gets a higher cap before failing closed.
const MAX_SCRUB_REPORT_HTML_BYTES = 100 * 1024 * 1024;

// A shorter encoded form of a very short secret (base64url of "1" is "MQ") would mask unrelated text.
const MIN_ENCODED_LENGTH = 4;

/** Raw, base64, URL-encoded, JSON-escaped and HTML-entity-escaped forms of each secret of at least `minLength`. */
export function secretRedactionVariants(
  secrets: Record<string, string>,
  minLength = MIN_REPORT_SECRET_LENGTH,
): string[] {
  const out = new Set<string>();
  for (const value of Object.values(secrets)) {
    if (typeof value !== 'string' || value.length < minLength) continue;
    const url = encodeURIComponent(value);
    const encoded = [
      Buffer.from(value, 'utf8').toString('base64'),
      Buffer.from(value, 'utf8').toString('base64url'),
      url,
      url.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()),
      new URLSearchParams([['', value]]).toString().slice(1), // a query string: "+" for a space
      JSON.stringify(value).slice(1, -1),
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    ];
    out.add(value);
    for (const form of encoded)
      if (form.length >= MIN_ENCODED_LENGTH) out.add(form);
  }
  return [...out]
    .filter((v) => v.length >= minLength)
    .sort((a, b) => b.length - a.length);
}

// Playwright's HTML reporter keeps the whole report (test errors, steps) as a deflated zip inside this
// <template> in index.html, where a plain text replace can never match a secret.
const EMBEDDED_REPORT =
  /(<template id="playwrightReportBase64">data:application\/zip;base64,)([A-Za-z0-9+/=]+)(<\/template>)/;
// Total inflated bytes for the whole zip: entries may share local data, so a per-entry cap is not enough.
const MAX_ZIP_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1000;

interface ZipEntry {
  name: Buffer;
  data: Buffer;
  time: number;
  date: number;
}

export function readZip(zip: Buffer): ZipEntry[] {
  let eocd = zip.length - 22;
  while (eocd >= 0 && zip.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  if (eocd < 0) throw new Error('Report zip has no end record');
  let p = zip.readUInt32LE(eocd + 16);
  const entries: ZipEntry[] = [];
  const count = zip.readUInt16LE(eocd + 10);
  if (count > MAX_ZIP_ENTRIES) throw new Error('Report zip has too many files');
  let budget = MAX_ZIP_TOTAL_BYTES;
  for (let n = count; n > 0; n--) {
    if (zip.readUInt32LE(p) !== 0x02014b50)
      throw new Error('Report zip is corrupt');
    const method = zip.readUInt16LE(p + 10);
    const size = zip.readUInt32LE(p + 20);
    const local = zip.readUInt32LE(p + 42);
    const nameLength = zip.readUInt16LE(p + 28);
    if (size === 0xffffffff || local === 0xffffffff)
      throw new Error('Report zip64 is not supported');
    const start =
      local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    if (zip.readUInt32LE(local) !== 0x04034b50)
      throw new Error('Report zip is corrupt');
    const raw = zip.subarray(start, start + size);
    if (method !== 0 && method !== 8)
      throw new Error('Report zip uses an unsupported compression');
    const data =
      method === 0
        ? raw
        : inflateRawSync(raw, { maxOutputLength: Math.max(budget, 1) });
    budget -= data.length;
    if (budget < 0) throw new Error('Report zip is too large');
    entries.push({
      name: zip.subarray(p + 46, p + 46 + nameLength),
      data,
      time: zip.readUInt16LE(p + 12),
      date: zip.readUInt16LE(p + 14),
    });
    p += 46 + nameLength + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  return entries;
}

function writeZip(entries: ZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const { name, data, time, date } of entries) {
    const packed = deflateRawSync(data);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0); // version needed
    common.writeUInt16LE(0x0800, 2); // UTF-8 names
    common.writeUInt16LE(8, 4); // deflate
    common.writeUInt16LE(time, 6);
    common.writeUInt16LE(date, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(packed.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([
      Buffer.from('504b0304', 'hex'),
      common,
      name,
      packed,
    ]);
    const dir = Buffer.alloc(14); // clen, disk, attributes, local offset follow the shared fields
    dir.writeUInt32LE(offset, 10);
    parts.push(local);
    central.push(
      Buffer.concat([
        Buffer.from('504b01021400', 'hex'), // signature, version made by
        common, // through the extra-field length
        dir,
        name,
      ]),
    );
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const MARKER = '<template id="playwrightReportBase64">';

/**
 * Scrubs index.html: the zip Playwright embeds is rewritten entry by entry, and the rest of the page gets the plain
 * text replace (never the base64 blob, where a short secret could match by chance and corrupt the zip).
 * An index.html without the marker (a k6 dashboard) only gets the plain replace.
 */
export function scrubReportHtml(html: string, variants: string[]): string {
  const plain = (text: string) =>
    variants.reduce((out, v) => out.split(v).join('[SECRET]'), text);
  const match = EMBEDDED_REPORT.exec(html);
  if (!match) {
    // Fail closed if Playwright changes this markup: an unmatched report would be uploaded unscrubbed.
    if (html.includes('playwrightReportBase64'))
      throw new Error('Report zip markup is not recognised');
    return plain(html);
  }
  // Only the matched template is rewritten; a second one would be uploaded with its zip unscrubbed.
  // Count the full tag: Playwright's inlined report.js names the id too.
  if (html.split(MARKER).length > 2)
    throw new Error('Report has more than one embedded zip');
  const [all, head, b64, tail] = match;
  const entries = readZip(Buffer.from(b64, 'base64'));
  for (const entry of entries) {
    const original = entry.data.toString('utf8');
    const text = plain(original);
    if (text !== original) entry.data = Buffer.from(text, 'utf8');
  }
  return (
    plain(html.slice(0, match.index) + head) +
    writeZip(entries).toString('base64') +
    plain(tail + html.slice(match.index + all.length))
  );
}

/**
 * Rewrites text-like report files in place with secret values replaced.
 * Binary artifacts (trace.zip, screenshots, videos) are not scrubbed.
 */
export async function scrubSecretsFromReportDir(
  dir: string,
  secrets: Record<string, string>,
): Promise<void> {
  const variants = secretRedactionVariants(secrets);
  if (variants.length === 0) return;
  const walk = async (current: string): Promise<void> => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (
        entry.isFile() &&
        TEXT_REPORT_EXT.has(path.extname(entry.name).toLowerCase())
      ) {
        const limit =
          entry.name === 'index.html'
            ? MAX_SCRUB_REPORT_HTML_BYTES
            : MAX_SCRUB_FILE_BYTES;
        if ((await fs.stat(full)).size > limit) {
          // A Playwright report is embedded in index.html: uploading it unscrubbed would publish any secret in it.
          if (
            entry.name === 'index.html' &&
            (await fs.readFile(full)).includes(MARKER)
          )
            throw new Error('Report index.html is too large to scrub');
          console.warn(
            `Skipping secret scrub of oversized report file: ${entry.name}`,
          );
          continue;
        }
        const original = await fs.readFile(full, 'utf8');
        let text = original;
        if (entry.name === 'index.html') text = scrubReportHtml(text, variants);
        else for (const v of variants) text = text.split(v).join('[SECRET]');
        if (text !== original) await fs.writeFile(full, text, 'utf8');
      }
    }
  };
  await walk(dir);
}

/**
 * Marks every character of `text` that is part of a secret. Inside an occurrence the secret is not compared again at
 * every position: a long repetitive one would block the worker's event loop for seconds.
 */
function secretMask(
  text: string,
  secrets: string[],
  bordersOf: (secret: string) => number[],
): Uint8Array {
  const masked = new Uint8Array(text.length);
  for (const secret of secrets) {
    let start = text.indexOf(secret);
    while (start !== -1) {
      const borders = bordersOf(secret);
      let end = start + secret.length;
      masked.fill(1, start, end);
      // Continue inside this occurrence: the next one can start there.
      let next = end;
      let matched = borders[secret.length - 1];
      while (matched > 0 && next < text.length) {
        while (matched > 0 && secret[matched] !== text[next]) {
          matched = borders[matched - 1];
        }
        if (secret[matched] === text[next]) matched++;
        next++;
        if (matched === secret.length) {
          masked.fill(1, Math.max(end, next - secret.length), next);
          end = next;
          matched = borders[matched - 1];
        }
      }
      start = text.indexOf(secret, next);
    }
  }
  return masked;
}

/** borders[i]: how much of the secret's start the text still matches after its first i + 1 characters (KMP). */
function secretBorders(secret: string): number[] {
  const borders = [0];
  for (let i = 1, matched = 0; i < secret.length; i++) {
    while (matched > 0 && secret[matched] !== secret[i]) {
      matched = borders[matched - 1];
    }
    if (secret[matched] === secret[i]) matched++;
    borders.push(matched);
  }
  return borders;
}
