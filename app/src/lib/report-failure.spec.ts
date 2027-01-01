/** @jest-environment node */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { deflateRawSync } from "node:zlib";
const mockSend = jest.fn();
jest.mock("@/lib/s3-proxy", () => ({ getS3Client: () => ({ send: mockSend }) }));

import { loadReport, parseReport, readableError } from "./report-failure";

/** The smallest zip a Playwright report can hold: local headers, the directory and its end record. */
function zip(files: Record<string, unknown>, method: 0 | 8 = 8) {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const text = Buffer.from(JSON.stringify(value));
    const data = method === 8 ? deflateRawSync(text) : text;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, Buffer.from(name), data);
    directory.push(central, Buffer.from(name));
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, ...directory, end]);
}
const report = (data: Buffer) => `<html><template id="playwrightReportBase64">data:application/zip;base64,${data.toString("base64")}</template></html>`;

const sha = "a".repeat(40);
const summary = { files: [{ fileId: "f1", tests: [{ testId: "t1", title: "pays", outcome: "unexpected" }, { testId: "t2", title: "opens", outcome: "expected" }] }] };
const detail = (attachmentPath: string) => ({
  tests: [{
    testId: "t1",
    results: [
      { errors: [{ message: "first try" }], attachments: [] },
      { errors: [{ message: "\u001b[31mError: button not found\u001b[39m\n\n  10 | await pay();\n    at spec.ts:10" }], attachments: [{ name: "screenshot", contentType: "image/png", path: attachmentPath }] },
    ],
  }],
});

it.each([0, 8] as const)("reads the last attempt of each failed test (compression %i)", (method) => {
  const html = report(zip({ "report.json": summary, "f1.json": detail(`data/${sha}.png`) }, method));
  expect(parseReport(html)?.failures).toEqual([{ title: "pays", message: "Error: button not found", screenshot: `data/${sha}.png`, line: null, testId: null, alone: false }]);
});

it("does not link a screenshot outside the report's own files", () => {
  for (const path of ["../../other-run/report/data/x.png", "https://evil.example/x.png", `data/${sha}.png?x=1`]) {
    expect(parseReport(report(zip({ "report.json": summary, "f1.json": detail(path) })))!.failures[0].screenshot).toBeNull();
  }
});

it("returns nothing for a page without results and refuses a report that inflates too far", () => {
  expect(parseReport("<html></html>")).toBeNull();
  expect(() => parseReport(report(Buffer.alloc(40)))).toThrow("no zip directory");
  expect(() => parseReport(report(zip({ "report.json": "a".repeat(33 * 1024 * 1024) })))).toThrow();
});

// Field names and outcomes as Playwright 1.64 writes them.
it("lists every test with its result, failed ones first, and links each failure to its error", () => {
  const test = (testId: string, title: string, outcome: string, duration: number, more = {}) => ({ testId, title, outcome, duration, path: [], projectName: "", ...more });
  const files = [
    { fileId: "f0", tests: [test("s1", "signs in", "expected", 1215.4), test("s2", "gift card", "skipped", 0), test("s3", "discount", "flaky", 185), test("s4", "from the future", "exploded", 5)] },
    { fileId: "f1", tests: [test("t1", "pays", "unexpected", 6166, { path: ["Checkout", "Card"], projectName: "chromium" })] },
  ];
  const parsed = parseReport(report(zip({ "report.json": { files }, "f1.json": detail(`data/${sha}.png`) })))!;
  expect(parsed.counts).toEqual({ failed: 1, flaky: 1, passed: 1, skipped: 1 });
  expect(parsed.tests).toEqual([
    { title: "pays", group: "chromium › Checkout › Card", status: "failed", durationMs: 6166, failure: 0 },
    { title: "discount", group: null, status: "flaky", durationMs: 185, failure: null },
    { title: "signs in", group: null, status: "passed", durationMs: 1215, failure: null },
    { title: "gift card", group: null, status: "skipped", durationMs: 0, failure: null },
  ]);
});

it("counts every test but lists at most 100, and reads at most 5 errors", () => {
  const tests = Array.from({ length: 130 }, (_, n) => ({ testId: `t${n}`, title: `test ${n}`, outcome: n >= 120 ? "unexpected" : "expected" }));
  const parsed = parseReport(report(zip({ "report.json": { files: [{ fileId: "f1", tests }] } })))!;
  expect(parsed.counts).toMatchObject({ failed: 10, passed: 120 });
  expect(parsed.tests).toHaveLength(100);
  expect(parsed.tests.slice(0, 11).map((row) => row.status)).toEqual([...Array(10).fill("failed"), "passed"]);
  expect(parsed.failures).toHaveLength(5);
  expect(parsed.tests.slice(4, 6).map((row) => [row.failure, row.durationMs])).toEqual([[4, null], [null, null]]);
});

// The error text and file names as Playwright 1.64.1 and the worker write them.
it.each([
  ["001-12345678-1234-4123-8123-123456789012.spec.ts", "12345678-1234-4123-8123-123456789012"],
  ["12345678-1234-4123-8123-123456789012.agent.spec.ts", "12345678-1234-4123-8123-123456789012"],
  ["checkout.spec.ts", null],
])("finds the saved test and the line of a failure in %s", (fileName, testId) => {
  const message = `Error: \u001b[2mexpect(\u001b[22mreceived).toBe(expected)\n\n> 3 |   expect(1).toBe(2);\n\u001b[2m    at /tmp/tests/${fileName}:3:13\u001b[22m`;
  const tests = [{ testId: "t1", title: "pays", outcome: "unexpected", results: [{ errors: [{ message }] }] }];
  const parsed = parseReport(report(zip({ "report.json": { files: [{ fileId: "f1", fileName, tests }] }, "f1.json": { tests } })))!;
  expect(parsed.failures).toEqual([{ title: "pays", message: "Error: expect(received).toBe(expected)", screenshot: null, line: 3, testId, alone: true }]);
});

it("finds the line of a test that hit its time limit in its second error", () => {
  const errors = [{ message: "Test timeout of 200ms exceeded." }, { message: "Error: locator.click: Test timeout of 200ms exceeded.\n    at /tmp/tests/pay.spec.ts:7:3" }];
  const tests = [{ testId: "t1", title: "pays", outcome: "unexpected", results: [{ errors }] }];
  const parsed = parseReport(report(zip({ "report.json": { files: [{ fileId: "f1", fileName: "pay.spec.ts", tests }] }, "f1.json": { tests } })))!;
  expect(parsed.failures[0]).toMatchObject({ message: "Test timeout of 200ms exceeded.", line: 7 });
});

const failureWith = (errors: unknown[]) => {
  const tests = [{ testId: "t1", title: "pays", outcome: "unexpected", results: [{ errors }] }];
  return parseReport(report(zip({ "report.json": { files: [{ fileId: "f1", fileName: "pay.spec.ts", tests }] }, "f1.json": { tests } })))!.failures[0]!;
};

it.each([
  ["a file name in the message", "Error: see pay.spec.ts:99:1 and /tmp/pay.spec.ts:98:1"],
  ["a frame of another file", "Error: no\n    at /tmp/tests/other.spec.ts:5:1\n    at /tmp/tests/repay.spec.ts:6:1"],
  ["a frame without a position", "Error: no\n    at /tmp/tests/pay.spec.ts:5"],
])("gives no line for %s", (_name, message) => {
  expect(failureWith([{ message }]).line).toBeNull();
});

it("takes the first frame of the test's own file, with or without a function name", () => {
  expect(failureWith([{ message: "Error: pay.spec.ts:99:1\n    at run (/tmp/lib.ts:1:1)\n    at pay (/tmp/tests/pay.spec.ts:12:3)\n    at /tmp/tests/pay.spec.ts:20:3" }]).line).toBe(12);
});

it("looks at a few errors and at the end of each only", () => {
  const frame = "    at /tmp/tests/pay.spec.ts:7:3";
  const none = { message: "Error: no" };
  expect(failureWith([...Array(9).fill(none), { message: frame }]).line).toBe(7);
  expect(failureWith([...Array(10).fill(none), { message: frame }]).line).toBeNull();
  expect(failureWith([{ message: `${"x".repeat(50_000)}\n${frame}` }]).line).toBe(7);
  expect(failureWith([{ message: `${frame}\n${"x".repeat(50_000)}` }]).line).toBeNull();
});

it("shortens an error to what a phone can show", () => {
  expect(readableError("x".repeat(2000))).toHaveLength(1201);
  expect(readableError("   at spec.ts:1")).toBeNull();
  // Only the start of a huge error is read: text after it does not count.
  expect(readableError(`${"\n".repeat(100_000)}late`)).toBeNull();
});

it("reads a stored report once, and again only after a failed read", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  const url = "http://storage/reports/run-1/index.html";
  mockSend.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ ContentLength: 13, Body: { transformToString: async () => "<html></html>" } });
  expect(await loadReport(url)).toBeNull();
  await Promise.all([loadReport(url), loadReport(url)]);
  expect(await loadReport(url)).toBeNull();
  expect(mockSend).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 200; i += 1) await loadReport(`http://storage/reports/other-${i}/index.html`);
  mockSend.mockClear();
  await loadReport(url);
  expect(mockSend).toHaveBeenCalledTimes(1);
});

it("does not download a report again that can never be parsed", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  mockSend.mockReset().mockResolvedValue({ ContentLength: 13, Body: { transformToString: async () => report(Buffer.alloc(40)) } });
  const url = "http://storage/reports/broken/index.html";
  expect(await loadReport(url)).toBeNull();
  expect(await loadReport(url)).toBeNull();
  expect(mockSend).toHaveBeenCalledTimes(1);
});

it("gives up on a storage that keeps sending, and tries again the next time", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  const deadline = new AbortController();
  const timeout = jest.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const destroy = jest.fn();
  mockSend.mockReset().mockResolvedValue({ ContentLength: 13, Body: { transformToString: () => new Promise(() => undefined), destroy } });
  const url = "http://storage/reports/slow/index.html";
  const reading = loadReport(url);
  await new Promise(setImmediate);
  expect(mockSend.mock.calls[0][1]).toEqual({ abortSignal: deadline.signal });
  deadline.abort(new Error("late"));
  expect(await reading).toBeNull();
  expect(destroy).toHaveBeenCalledTimes(1);
  await loadReport(url);
  expect(mockSend).toHaveBeenCalledTimes(2);
  timeout.mockRestore();
});

it("does not wait past its time limit for a storage that asks to come back later, and ends a late answer", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  const deadline = new AbortController();
  const timeout = jest.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const [destroy, transformToString] = [jest.fn(), jest.fn()];
  let answer!: (object: unknown) => void;
  mockSend.mockReset().mockReturnValue(new Promise((resolve) => { answer = resolve; }));
  const reading = loadReport("http://storage/reports/busy/index.html");
  await new Promise(setImmediate);
  deadline.abort(new Error("late"));
  expect(await reading).toBeNull();
  answer({ ContentLength: 13, Body: { transformToString, destroy } });
  await new Promise(setImmediate);
  expect(destroy).toHaveBeenCalledTimes(1);
  expect(transformToString).not.toHaveBeenCalled();
  timeout.mockRestore();
});

it("does not keep a huge error in memory for its first lines", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  const heap = () => { gc(); return process.memoryUsage().heapUsed; };
  const tests = [{ testId: "t1", title: "pays", outcome: "unexpected", results: [{ errors: [{ message: "x".repeat(8_000_000) }] }] }];
  const html = report(zip({ "report.json": { files: [{ fileId: "f1", tests }] }, "f1.json": { tests: [] } }));
  mockSend.mockReset().mockResolvedValue({ ContentLength: 13, Body: { transformToString: async () => html } });
  const before = heap();
  for (let i = 0; i < 4; i += 1) expect((await loadReport(`http://storage/reports/huge-${i}/index.html`))?.failures[0]?.message).toHaveLength(1201);
  // Four whole messages would be 32 MB.
  expect(heap() - before).toBeLessThan(8_000_000);
});
