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
const MAX_TESTS = 100;
const MAX_MESSAGE_LENGTH = 1200;
// A stored screenshot name: a content hash. Anything else in the report is not linked.
const SCREENSHOT_PATH = /^data\/[a-f0-9]{40,64}\.png$/;
// The worker names a script after its saved test: `<id>.spec.ts`, in a job with its place in front (`001-<id>.spec.ts`).
const SCRIPT_TEST_ID = /^(?:\d+-)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\.agent)?\.spec\.ts$/i;
const FRAME_LINE = /^(\d{1,7}):\d+\)?$/;
const MAX_ERRORS = 10;
/** A stack is at the end of its error. */
const MAX_STACK_LENGTH = 16_384;
/** For the whole download: a page waits for it. */
const READ_TIMEOUT_MS = 8_000;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

export type ReportFailure = { title: string; message: string | null; /** Path below the report, or null. */ screenshot: string | null; /** Where in the script it failed. */ line: number | null; /** The saved test whose script it is. */ testId: string | null; /** The only test in its script. */ alone: boolean };
export type ReportTestStatus = "failed" | "flaky" | "passed" | "skipped";
/** `failure` is an index in `failures`; null when the test passed or its error was not read. */
export type ReportTestRow = { title: string; group: string | null; status: ReportTestStatus; durationMs: number | null; failure: number | null };
export type RunReport = { counts: Record<ReportTestStatus, number>; tests: ReportTestRow[]; failures: ReportFailure[] };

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

type ReportTest = { testId?: string; title?: string; path?: string[]; projectName?: string; duration?: number; outcome?: string; results?: ReportResult[] };
type ReportResult = { errors?: Array<string | { message?: string }>; attachments?: Array<{ name?: string; contentType?: string; path?: string }> };

/** Playwright's error text for a small screen: no terminal colours, and without the code excerpt and call stack. */
export function readableError(raw: string): string | null {
  const lines: string[] = [];
  // Only the start is shown, and an error can hold millions of lines.
  for (const line of raw.slice(0, MAX_MESSAGE_LENGTH * 50).replace(ANSI, "").split("\n")) {
    if (/^\s*(?:>\s*)?\d+\s\|/.test(line) || /^\s*at\s\S/.test(line)) break;
    lines.push(line.trimEnd());
  }
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) return null;
  return text.length > MAX_MESSAGE_LENGTH ? `${text.slice(0, MAX_MESSAGE_LENGTH)}…` : text;
}

type ReportError = NonNullable<ReportResult["errors"]>[number];
const textOf = (error: ReportError | undefined) => (typeof error === "string" ? error : error?.message);

/** Where in its own script a test failed, from the stack; a test that hit its time limit has it in a later error. */
function lineOf(errors: ReportError[], fileName: string | undefined): number | null {
  if (!fileName) return null;
  for (const error of errors.slice(0, MAX_ERRORS)) {
    for (const raw of (textOf(error) ?? "").slice(-MAX_STACK_LENGTH).replace(ANSI, "").split("\n")) {
      const frame = raw.trim();
      const at = frame.startsWith("at ") ? frame.lastIndexOf(`/${fileName}:`) : -1;
      const line = at < 0 ? null : FRAME_LINE.exec(frame.slice(at + fileName.length + 2));
      if (line) return Number(line[1]);
    }
  }
  return null;
}

const STATUS: Record<string, ReportTestStatus> = { unexpected: "failed", flaky: "flaky", expected: "passed", skipped: "skipped" };
const ORDER: ReportTestStatus[] = ["failed", "flaky", "passed", "skipped"];

/** The tests of a Playwright HTML report, failed ones first, with the error and screenshot of the first few failures. Null when the page holds no results. */
export function parseReport(html: string): RunReport | null {
  const embedded = EMBEDDED_REPORT.exec(html)?.[1];
  if (!embedded) return null;
  const read = openZip(Buffer.from(embedded, "base64"));
  const summary = JSON.parse(read("report.json") ?? "{}") as { files?: Array<{ fileId?: string; fileName?: string; tests?: ReportTest[] }> };
  const counts = { failed: 0, flaky: 0, passed: 0, skipped: 0 };
  const failures: ReportFailure[] = [];
  const tests: ReportTestRow[] = [];
  for (const file of summary.files ?? []) {
    let detail: { tests?: ReportTest[] } | undefined;
    for (const test of file.tests ?? []) {
      const status = Object.hasOwn(STATUS, test.outcome ?? "") ? STATUS[test.outcome!]! : null;
      if (!status) continue;
      counts[status]++;
      const title = (test.title || "Test").slice(0, 300);
      let failure: number | null = null;
      if (status === "failed" && failures.length < MAX_FAILURES) {
        detail ??= JSON.parse(read(`${file.fileId}.json`) ?? "{}") as { tests?: ReportTest[] };
        // The last attempt is the one that decided the outcome.
        const result = (detail.tests?.find((candidate) => candidate.testId === test.testId) ?? test).results?.at(-1);
        const message = textOf(result?.errors?.[0]);
        const fileName = file.fileName?.split("/").pop();
        const screenshot = result?.attachments?.findLast(
          (item) => item.contentType === "image/png" && item.name === "screenshot" && SCREENSHOT_PATH.test(item.path ?? ""),
        )?.path;
        failure = failures.push({
          title,
          message: message ? readableError(message) : null,
          screenshot: screenshot ?? null,
          line: lineOf(result?.errors ?? [], fileName),
          testId: SCRIPT_TEST_ID.exec(fileName ?? "")?.[1] ?? null,
          alone: file.tests!.length === 1,
        }) - 1;
      }
      const group = [test.projectName, ...(test.path ?? [])].filter(Boolean).join(" › ").slice(0, 200) || null;
      tests.push({ title, group, status, durationMs: typeof test.duration === "number" ? Math.round(test.duration) : null, failure });
    }
  }
  tests.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status));
  return { counts, tests: tests.slice(0, MAX_TESTS), failures };
}

type Stored = { report: RunReport | null };

/** The app asks again and again while an incident is open. A finished report never changes, so each is read once. */
const known = new Map<string, Promise<Stored | null>>();
const MAX_KNOWN = 200;

/**
 * What a stored report says. `storedUrl` is the report's own location in storage. Never throws: null when there is no
 * report, it was deleted, or it could not be read, and the app still shows that the run failed, and why in general.
 */
export async function loadReport(storedUrl: string | null | undefined): Promise<RunReport | null> {
  if (!storedUrl) return null;
  let stored = known.get(storedUrl);
  if (!stored) {
    stored = readStoredReport(storedUrl);
    known.set(storedUrl, stored);
    if (known.size > MAX_KNOWN) known.delete(known.keys().next().value!);
  }
  const found = await stored;
  if (!found) known.delete(storedUrl);
  return found?.report ?? null;
}

/** Null when it could not be read this time. */
async function readStoredReport(storedUrl: string): Promise<Stored | null> {
  try {
    const [bucket, ...key] = new URL(storedUrl).pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (!bucket || key.at(-1) !== "index.html") return { report: null };
    const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
    // The client does not end a wait between two tries, nor a body that keeps sending a few bytes.
    const expired = new Promise<never>((_, reject) => deadline.addEventListener("abort", () => reject(deadline.reason), { once: true }));
    return await Promise.race([download(bucket, key.join("/"), deadline), expired]);
  } catch (error) {
    console.warn("Could not read a stored report:", error instanceof Error ? error.name : "Unknown error");
    return null;
  }
}

async function download(bucket: string, key: string, deadline: AbortSignal): Promise<Stored | null> {
  const object = await getS3Client().send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: deadline });
  if (!object.Body) return null;
  const stop = () => (object.Body as { destroy?: () => void }).destroy?.();
  if (deadline.aborted) {
    stop();
    return null;
  }
  deadline.addEventListener("abort", stop, { once: true });
  if ((object.ContentLength ?? Infinity) > MAX_REPORT_BYTES) {
    stop();
    return { report: null };
  }
  const html = await object.Body.transformToString();
  try {
    // A copy: a short piece of a long text keeps all of it in memory.
    return { report: structuredClone(parseReport(html)) };
  } catch (error) {
    // It will not parse next time either, so it is not read again.
    console.warn("Could not parse a stored report:", error instanceof Error ? error.name : "Unknown error");
    return { report: null };
  }
}
