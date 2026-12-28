import { inflateRawSync } from "node:zlib";
import { GetObjectCommand } from "@aws-sdk/client-s3";

import { getS3Client } from "@/lib/s3-proxy";

/**
 * Playwright's HTML report keeps its results as a zip inside this <template> in index.html.
 * The worker masks secrets in there before upload (secret-stream.ts), so the text is safe to show.
 */
const EMBEDDED_REPORT = /<template id="playwrightReportBase64">data:application\/zip;base64,([A-Za-z0-9+/=]+)<\/template>/;
const MAX_REPORT_BYTES = 24 * 1024 * 1024;
const MAX_INFLATED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 1000;
const MAX_FAILURES = 5;
const MAX_MESSAGE_LENGTH = 1200;
// A stored screenshot name: a content hash. Anything else in the report is not linked.
const SCREENSHOT_PATH = /^data\/[a-f0-9]{40,64}\.png$/;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

export type ReportFailure = { title: string; message: string | null; /** Path below the report, or null. */ screenshot: string | null };

/** Reads one file of the zip at a time: a report lists every test, and only the failed ones are wanted. */
function openZip(zip: Buffer): (name: string) => string | null {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("Report has no zip directory");
  const count = zip.readUInt16LE(end + 10);
  if (count > MAX_ZIP_ENTRIES) throw new Error("Report has too many files");
  const entries = new Map<string, { method: number; size: number; offset: number }>();
  let at = zip.readUInt32LE(end + 16);
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error("Report zip is corrupt");
    const nameLength = zip.readUInt16LE(at + 28);
    entries.set(zip.toString("utf8", at + 46, at + 46 + nameLength), {
      method: zip.readUInt16LE(at + 10),
      size: zip.readUInt32LE(at + 20),
      offset: zip.readUInt32LE(at + 42),
    });
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  let budget = MAX_INFLATED_BYTES;
  return (name) => {
    const entry = entries.get(name);
    if (!entry) return null;
    const start = entry.offset + 30 + zip.readUInt16LE(entry.offset + 26) + zip.readUInt16LE(entry.offset + 28);
    const raw = zip.subarray(start, start + entry.size);
    if (entry.method !== 0 && entry.method !== 8) throw new Error("Report zip uses an unsupported compression");
    const data = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(budget, 1) });
    budget -= data.length;
    if (budget < 0) throw new Error("Report is too large");
    return data.toString("utf8");
  };
}

type ReportTest = { testId?: string; title?: string; path?: string[]; outcome?: string; results?: ReportResult[] };
type ReportResult = { errors?: Array<string | { message?: string }>; attachments?: Array<{ name?: string; contentType?: string; path?: string }> };

/** Playwright's error text for a small screen: no terminal colours, and without the code excerpt and call stack. */
export function readableError(raw: string): string | null {
  const lines: string[] = [];
  for (const line of raw.replace(ANSI, "").split("\n")) {
    if (/^\s*(?:>\s*)?\d+\s\|/.test(line) || /^\s*at\s\S/.test(line)) break;
    lines.push(line.trimEnd());
  }
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return null;
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}

/** The failed tests of a Playwright HTML report, first ones first. Empty when none failed. */
export function parseReportFailures(html: string): ReportFailure[] {
  const embedded = EMBEDDED_REPORT.exec(html)?.[1];
  if (!embedded) return [];
  const read = openZip(Buffer.from(embedded, "base64"));
  const summary = JSON.parse(read("report.json") ?? "{}") as { files?: Array<{ fileId?: string; tests?: ReportTest[] }> };
  const failures: ReportFailure[] = [];
  for (const file of summary.files ?? []) {
    const failed = (file.tests ?? []).filter((test) => test.outcome === "unexpected");
    if (!failed.length) continue;
    const detail = JSON.parse(read(`${file.fileId}.json`) ?? "{}") as { tests?: ReportTest[] };
    for (const test of failed) {
      // The last attempt is the one that decided the outcome.
      const result = (detail.tests?.find((candidate) => candidate.testId === test.testId) ?? test).results?.at(-1);
      const error = result?.errors?.[0];
      const message = typeof error === "string" ? error : error?.message;
      const screenshot = result?.attachments?.findLast(
        (item) => item.contentType === "image/png" && item.name === "screenshot" && SCREENSHOT_PATH.test(item.path ?? ""),
      )?.path;
      failures.push({ title: (test.title || "Test").slice(0, 300), message: message ? readableError(message) : null, screenshot: screenshot ?? null });
      if (failures.length === MAX_FAILURES) return failures;
    }
  }
  return failures;
}

/** The app asks again and again while an incident is open. A finished report never changes, so each is read once. */
const known = new Map<string, Promise<ReportFailure[] | null>>();
const MAX_KNOWN = 200;

/**
 * Failed tests from a stored report. `storedUrl` is the report's own location in storage.
 * Never throws: without the report the app still shows that the run failed, and why in general.
 */
export async function loadReportFailures(storedUrl: string | null | undefined): Promise<ReportFailure[]> {
  if (!storedUrl) return [];
  let failures = known.get(storedUrl);
  if (!failures) {
    failures = readStoredReport(storedUrl);
    known.set(storedUrl, failures);
    if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
  }
  const found = await failures;
  if (!found) known.delete(storedUrl);
  return found ?? [];
}

/** Null when it could not be read this time. */
async function readStoredReport(storedUrl: string): Promise<ReportFailure[] | null> {
  try {
    const [bucket, ...key] = new URL(storedUrl).pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (!bucket || key.at(-1) !== "index.html") return [];
    const object = await getS3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key.join("/") }));
    if (!object.Body) return null;
    if ((object.ContentLength ?? Infinity) > MAX_REPORT_BYTES) {
      (object.Body as { destroy?: () => void }).destroy?.();
      return [];
    }
    return parseReportFailures(await object.Body.transformToString());
  } catch (error) {
    console.warn("Could not read failures from a report:", error instanceof Error ? error.name : "Unknown error");
    return null;
  }
}
