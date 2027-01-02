import * as fs from 'fs/promises';
import * as path from 'path';
import { crc32, deflateRawSync, inflateRawSync } from 'zlib';

const ESC = 27;
const ANSI = new RegExp(
  `${String.fromCharCode(ESC)}(?:\\[[0-?]*[ -/]*[@-~])?`,
  'g',
);
/** Text without its ANSI escapes: ESC [ parameters letter, or a lone ESC. */
export const stripAnsi = (text: string) => text.replace(ANSI, '');

// The longest escape, and the most escapes in a row, that masking looks past. It bounds what live output holds back;
// only a script that hides a secret on purpose prints more inside one.
const MAX_ANSI = 128;

// Coloured text that is held back is searched again at every line up to this size, then only as it grows by a quarter.
const MAX_LINE_BY_LINE = 16 * 1024;

/** Where the escape at `start` ends, or -1 when the text stops inside it. */
function ansiEnd(text: string, start: number, limit: number): number {
  if (start + 1 === text.length) return -1;
  if (text[start + 1] !== '[') return start + 1;
  let at = start + 2;
  const skip = (from: number, to: number) => {
    while (at < text.length && at - start < limit) {
      const code = text.charCodeAt(at);
      if (code < from || code > to) return;
      at++;
    }
  };
  skip(0x30, 0x3f);
  skip(0x20, 0x2f);
  if (at - start >= limit) return start + 1;
  if (at === text.length) return -1;
  const last = text.charCodeAt(at);
  return last >= 0x40 && last <= 0x7e ? at + 1 : start + 1;
}

/**
 * `raw` without escapes, and the place in `raw` of each character left. More than `limit` characters of escapes in a
 * row leave one ESC behind, which no secret matches. `gap` counts the escapes directly before `raw`. `end` is where an
 * escape starts that `raw` cuts off.
 */
function readAnsi(raw: string, gap: number, last: boolean, limit: number) {
  const chars = new Uint16Array(raw.length);
  const places = new Uint32Array(raw.length);
  let length = 0;
  let at = 0;
  while (at < raw.length) {
    const code = raw.charCodeAt(at);
    let next = at + 1;
    if (code === ESC) {
      next = ansiEnd(raw, at, limit);
      if (next === -1) {
        if (!last) break;
        next = at + 1;
      }
      const looksPast = gap <= limit;
      gap += next - at;
      if (looksPast && gap > limit) {
        places[length] = at;
        chars[length++] = ESC;
      }
    } else {
      gap = 0;
      places[length] = at;
      chars[length++] = code;
    }
    at = next;
  }
  return {
    text: Buffer.from(chars.buffer, 0, length * 2).toString('utf16le'),
    places: places.subarray(0, length),
    end: at,
  };
}

/** The forms to look for in console output: in the text as printed, and in the text without its escapes. */
function consoleForms(secrets: Record<string, string>) {
  const raw = secretRedactionVariants(secrets, 1);
  return {
    raw,
    withAnsi: raw.filter((form) => form.includes('\u001b')),
    plain: [...new Set(raw.map(stripAnsi))].filter(Boolean),
    bordersOf: bordersCache(),
  };
}
type ConsoleForms = ReturnType<typeof consoleForms>;

/**
 * Masks console text that arrives in chunks: every secret in any encoded form, also with colour codes inside it.
 * Occurrences that overlap or touch become one [SECRET]. Where the chunks are cut makes no difference, and only text
 * that may still grow into a secret is held back.
 */
function consoleMasker(
  { raw: rawForms, withAnsi, plain, bordersOf }: ConsoleForms,
  limit = MAX_ANSI,
) {
  // Where the end of `text` that starts a secret begins. A fixed tail as long as the longest secret would stall live
  // output.
  const openStart = (text: string, forms: string[]) => {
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
    return text.length - open;
  };

  let raw = '';
  let gap = 0; // the escapes directly before `raw`, see readAnsi
  let done = 0; // this much of `raw` is already returned as [SECRET], but another secret may start in it
  let readAt = 0; // the length of `raw` that is worth another look
  let hasAnsi = false; // whether `raw` has an escape
  let inSecret = false;
  let droppedCode = false;

  return (chunk: string, last: boolean): string => {
    raw += chunk;
    hasAnsi ||= chunk.includes('\u001b');
    // A long secret printed in small pieces is not searched again for every piece while it still matches. With colour
    // codes in it that check is not cheap, so then only a finished line is looked at right away, and not even that
    // once much text is held back.
    if (
      !last &&
      raw.length < readAt &&
      (hasAnsi
        ? raw.length > MAX_LINE_BY_LINE || !chunk.includes('\n')
        : plain.some((form) => form.startsWith(raw) && form !== raw))
    )
      return '';
    const masked = new Uint8Array(raw.length);
    let open = raw.length;
    if (hasAnsi) {
      const { text, places, end } = readAnsi(raw, gap, last, limit);
      markSecrets(masked, text, plain, bordersOf, (index) => places[index]);
      markSecrets(masked, raw, rawForms, bordersOf);
      if (!last) {
        const start = openStart(text, plain);
        open = Math.min(
          end,
          openStart(raw, rawForms),
          start < text.length ? places[start] : raw.length,
        );
      }
    } else {
      markSecrets(masked, raw, plain, bordersOf);
      if (!last)
        // The rest of a secret that has escapes itself may bring the first one.
        open = Math.min(openStart(raw, plain), openStart(raw, withAnsi));
    }
    let end = masked.indexOf(0, Math.max(done, open));
    if (end === -1) end = raw.length;

    let out = '';
    for (let at = done; at < end;) {
      const secret = masked[at] === 1;
      let stop = masked.indexOf(secret ? 0 : 1, at);
      if (stop === -1 || stop > end) stop = end;
      const part = raw.slice(at, stop);
      if (secret) {
        if (!inSecret) out += '[SECRET]';
        droppedCode ||= part.includes('\u001b');
      } else {
        // A dropped code may have ended a colour, so the text after the secret starts from the default one.
        if (droppedCode) out += '\u001b[0m';
        droppedCode = false;
        out += part;
      }
      inSecret = secret;
      at = stop;
    }
    if (last && droppedCode) out += '\u001b[0m';

    // Keep from the start of an escape, never from inside one.
    let keep = Math.min(open, end);
    if (hasAnsi) {
      let at = 0;
      let before = gap;
      while (at < keep) {
        const next =
          raw.charCodeAt(at) === ESC ? ansiEnd(raw, at, limit) : at + 1;
        if (next === -1 || next > keep) break;
        before = raw.charCodeAt(at) === ESC ? before + next - at : 0;
        at = next;
      }
      keep = at;
      gap = before;
    } else if (keep > 0) gap = 0;
    raw = raw.slice(keep);
    hasAnsi &&= raw.includes('\u001b');
    done = end - keep;
    readAt = raw.length > 4096 ? raw.length * 1.25 : 0;
    return out;
  };
}

/** Masks live console output; see consoleMasker. */
export function createSecretStream(
  secrets: Record<string, string>,
  emit: (text: string) => Promise<void>,
) {
  const mask = consoleMasker(consoleForms(secrets));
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

/** Ends stored output that was cut at the size limit. */
export const OUTPUT_TRUNCATED_NOTE =
  '\n[Supercheck output truncated at 10 MiB]\n';

/**
 * Masks complete texts like the live stream. The forms of the secrets are worked out once, for use on many texts.
 * `limit` is how much escape text in a row to look past; live output needs one.
 */
export function consoleRedactor(
  secrets: Record<string, string>,
  limit = MAX_ANSI,
): (text: string | null | undefined) => string {
  const forms = consoleForms(secrets);
  return (text) => (text ? consoleMasker(forms, limit)(text, true) : '');
}

/**
 * Complete console output or an error message, masked like the live stream. `truncated` output was cut at the size
 * limit: the start of a secret that the limit cut off is dropped, and a note is added.
 */
export function redactConsoleText(
  text: string | null | undefined,
  secrets: Record<string, string>,
  truncated = false,
): string {
  if (!truncated) return consoleRedactor(secrets)(text);
  // A cut inside a character leaves U+FFFD.
  const complete = (text ?? '').replace(/\ufffd$/, '');
  return (
    consoleMasker(consoleForms(secrets))(complete, false) +
    OUTPUT_TRUNCATED_NOTE
  );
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
// By name, so that one in an older encoding, which does not look like text, is masked too.
const TEXT_REPORT_EXT = new Set(
  '.html .json .txt .md .xml .csv .tsv .yaml .yml .log'.split(' '),
);

// A larger text file is not read whole into memory: a note is stored in its place.
const MAX_SCRUB_FILE_BYTES = 20 * 1024 * 1024;
// index.html can embed the whole Playwright report zip, so it gets a higher cap before failing closed.
const MAX_SCRUB_REPORT_HTML_BYTES = 100 * 1024 * 1024;

// The unpadded base64 of a shorter secret ("MQ" for "1") would mask unrelated text.
const MIN_UNPADDED_SECRET_LENGTH = 3;

/**
 * Raw, base64 (also inside a longer encoded text), URL-encoded, JSON-escaped and HTML-entity-escaped forms of each
 * secret of at least `minLength`.
 */
export function secretRedactionVariants(
  secrets: Record<string, string>,
  minLength = MIN_REPORT_SECRET_LENGTH,
): string[] {
  const out = new Set<string>();
  for (const value of Object.values(secrets)) {
    if (typeof value !== 'string' || value.length < minLength) continue;
    const url = encodeURIComponent(value);
    const bytes = Buffer.from(value, 'utf8');
    out.add(value);
    out.add(bytes.toString('base64'));
    if (value.length >= MIN_UNPADDED_SECRET_LENGTH) {
      out.add(bytes.toString('base64url'));
      out.add(bytes.toString('base64').replace(/=+$/, ''));
    }
    if (value.length >= MIN_REPORT_SECRET_LENGTH) {
      // Inside a longer encoded text, such as "user:secret" in a login header, base64 has three forms, by how many
      // bytes come before the secret. The first and last character can also hold bits of the text around it.
      for (const before of [0, 1, 2]) {
        const inside = Buffer.concat([Buffer.alloc(before), bytes])
          .toString('base64')
          .slice(
            Math.ceil((before * 8) / 6),
            Math.floor(((before + bytes.length) * 8) / 6),
          );
        out.add(inside);
        out.add(inside.replace(/\+/g, '-').replace(/\//g, '_'));
      }
    }
    out.add(url);
    out.add(url.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase()));
    out.add(url.replace(/%2F/g, '/')); // a URL path
    out.add(new URLSearchParams([['', value]]).toString().slice(1)); // a query string: "+" for a space
    out.add(JSON.stringify(value).slice(1, -1));
    out.add(value.replace(/"/g, '""')); // a quoted CSV field
    out.add(
      value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;'),
    );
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

// Report files have an escape as it is, or as JSON writes it.
const REPORT_ESC = new RegExp(`${String.fromCharCode(ESC)}|\\\\u001b`, 'i');
const REPORT_WINDOW = 1024 * 1024;

/**
 * Marks the secrets that have ANSI escapes inside them: Playwright adds colour codes around the part of a value that
 * differs from the expected one. It reads the text without its escapes in windows, because a report can be large and
 * a script can fill it with escapes. A window starts with the end of the one before, so no secret falls between two.
 */
function markSecretsAcrossAnsi(
  masked: Uint8Array,
  text: string,
  variants: string[],
  bordersOf: (secret: string) => number[],
): void {
  const overlap = Math.max(...variants.map((variant) => variant.length)) - 1;
  // No larger than the text: a k6 summary can hold a hundred thousand short ones.
  const size = Math.min(Math.max(REPORT_WINDOW, overlap * 4), text.length);
  const chars = new Uint16Array(size);
  const places = new Uint32Array(size);
  let length = 0;
  for (let at = 0; at < text.length;) {
    const code = text.charCodeAt(at);
    // The last character of the ESC here, or -1.
    let esc = code === ESC ? at : -1;
    if (
      code === 92 &&
      (text.startsWith('\\u001b', at) || text.startsWith('\\u001B', at))
    )
      esc = at + 5;
    if (esc === -1) {
      places[length] = at;
      chars[length++] = code;
      at++;
    } else {
      const end = ansiEnd(text, esc, Infinity);
      at = end === -1 ? esc + 1 : end;
    }
    if (length === size || at >= text.length) {
      const window = Buffer.from(chars.buffer, 0, length * 2);
      markSecrets(
        masked,
        window.toString('utf16le'),
        variants,
        bordersOf,
        (index) => places[index],
      );
      const from = Math.max(0, length - overlap);
      chars.copyWithin(0, from, length);
      places.copyWithin(0, from, length);
      length -= from;
    }
  }
}

/** Replaces every variant at once: one after the other would break up a secret that overlaps another. */
function scrubText(text: string, variants: string[]): string {
  const hasAnsi = REPORT_ESC.test(text);
  if (!hasAnsi && !variants.some((variant) => text.includes(variant)))
    return text;
  const masked = new Uint8Array(text.length);
  const bordersOf = bordersCache();
  markSecrets(masked, text, variants, bordersOf);
  if (hasAnsi) markSecretsAcrossAnsi(masked, text, variants, bordersOf);
  if (!masked.includes(1)) return text;
  let out = '';
  for (let at = 0; at < text.length;) {
    const secret = masked[at] === 1;
    const next = masked.indexOf(secret ? 0 : 1, at);
    const stop = next === -1 ? text.length : next;
    out += secret ? '[SECRET]' : text.slice(at, stop);
    at = stop;
  }
  return out;
}

/** Names that belong to a JSON format, by their place in it. */
export type JsonFieldNames = { readonly [name: string]: JsonFieldNames };

/**
 * Parsed JSON with the secrets in its texts and keys replaced, as in a report file. `fieldNames` stay as they are in
 * their place: a reader needs them, and they hold nothing of the script's.
 */
export function scrubJson<T>(
  json: T,
  secrets: Record<string, string>,
  fieldNames: JsonFieldNames = {},
): T {
  const variants = secretRedactionVariants(secrets);
  if (variants.length === 0) return json;
  const scrub = (value: unknown, names: JsonFieldNames): unknown => {
    if (typeof value === 'string') return scrubText(value, variants);
    if (Array.isArray(value)) return value.map((item) => scrub(item, {}));
    if (value === null || typeof value !== 'object') return value;
    const entries = new Map<string, unknown>();
    const repeats = new Map<string, number>();
    for (const [key, item] of Object.entries(value)) {
      const inside = Object.hasOwn(names, key) ? names[key] : undefined;
      const name = inside ? key : scrubText(key, variants);
      let unique = name;
      // Names that differed only in a secret are the same now; every entry stays.
      for (let n = repeats.get(name) ?? 2; entries.has(unique); n++) {
        unique = `${name} (${n})`;
        repeats.set(name, n + 1);
      }
      entries.set(unique, scrub(item, inside ?? {}));
    }
    return Object.fromEntries(entries);
  };
  return scrub(json, fieldNames) as T;
}

const MARKER = '<template id="playwrightReportBase64">';

/**
 * Scrubs index.html: the zip Playwright embeds is rewritten entry by entry, and the rest of the page gets the plain
 * text replace (never the base64 blob, where a short secret could match by chance and corrupt the zip).
 * An index.html without the marker (a k6 dashboard) only gets the plain replace.
 */
export function scrubReportHtml(html: string, variants: string[]): string {
  const plain = (text: string) => scrubText(text, variants);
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

/** Playwright names an attachment after its content type (.csv, .yaml, .dat), so a name does not tell whether it is text. */
async function looksLikeText(file: string): Promise<boolean> {
  const handle = await fs.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(
      Buffer.alloc(8192),
      0,
      8192,
      0,
    );
    const start = buffer.subarray(0, bytesRead);
    if (start.includes(0)) return false;
    try {
      // `stream`: a character cut off at the end of the sample is not an error.
      new TextDecoder('utf-8', { fatal: true }).decode(start, { stream: true });
      return true;
    } catch {
      return false;
    }
  } finally {
    await handle.close();
  }
}

/**
 * Rewrites text report files in place with secret values replaced. One that is too large to check is replaced by a note.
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
        (TEXT_REPORT_EXT.has(path.extname(entry.name).toLowerCase()) ||
          // The report's own scripts and styles stay as they are; attachments are all in `data`.
          ((path.basename(current) === 'data' ||
            !['.js', '.css'].includes(path.extname(entry.name))) &&
            (await looksLikeText(full))))
      ) {
        const limit =
          // report.html is the name under which the app opens a k6 dashboard; index.html is its copy.
          entry.name === 'index.html' || entry.name === 'report.html'
            ? MAX_SCRUB_REPORT_HTML_BYTES
            : MAX_SCRUB_FILE_BYTES;
        if ((await fs.stat(full)).size > limit) {
          // A Playwright report is embedded in index.html: uploading it unscrubbed would publish any secret in it.
          if (
            entry.name === 'index.html' &&
            (await fs.readFile(full)).includes(MARKER)
          )
            throw new Error('Report index.html is too large to scrub');
          const note = `This file is larger than ${limit / 1024 / 1024} MB, so it was not stored: it could not be checked for secret values.`;
          await fs.writeFile(
            full,
            path.extname(entry.name).toLowerCase() === '.json'
              ? JSON.stringify({ error: note })
              : note,
          );
          continue;
        }
        const original = await fs.readFile(full, 'utf8');
        let text = original;
        if (entry.name === 'index.html') text = scrubReportHtml(text, variants);
        else text = scrubText(text, variants);
        if (text !== original) await fs.writeFile(full, text, 'utf8');
      }
    }
  };
  await walk(dir);
}

/**
 * Marks every character that is part of a secret. `placeOf` gives the place in `masked` of a character of `text`
 * when they differ. Inside an occurrence the secret is not compared again at every position: a long repetitive one
 * would block the worker's event loop for seconds.
 */
function markSecrets(
  masked: Uint8Array,
  text: string,
  secrets: string[],
  bordersOf: (secret: string) => number[],
  placeOf?: (index: number) => number,
): void {
  const mark = (from: number, to: number) =>
    placeOf
      ? masked.fill(1, placeOf(from), placeOf(to - 1) + 1)
      : masked.fill(1, from, to);
  for (const secret of secrets) {
    let start = text.indexOf(secret);
    while (start !== -1) {
      const borders = bordersOf(secret);
      let end = start + secret.length;
      mark(start, end);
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
          // From the last marked character, so escapes between the two parts are marked too.
          mark(Math.max(end - 1, next - secret.length), next);
          end = next;
          matched = borders[matched - 1];
        }
      }
      start = text.indexOf(secret, next);
    }
  }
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

/** secretBorders, worked out once per secret and only for one that occurs. */
function bordersCache() {
  const cache = new Map<string, number[]>();
  return (secret: string) => {
    let borders = cache.get(secret);
    if (!borders) cache.set(secret, (borders = secretBorders(secret)));
    return borders;
  };
}
