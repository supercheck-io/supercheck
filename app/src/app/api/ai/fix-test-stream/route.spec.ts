/** @jest-environment node */
jest.mock("@/lib/ai/ai-security", () => ({ AISecurityService: { validateInputs: jest.fn((body) => body) }, AuthService: { validateUserAccess: jest.fn(), canAccessTestReport: jest.fn(), checkRateLimit: jest.fn() } }));
jest.mock("@/lib/ai/ai-streaming-service", () => ({ AIStreamingService: { generateStreamingResponse: jest.fn() } }));
jest.mock("@/lib/ai/ai-prompts", () => ({ AIPromptBuilder: { buildK6FixPrompt: jest.fn(() => "prompt"), buildBasicFixPrompt: jest.fn(() => "basic prompt"), buildMarkdownContextPrompt: jest.fn(() => "context prompt"), generateGuidanceMessage: jest.fn(() => "Retry after the report is ready") } }));
jest.mock("@/lib/ai/ai-service", () => ({ AIFixService: { generateScriptFix: jest.fn() } }));
jest.mock("@/lib/session", () => ({ getActiveOrganization: jest.fn() }));
jest.mock("@/lib/services/usage-tracker", () => ({ usageTracker: { consumeAICredit: jest.fn(), refundAICredit: jest.fn() } }));
jest.mock("@/lib/services/subscription-service", () => ({ subscriptionService: { blockUntilSubscribed: jest.fn(), requireValidPolarCustomer: jest.fn() } }));
jest.mock("@/lib/audit-logger", () => ({ logAuditEvent: jest.fn() }));
jest.mock("next/headers", () => ({ headers: jest.fn(async () => new Headers()) }));
jest.mock("@/utils/db", () => ({ db: { query: { runs: { findFirst: jest.fn() } } } }));
jest.mock("@aws-sdk/client-s3", () => {
  const send = jest.fn(async () => ({}));
  return { S3Client: jest.fn(() => ({ send })), ListObjectsV2Command: jest.fn(), GetObjectCommand: jest.fn((input) => ({ input })), __send: send };
});
import { NextRequest } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import { db } from "@/utils/db";
import { AIPromptBuilder } from "@/lib/ai/ai-prompts";
import { AuthService } from "@/lib/ai/ai-security";
import { AIFixService } from "@/lib/ai/ai-service";
import { AIStreamingService } from "@/lib/ai/ai-streaming-service";
import { getActiveOrganization } from "@/lib/session";
import { usageTracker } from "@/lib/services/usage-tracker";
import { POST } from "./route";
import { POST as fixTest } from "../fix-test/route";

const request = () => new NextRequest("http://localhost/api/ai/fix-test-stream", { method: "POST", body: JSON.stringify({ testId: "saved-test-id", testType: "performance", failedScript: "export default function() {}" }) });
describe("streaming AI Fix artifact access", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(AuthService.validateUserAccess).mockResolvedValue({ user: { id: "user", email: "user@example.test", organizationId: "org" } });
    jest.mocked(AuthService.canAccessTestReport).mockResolvedValue(true);
    jest.mocked(getActiveOrganization).mockResolvedValue({ id: "org" } as never);
    jest.mocked(usageTracker.consumeAICredit).mockResolvedValue({ allowed: true } as never);
    jest.mocked(db.query.runs.findFirst).mockResolvedValue({ id: "latest-run-id" } as never);
    jest.mocked(AIStreamingService.generateStreamingResponse).mockResolvedValue({ stream: new ReadableStream({ start: (controller) => controller.close() }), model: "test" });
  });
  it("charges the organization checked for report access even if the active org changes meanwhile", async () => {
    jest.mocked(getActiveOrganization).mockResolvedValue({ id: "org-other" } as never);
    await POST(request());
    expect(usageTracker.consumeAICredit).toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(usageTracker.consumeAICredit).mock.calls)).not.toContain("org-other");
  });
  it("denies unauthorized reports before consuming credit or loading artifacts", async () => {
    jest.mocked(AuthService.canAccessTestReport).mockResolvedValue(false);
    expect((await POST(request())).status).toBe(404);
    expect(usageTracker.consumeAICredit).not.toHaveBeenCalled();
    expect(db.query.runs.findFirst).not.toHaveBeenCalled();
  });
  it.each([["streaming", POST], ["regular", fixTest]] as const)("does not consume AI credit when the %s fix has no report", async (_name, post) => {
    jest.mocked(db.query.runs.findFirst).mockResolvedValue(undefined);
    const response = await post(new NextRequest("http://localhost/api/ai/fix-test", { method: "POST",
      body: JSON.stringify({ testId: "saved-test-id", testType: "browser", failedScript: "test('example', async () => {})" }) }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ reason: "report_not_available" });
    expect(usageTracker.consumeAICredit).not.toHaveBeenCalled();
    expect(AIStreamingService.generateStreamingResponse).not.toHaveBeenCalled();
  });
  it.each([["streaming", POST], ["regular", fixTest]] as const)("reads the %s Playwright report from the newest run's directory, not the test id", async (_name, post) => {
    await post(new NextRequest("http://localhost/api/ai/fix-test", { method: "POST",
      body: JSON.stringify({ testId: "saved-test-id", testType: "browser", failedScript: "test('example', async () => {})" }) }));
    const { __send: send } = jest.requireMock("@aws-sdk/client-s3") as { __send: jest.Mock };
    const { ListObjectsV2Command } = jest.requireMock("@aws-sdk/client-s3") as { ListObjectsV2Command: jest.Mock };
    const keys = [
      ...ListObjectsV2Command.mock.calls.map(([input]) => input.Prefix),
      ...send.mock.calls.map(([command]) => command?.input?.Key).filter(Boolean),
    ];
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key: string) => key.startsWith("latest-run-id/report/"))).toBe(true);
  });
  it.each([null, "job-id"])("selects the newest canonical run and worker artifact layout (job=%s)", async (jobId) => {
    // No run has this id as its primary key, so the newest run carrying it as metadata.testId wins.
    jest.mocked(db.query.runs.findFirst).mockResolvedValueOnce(undefined).mockResolvedValue({ id: "latest-run-id", jobId } as never);
    expect((await POST(request())).status).toBe(200);
    const options = jest.mocked(db.query.runs.findFirst).mock.calls[1][0];
    expect(options?.orderBy).toHaveLength(1);
    const ordering = options?.orderBy as import("drizzle-orm").SQL[];
    expect(new PgDialect().sqlToQuery(ordering[0]).sql).toContain('"created_at" desc');
    const { __send: send } = jest.requireMock("@aws-sdk/client-s3") as { __send: jest.Mock };
    expect(send.mock.calls.map(([command]) => command.input)).toEqual([
      { Bucket: jobId ? process.env.S3_K6_JOB_BUCKET_NAME || "k6-job-artifacts" : process.env.S3_K6_TEST_BUCKET_NAME || "k6-test-artifacts", Key: "latest-run-id/report/console.log", Range: "bytes=-500000" },
      { Bucket: jobId ? process.env.S3_K6_JOB_BUCKET_NAME || "k6-job-artifacts" : process.env.S3_K6_TEST_BUCKET_NAME || "k6-test-artifacts", Key: "latest-run-id/report/summary.json", Range: `bytes=0-${5 * 1024 * 1024}` },
    ]);
  });
  describe("the worker's own error at the end of a k6 log", () => {
    const { __send: send } = jest.requireMock("@aws-sdk/client-s3") as { __send: jest.Mock };
    const before = process.env.SELF_HOSTED;
    afterEach(() => {
      send.mockImplementation(async () => ({}));
      if (before === undefined) delete process.env.SELF_HOSTED; else process.env.SELF_HOSTED = before;
    });

    it.each([["false", "checks failed"], ["true", "checks failed\n\n[stderr]\npods is forbidden on 10.0.0.9"]])("reaches the AI provider only on a self-hosted server (SELF_HOSTED=%s)", async (selfHosted, sent) => {
      process.env.SELF_HOSTED = selfHosted;
      send.mockImplementation(async () => ({ ContentLength: 60, Body: { transformToByteArray: async () => new TextEncoder().encode("checks failed\n\n[stderr]\npods is forbidden on 10.0.0.9") } }));
      expect((await POST(request())).status).toBe(200);
      expect(jest.mocked(AIPromptBuilder.buildK6FixPrompt).mock.calls[0][0].consoleLog).toBe(sent);
    });
  });
  describe("without a markdown report", () => {
    const browserFix = (post: typeof POST) => post(new NextRequest("http://localhost/api/ai/fix-test", { method: "POST",
      body: JSON.stringify({ testId: "saved-test-id", testType: "browser", failedScript: "test('example', async () => {})" }) }));
    const { __send: send } = jest.requireMock("@aws-sdk/client-s3") as { __send: jest.Mock };
    const reads = () => send.mock.calls.map(([command]) => command.input).filter(Boolean);
    const serve = (files: Record<string, { text: string; size?: number }>) => {
      send.mockImplementation(async (command: { input?: { Key: string } }) => {
        if (!command.input) return {};
        const file = files[command.input.Key.replace("latest-run-id/report/", "")];
        if (!file) throw new Error("NoSuchKey");
        return { ContentLength: file.size ?? file.text.length, Body: { transformToByteArray: async () => new TextEncoder().encode(file.text) } };
      });
    };
    afterEach(() => { send.mockImplementation(async () => ({})); });

    it("tells the model about the failures in results.json, without reading the HTML report", async () => {
      const failure = { status: "failed", error: { message: "expect(received).toBe(expected)", stack: "at a.spec.ts:3:1" } };
      serve({ "results.json": { text: JSON.stringify({ suites: [{ title: "a.spec.ts", specs: [{ title: "adds", tests: [{ results: [failure] }] }] }] }) }, "index.html": { text: "<html></html>" } });
      expect((await browserFix(POST)).status).toBe(200);
      const { markdownContent } = jest.mocked(AIPromptBuilder.buildMarkdownContextPrompt).mock.calls[0][0];
      expect(markdownContent).toContain("a.spec.ts > adds");
      expect(markdownContent).toContain("expect(received).toBe(expected)");
      expect(markdownContent).toContain("at a.spec.ts:3:1");
      expect(reads().map(({ Key }) => Key)).toEqual(["latest-run-id/report/results.json"]);
    });

    it("counts a failure that Playwright writes twice once, without its colour codes", async () => {
      // `error` repeats the first of `errors`, which also carries the code around the failing line.
      const message = "Error: \u001b[2mexpect(\u001b[22m\u001b[31mreceived\u001b[39m\u001b[2m)\u001b[22m";
      const result = { status: "failed", error: { message, stack: message }, errors: [{ message: `${message}\n\n> 2 | expect(a)\n    at a.spec.ts:2:81` }, { message: "second" }] };
      serve({ "results.json": { text: JSON.stringify({ suites: [{ title: "a.spec.ts", specs: [{ title: "adds", tests: [{ results: [result] }] }] }] }) } });
      expect((await browserFix(POST)).status).toBe(200);
      const { markdownContent } = jest.mocked(AIPromptBuilder.buildMarkdownContextPrompt).mock.calls[0][0];
      expect(markdownContent).toContain("**Total Errors**: 2");
      expect(markdownContent.match(/Error: expect\(received\)/g)).toHaveLength(1);
      expect(markdownContent).toContain("> 2 | expect(a)\n    at a.spec.ts:2:81");
      expect(markdownContent).not.toContain("[31m");
    });

    it("stays fast on nested lists where Playwright writes a text", async () => {
      let nested: unknown = "a".repeat(2_000_000);
      for (let i = 0; i < 2_000; i++) nested = ["b", nested];
      const failure = { status: "failed", error: { message: "real", stack: nested } };
      serve({ "results.json": { text: JSON.stringify({ suites: [{ title: nested, specs: [{ title: "adds", tests: [{ results: [failure, { status: "failed", error: { message: 5 } }] }] }] }] }) } });
      const start = performance.now();
      expect((await browserFix(POST)).status).toBe(200);
      expect(performance.now() - start).toBeLessThan(1_000);
      const { markdownContent } = jest.mocked(AIPromptBuilder.buildMarkdownContextPrompt).mock.calls[0][0];
      expect(markdownContent).toContain("## Error 1: adds\n\n**Message**: real\n");
      expect(markdownContent).toContain("## Error 2: adds\n\n**Message**: Test failed\n");
    });

    it("keeps the text it builds small when a run reports huge failures", async () => {
      const failure = { status: "failed", error: { message: "x".repeat(20_000), stack: "y".repeat(20_000) } };
      serve({ "results.json": { text: JSON.stringify({ suites: [{ title: "z".repeat(20_000), specs: [{ tests: [{ results: Array(100).fill(failure) }] }] }] }) } });
      expect((await browserFix(POST)).status).toBe(200);
      const { markdownContent } = jest.mocked(AIPromptBuilder.buildMarkdownContextPrompt).mock.calls[0][0];
      expect(markdownContent.length).toBeLessThan(1_000_000);
    });

    it.each([["streaming", POST], ["regular", fixTest]] as const)("starts the %s fix from the script alone when only the HTML report can be used", async (_name, post) => {
      jest.mocked(AIFixService.generateScriptFix).mockResolvedValue({ fixedScript: "", explanation: "", usage: {} } as never);
      serve({ "results.json": { text: "{}", size: 6 * 1024 * 1024 }, "index.html": { text: "<" } });
      await browserFix(post);
      expect(AIPromptBuilder.buildBasicFixPrompt).toHaveBeenCalledTimes(1);
      expect(AIPromptBuilder.buildMarkdownContextPrompt).not.toHaveBeenCalled();
      expect(reads().find(({ Key }) => Key.endsWith("index.html"))).toMatchObject({ Range: "bytes=0-0" });
    });
  });
  it.each([["streaming", POST], ["regular", fixTest]] as const)("returns 400, not 500, for malformed or invalid %s fix input", async (_name, post) => {
    jest.mocked(jest.requireMock("@/lib/ai/ai-security").AISecurityService.validateInputs).mockImplementationOnce(() => { throw new Error("Invalid failedScript parameter"); });
    const invalid = await post(new NextRequest("http://localhost/api/ai/fix-test", { method: "POST", body: JSON.stringify({ testId: "t", testType: "browser", failedScript: 5 }) }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ success: false, reason: "invalid_request", message: "Invalid request body" });
    const malformed = await post(new NextRequest("http://localhost/api/ai/fix-test", { method: "POST", body: "{not json" }));
    expect(malformed.status).toBe(400);
    expect(AuthService.validateUserAccess).not.toHaveBeenCalled();
  });
});
