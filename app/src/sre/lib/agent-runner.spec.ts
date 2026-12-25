import type {
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import { APICallError, tool } from "ai";
import { z } from "zod";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";

import { logger } from "@/lib/logger/index";
import { runSreAgent } from "./agent-runner";

jest.mock("@/lib/logger/index", () => ({ logger: { info: jest.fn(), error: jest.fn() } }));
jest.mock("@/lib/sre/sre-daily-token-limit", () => ({
  assertSreDailyTokenLimit: jest.fn(),
  recordSreTokenUsage: jest.fn(),
}));
import { assertSreDailyTokenLimit, recordSreTokenUsage } from "@/lib/sre/sre-daily-token-limit";

const emptyUsage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

describe("runSreAgent", () => {
  it.each(["error", "length", "content-filter", "tool-calls", "other"] as const)("rejects partial text when the provider finishes with %s", async (reason) => {
    const model = new MockLanguageModelV3({
      doStream: async (): Promise<LanguageModelV3StreamResult> => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "partial" },
            {
              type: "text-delta",
              id: "partial",
              delta: "Checking the evidence...",
            },
            { type: "text-end", id: "partial" },
            {
              type: "finish",
              finishReason: { unified: reason, raw: reason },
              usage: emptyUsage,
            },
          ],
        }),
      }),
    });

    await expect(
      runSreAgent({
        model,
        validateConfiguration: false,
        system: "Read-only investigation",
        prompt: "Investigate checkout latency",
      }),
    ).rejects.toThrow("SRE agent did not complete successfully");
  });

  it("runs a bounded AI SDK v6 agent request with step auditing", async () => {
    const stepEvents: unknown[] = [];
    const model = new MockLanguageModelV3({
      provider: "supercheck-test",
      modelId: "sre-agent-runner-test",
      doStream: async (
        _options: LanguageModelV3CallOptions,
      ): Promise<LanguageModelV3StreamResult> => {
        const chunks: LanguageModelV3StreamPart[] = [
          { type: "stream-start", warnings: [] },
          { type: "text-start", id: "text-1" },
          {
            type: "text-delta",
            id: "text-1",
            delta: "Investigate checkout latency with read-only checks.",
          },
          { type: "text-end", id: "text-1" },
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: {
              inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 30, text: 30, reasoning: 0 },
            },
          },
        ];

        return { stream: simulateReadableStream({ chunks }) };
      },
    });

    const result = await runSreAgent({
      model,
      validateConfiguration: false,
      system: "You are read-only.",
      prompt: "Investigate checkout latency",
      budget: { maxSteps: 2, maxOutputTokens: 500, timeoutMs: 10_000 },
      onStepFinish: (event) => {
        stepEvents.push(event);
      },
    });

    expect(result.text).toBe(
      "Investigate checkout latency with read-only checks.",
    );
    expect(result.finishReason).toBe("stop");
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 30, totalTokens: 150 });
    expect(logger.info).toHaveBeenLastCalledWith({
      module: "sre-agent-usage", modelId: expect.any(String), stepIndex: 1,
      elapsedMs: expect.any(Number), inputTokens: 120, outputTokens: 30,
      totalTokens: 150, finishReason: "stop",
    }, "SRE model step usage");
    expect(model.doStreamCalls).toHaveLength(1);
    expect(stepEvents).toHaveLength(1);
  });

  it("sends tools to an OpenAI model as non-strict, so optional arguments stay optional", async () => {
    const original = process.env.AI_PROVIDER;
    process.env.AI_PROVIDER = "openai";
    const model = new MockLanguageModelV3({
      doStream: async (): Promise<LanguageModelV3StreamResult> => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "ok" },
            { type: "text-end", id: "t" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } },
          ] as LanguageModelV3StreamPart[],
        }),
      }),
    });
    try {
      await runSreAgent({
        model,
        validateConfiguration: false,
        system: "s",
        prompt: "p",
        tools: { lookup: tool({ description: "Look up", inputSchema: z.object({ since: z.string().optional() }), execute: async () => ({}) }) },
        budget: { maxSteps: 2, maxOutputTokens: 100, timeoutMs: 10_000 },
      });
    } finally {
      if (original === undefined) delete process.env.AI_PROVIDER;
      else process.env.AI_PROVIDER = original;
    }
    expect(model.doStreamCalls[0]?.tools).toEqual([expect.objectContaining({ name: "lookup", strict: false })]);
  });

  it("with finalStepWithoutTools the last step forbids tools and still answers, counting its usage", async () => {
    const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
    let call = 0;
    const model = new MockLanguageModelV3({
      doStream: async (): Promise<LanguageModelV3StreamResult> => {
        call += 1;
        const chunks: LanguageModelV3StreamPart[] = call === 1
          ? [
              { type: "stream-start", warnings: [] },
              { type: "tool-call", toolCallId: "c1", toolName: "lookup", input: "{}" },
              { type: "finish", finishReason: { unified: "tool-calls", raw: "tool_calls" }, usage },
            ]
          : [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: "Answer from gathered results." },
              { type: "text-end", id: "t" },
              { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
            ];
        return { stream: simulateReadableStream({ chunks }) };
      },
    });
    jest.mocked(recordSreTokenUsage).mockClear();
    const result = await runSreAgent({
      model, validateConfiguration: false, system: "s", prompt: "p", organizationId: "org-a",
      tools: { lookup: tool({ description: "d", inputSchema: z.object({}), execute: async () => "ok" }) },
      budget: { maxSteps: 2, maxOutputTokens: 100, timeoutMs: 10_000 },
      finalStepWithoutTools: true,
      finalStepNotice: "Investigation is partial: answer now.",
    });
    expect(result.stepLimitReached).toBe(true);
    expect(result.text).toBe("Answer from gathered results.");
    expect(model.doStreamCalls[0]!.toolChoice).not.toEqual({ type: "none" });
    expect(model.doStreamCalls[1]!.toolChoice).toEqual({ type: "none" });
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain("Investigation is partial");
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).not.toContain("Investigation is partial");
    expect(recordSreTokenUsage).toHaveBeenCalledTimes(2);
  });

  it("logs a failed model call without the prompt", async () => {
    const printed = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const model = new MockLanguageModelV3({
      doStream: async () => {
        throw new APICallError({ message: "provider said no", url: "https://ai.example.test", requestBodyValues: { prompt: "private evidence" }, statusCode: 500, isRetryable: false });
      },
    });
    await expect(
      runSreAgent({ model, validateConfiguration: false, system: "s", prompt: "private evidence", budget: { maxSteps: 1, maxOutputTokens: 100, timeoutMs: 10_000 } }),
    ).rejects.toThrow();
    expect(printed).not.toHaveBeenCalled();
    printed.mockRestore();
    const [fields] = jest.mocked(logger.error).mock.calls[0]!;
    expect(JSON.stringify(fields)).toContain("provider said no");
    expect(JSON.stringify(fields)).not.toContain("private evidence");
  });

  it("fails closed when the model ends on tool calls without a report", async () => {
    const model = new MockLanguageModelV3({
      provider: "supercheck-test",
      modelId: "sre-agent-empty-report-test",
      doStream: async (): Promise<LanguageModelV3StreamResult> => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage: emptyUsage,
            },
          ],
        }),
      }),
    });

    await expect(
      runSreAgent({
        model,
        validateConfiguration: false,
        system: "You are read-only.",
        prompt: "Investigate checkout latency",
        budget: { maxSteps: 2, maxOutputTokens: 500, timeoutMs: 10_000 },
      }),
    ).rejects.toThrow(
      "SRE agent did not complete successfully (tool-calls)",
    );
  });

  describe("daily token limit", () => {
    const stopModel = () => new MockLanguageModelV3({
      doStream: async (): Promise<LanguageModelV3StreamResult> => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Report" },
            { type: "text-end", id: "t" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    });

    it("checks the limit before the call and counts step usage for the organization", async () => {
      await runSreAgent({ model: stopModel(), validateConfiguration: false, system: "s", prompt: "p", organizationId: "org-a" });
      expect(assertSreDailyTokenLimit).toHaveBeenCalledWith("org-a");
      expect(recordSreTokenUsage).toHaveBeenCalledWith("org-a", expect.objectContaining({ totalTokens: 15 }));
    });

    it("does not call the model when the limit is reached", async () => {
      jest.mocked(assertSreDailyTokenLimit).mockRejectedValueOnce(new Error("limit"));
      const model = stopModel();
      await expect(runSreAgent({ model, validateConfiguration: false, system: "s", prompt: "p", organizationId: "org-a" })).rejects.toThrow("limit");
      expect(model.doStreamCalls).toHaveLength(0);
    });

    it("skips accounting when no organization is given", async () => {
      jest.mocked(recordSreTokenUsage).mockClear();
      await runSreAgent({ model: stopModel(), validateConfiguration: false, system: "s", prompt: "p" });
      expect(recordSreTokenUsage).not.toHaveBeenCalled();
    });
  });
});
