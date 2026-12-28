/** @jest-environment node */
import { deflateRawSync } from "node:zlib";
const mockSend = jest.fn();
jest.mock("@/lib/s3-proxy", () => ({ getS3Client: () => ({ send: mockSend }) }));

import { loadReportFailures, parseReportFailures, readableError } from "./report-failure";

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
  expect(parseReportFailures(html)).toEqual([{ title: "pays", message: "Error: button not found", screenshot: `data/${sha}.png` }]);
});

it("does not link a screenshot outside the report's own files", () => {
  for (const path of ["../../other-run/report/data/x.png", "https://evil.example/x.png", `data/${sha}.png?x=1`]) {
    expect(parseReportFailures(report(zip({ "report.json": summary, "f1.json": detail(path) })))[0].screenshot).toBeNull();
  }
});

it("returns nothing for a page without results and refuses a report that inflates too far", () => {
  expect(parseReportFailures("<html></html>")).toEqual([]);
  expect(() => parseReportFailures(report(Buffer.alloc(40)))).toThrow("no zip directory");
  expect(() => parseReportFailures(report(zip({ "report.json": "a".repeat(33 * 1024 * 1024) })))).toThrow();
});

it("shortens an error to what a phone can show", () => {
  expect(readableError("x".repeat(2000))).toHaveLength(1201);
  expect(readableError("   at spec.ts:1")).toBeNull();
});

it("reads a stored report once, and again only after a failed read", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  const url = "http://storage/reports/run-1/index.html";
  mockSend.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ ContentLength: 13, Body: { transformToString: async () => "<html></html>" } });
  expect(await loadReportFailures(url)).toEqual([]);
  await Promise.all([loadReportFailures(url), loadReportFailures(url)]);
  expect(await loadReportFailures(url)).toEqual([]);
  expect(mockSend).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 200; i += 1) await loadReportFailures(`http://storage/reports/other-${i}/index.html`);
  mockSend.mockClear();
  await loadReportFailures(url);
  expect(mockSend).toHaveBeenCalledTimes(1);
});
