/** @jest-environment node */
jest.mock("ai", () => ({ streamText: jest.fn() }));
jest.mock("./ai-provider", () => ({ getActualModelName: () => "test-model", getProviderGenerationOptions: () => ({}), getProviderModel: () => ({}), validateAIConfiguration: jest.fn() }));
jest.mock("./ai-rate-limiter", () => ({ aiRateLimiter: { checkAndTrackTokens: jest.fn(async () => ({ allowed: true })), checkRateLimit: jest.fn(async () => ({ allowed: true })) } }));
jest.mock("./ai-code-validator", () => ({ aiCodeValidator: { quickValidate: () => ({ hasIssues: false }) } }));
jest.mock("@/lib/feature-flags", () => ({ isSelfHosted: () => false }));
jest.mock("@/lib/queue", () => ({ getRedisConnection: jest.fn() }));
import { streamText } from "ai";
import { aiRateLimiter } from "./ai-rate-limiter";
import { getRedisConnection } from "@/lib/queue";
import { AIStreamingService } from "./ai-streaming-service";

describe("a provider failure, through the real AI SDK", () => {
  const real = jest.requireActual<typeof import("ai")>("ai");
  const { MockLanguageModelV3, simulateReadableStream } = jest.requireActual<typeof import("ai/test")>("ai/test");
  const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };
  const failure = (statusCode: number) =>
    new real.APICallError({ message: "provider said no", url: "https://ai.example.test", requestBodyValues: { prompt: "my-private-script" }, statusCode, isRetryable: false });
  const answer = async (doStream: () => Promise<unknown>, request: { isReport?: boolean; idempotencyKey?: string } = {}) => {
    jest.mocked(streamText).mockImplementation(((options: Parameters<typeof real.streamText>[0]) =>
      real.streamText({ ...options, maxRetries: 0, model: new MockLanguageModelV3({ doStream: doStream as never }) } as never)) as never);
    const onNoContent = jest.fn(async () => undefined);
    const { stream } = await AIStreamingService.generateStreamingResponse({ prompt: "my-private-script", orgId: "org", onNoContent, ...request });
    return { body: await new Response(stream).text(), onNoContent };
  };
  let logged: jest.SpyInstance;
  beforeEach(() => { logged = jest.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => logged.mockRestore());

  it("ends with an error, not as done, when the provider breaks off in the middle of the answer", async () => {
    const { body } = await answer(async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "half a scr" },
          { type: "error", error: failure(500) },
          { type: "finish", finishReason: { unified: "error", raw: "error" }, usage },
        ],
      }),
    }));
    expect(body).toContain("half a scr");
    expect(body).toContain('"type":"error"');
    expect(body).not.toContain('"type":"done"');
  });

  it.each([
    ["a cut script ends with an error that says why", "length", false, { code: "too_long", done: false, note: false, cached: false }],
    ["a cut report ends as done with a note", "length", true, { code: undefined, done: true, note: true, cached: false }],
    ["a complete script ends as done", "stop", false, { code: undefined, done: true, note: false, cached: true }],
    ["a complete report ends as done", "stop", true, { code: undefined, done: true, note: false, cached: true }],
  ])("%s, keeps its credit, and only a complete answer is cached", async (_name, unified, isReport, expected) => {
    const redis = { get: jest.fn(async () => null), set: jest.fn() };
    jest.mocked(getRedisConnection).mockResolvedValue(redis as never);
    const { body, onNoContent } = await answer(async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "await page.goto(" },
          { type: "text-end", id: "t" },
          { type: "finish", finishReason: { unified, raw: unified }, usage },
        ],
      }),
    }), { isReport, idempotencyKey: "key" });
    const events = body.trim().split("\n\n").map((line) => JSON.parse(line.slice(6)) as { type: string; content?: string; code?: string; error?: string });
    const text = events.map((event) => event.content ?? "").join("");
    expect(text).toMatch(/^await page\.goto\(/);
    const last = events.at(-1)!;
    expect({ code: last.code, done: last.type === "done", note: text.includes("This report was cut"), cached: redis.set.mock.calls.length > 0 }).toEqual(expected);
    if (expected.code) expect(last.error).toBe("The AI answer was too long and was cut. Try a shorter script or request.");
    expect(onNoContent).not.toHaveBeenCalled();
  });

  it.each([
    ["a script says why", false, true],
    ["a report gets the general error", true, false],
  ])("when the limit is used up before any text, %s and gives the credit back", async (_name, isReport, saysTooLong) => {
    const { body, onNoContent } = await answer(async () => ({
      stream: simulateReadableStream({
        chunks: [{ type: "stream-start", warnings: [] }, { type: "finish", finishReason: { unified: "length", raw: "length" }, usage }],
      }),
    }), { isReport });
    expect(body).toContain('"type":"error"');
    expect(body.includes('"code":"too_long"')).toBe(saysTooLong);
    expect(onNoContent).toHaveBeenCalledTimes(1);
  });

  it.each([["script", false], ["report", true]])("ends a %s the provider filtered half way with an error, and does not cache it", async (_name, isReport) => {
    const redis = { get: jest.fn(async () => null), set: jest.fn() };
    jest.mocked(getRedisConnection).mockResolvedValue(redis as never);
    const { body } = await answer(async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "await page.goto(" },
          { type: "text-end", id: "t" },
          { type: "finish", finishReason: { unified: "content-filter", raw: "content_filter" }, usage },
        ],
      }),
    }), { isReport, idempotencyKey: "key" });
    expect(body).toContain('"type":"error"');
    expect(body).not.toContain('"type":"done"');
    expect(redis.set).not.toHaveBeenCalled();
  });

  it("says when the provider's rate limit was hit, and gives the credit back", async () => {
    const { body, onNoContent } = await answer(async () => { throw Object.assign(failure(429), { message: "429 Too Many Requests" }); });
    expect(body).toContain('"code":"rate_limit"');
    expect(onNoContent).toHaveBeenCalledTimes(1);
  });

  // The SDK quotes a response it cannot read in the message, and providers echo the prompt in it.
  const unreadable = () => new real.JSONParseError({ text: "my-private-script", cause: new Error("bad json") });

  it("keeps the customer's prompt out of the error when the request cannot start", async () => {
    jest.mocked(streamText).mockImplementation(() => { throw unreadable(); });
    const error = await AIStreamingService.generateStreamingResponse({ prompt: "my-private-script", orgId: "org" }).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/^AI_FIX_ERROR: JSON parsing failed/);
    expect([error, ...logged.mock.calls].map(String).join("\n")).not.toContain("my-private-script");
  });

  it.each([
    ["an error answer", () => failure(500), "provider said no"],
    ["an unreadable answer", unreadable, "JSON parsing failed"],
  ])("keeps the customer's prompt out of the server log: %s", async (_name, error, expected) => {
    await answer(async () => { throw error(); });
    const { inspect } = jest.requireActual<typeof import("node:util")>("node:util");
    const output = logged.mock.calls.map((args) => inspect(args, { depth: 10 })).join("\n");
    expect(output).toContain(expected);
    expect(output).not.toContain("my-private-script");
  });
});

describe("AI streaming lifecycle", () => {
  beforeEach(() => jest.clearAllMocks());
  it("aborts the provider when the HTTP request disconnects", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    jest.mocked(streamText).mockReturnValue({ textStream: (async function* () { await gate; yield "late"; })() } as never);
    const request = new AbortController();
    await AIStreamingService.generateStreamingResponse({ prompt: "test", signal: request.signal, orgId: "org" });
    const options = jest.mocked(streamText).mock.calls[0][0];
    request.abort();
    expect(options.abortSignal?.aborted).toBe(true);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  it("records the known completed-step usage on provider abort", async () => {
    jest.mocked(streamText).mockImplementation((options) => ({
      textStream: (async function* () {
        await options.onAbort?.({ steps: [{ usage: { totalTokens: 7 } }] } as never);
        throw new Error("provider aborted");
      })(),
    }) as never);
    const { stream } = await AIStreamingService.generateStreamingResponse({ prompt: "test", orgId: "org", tier: "plus" });
    await new Response(stream).text();
    expect(aiRateLimiter.checkAndTrackTokens).toHaveBeenCalledWith("org", 7, "plus");
  });
  it("sends a generic error to the client without the provider message", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    jest.mocked(streamText).mockImplementation(() => ({
      textStream: (async function* () { throw new Error("sk-secret upstream 401"); })(),
    }) as never);
    const { stream } = await AIStreamingService.generateStreamingResponse({ prompt: "test", orgId: "org" });
    const text = await new Response(stream).text();
    expect(text).toContain("AI generation failed. Try again.");
    expect(text).not.toContain("sk-secret");
  });
  it("propagates request abort and consumer cancellation to the provider", async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    jest.mocked(streamText).mockReturnValue({ textStream: (async function* () { await gate; yield "late"; })() } as never);
    const request = new AbortController();
    const { stream } = await AIStreamingService.generateStreamingResponse({ prompt: "test", signal: request.signal, orgId: "org" });
    const provider = jest.mocked(streamText).mock.calls[0][0];
    expect(provider.abortSignal?.aborted).toBe(false);
    await stream.cancel();
    expect(provider.abortSignal?.aborted).toBe(true);
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    request.abort();
  });
  it("tracks SDK6 usage after completion without double-counting request limits", async () => {
    const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
    jest.mocked(streamText).mockImplementation((options) => ({
      textStream: (async function* () { yield "generated"; await options.onFinish?.({ totalUsage: usage } as never); })(),
      usage: Promise.resolve(usage),
    }) as never);
    const { stream } = await AIStreamingService.generateStreamingResponse({ prompt: "test", orgId: "org", userId: "user", tier: "plus" });
    const text = await new Response(stream).text();
    expect(text).toContain('"promptTokens":10');
    expect(aiRateLimiter.checkAndTrackTokens).toHaveBeenCalledWith("org", 15, "plus");
    expect(aiRateLimiter.checkRateLimit).not.toHaveBeenCalled();
  });

  describe("onNoContent refund hook", () => {
    const provider = (chunks: Array<string | Error>) => jest.mocked(streamText).mockImplementation(() => ({
      textStream: (async function* () { for (const c of chunks) { if (c instanceof Error) throw c; yield c; } })(),
      usage: Promise.resolve({ inputTokens: 1, outputTokens: 1, totalTokens: 2 }),
    }) as never);
    const run = async (chunks: Array<string | Error>) => {
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      provider(chunks);
      const onNoContent = jest.fn(async () => undefined);
      const { stream } = await AIStreamingService.generateStreamingResponse({ prompt: "t", orgId: "org", onNoContent });
      await new Response(stream).text();
      return onNoContent;
    };
    it("does not refund when content streams", async () => {
      expect(await run(["a", "b", "c"])).not.toHaveBeenCalled();
    });
    it("refunds exactly once for an empty stream", async () => {
      expect(await run(["", ""])).toHaveBeenCalledTimes(1);
    });
    it("refunds exactly once for an error before any content", async () => {
      expect(await run([new Error("boom")])).toHaveBeenCalledTimes(1);
    });
    it("refunds when initialization throws before streaming", async () => {
      jest.spyOn(console, "error").mockImplementation(() => undefined);
      jest.mocked(streamText).mockImplementation(() => { throw new Error("401 unauthorized"); });
      const onNoContent = jest.fn();
      await expect(AIStreamingService.generateStreamingResponse({ prompt: "t", orgId: "org", onNoContent })).rejects.toThrow("AI_AUTH_ERROR");
      expect(onNoContent).toHaveBeenCalledTimes(1);
    });
    it("keeps the charge when the stream fails after content started", async () => {
      expect(await run(["a", new Error("late")])).not.toHaveBeenCalled();
    });
  });
});
