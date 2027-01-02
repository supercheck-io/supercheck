import { generateText, streamText } from "ai";

import { checkSreDailyTokenLimit, recordSreTokenUsage } from "@/lib/sre/sre-daily-token-limit";
import { fallbackBrief, generateEvidenceBrief, streamEvidenceBrief } from "./evidence-brief-generator";

jest.mock("@/lib/sre/sre-daily-token-limit", () => ({
  checkSreDailyTokenLimit: jest.fn().mockResolvedValue({ allowed: true, resetTime: 0 }),
  recordSreTokenUsage: jest.fn(),
}));
jest.mock("ai", () => ({ ...jest.requireActual("ai"), generateText: jest.fn(), streamText: jest.fn() }));

describe("generateEvidenceBrief", () => {
  const originalProvider = process.env.AI_PROVIDER;
  const originalOpenAiKey = process.env.OPENAI_API_KEY;

  afterEach(() => {
    if (originalProvider === undefined) {
      delete process.env.AI_PROVIDER;
    } else {
      process.env.AI_PROVIDER = originalProvider;
    }

    if (originalOpenAiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalOpenAiKey;
    }
  });

  it("falls back to a deterministic brief when AI is not configured", async () => {
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "";

    const brief = await generateEvidenceBrief({
      incidentTitle: "checkout-api: Monitor Failure",
      incidentSeverity: "sev2",
      userId: "user_1",
      organizationId: "org_1",
      evidence: [
        {
          id: "evidence_1",
          title: "Monitor result: down at local",
          summary:
            "Monitor check was down; response time unknown; consecutive failures 3.",
          evidenceType: "metric",
          severity: "sev2",
          confidence: "0.85",
          sourceUri: "/monitors/monitor_1?result=result_1",
          rawContentExcerpt: '{"status":"down"}',
          observedAt: new Date("2026-01-01T00:00:00.000Z"),
        },
      ],
    });

    expect(brief.provider).toBe("fallback");
    expect(brief.citedEvidenceIds).toEqual(["evidence_1"]);
    expect(brief.confidenceScore).toBe(0.85);
    expect(brief.summary).toContain("AI brief generation was unavailable");
  });

  it("does not tell an already mapped incident to add service mapping when evidence is absent", async () => {
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "";

    const brief = await generateEvidenceBrief({
      incidentTitle: "checkout-api: controlled acceptance test",
      incidentSeverity: "sev3",
      userId: "user_1",
      organizationId: "org_1",
      evidence: [],
    });

    expect(brief.summary).toContain(
      "Link a relevant monitor, job, run, alert, or integration evidence source.",
    );
    expect(brief.summary).not.toContain("mapped to a service");
  });

  it("serves the deterministic brief without calling the model over the daily limit", async () => {
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-key";
    jest.mocked(checkSreDailyTokenLimit).mockResolvedValueOnce({ allowed: false, resetTime: Date.now() + 1000 });

    const brief = await generateEvidenceBrief({
      incidentTitle: "Checkout", incidentSeverity: "sev2", userId: "u", organizationId: "org-a",
      evidence: [{ id: "e1", sourceType: "native", title: "t", summary: "s", evidenceType: "metric", severity: null, confidence: "0.8", sourceUri: null, rawContentExcerpt: null, observedAt: new Date() }] as never,
    });

    expect(brief.provider).toBe("fallback");
    expect(checkSreDailyTokenLimit).toHaveBeenCalledWith("org-a");
    expect(generateText).not.toHaveBeenCalled();
  });

  it.each([["length", "fallback"], ["content-filter", "fallback"], ["stop", "ai"]])("uses the AI answer only when it is complete (%s)", async (finishReason, provider) => {
    process.env.AI_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-key";
    const usage = { totalTokens: 1600 };
    jest.mocked(recordSreTokenUsage).mockClear();
    jest.mocked(generateText).mockResolvedValueOnce({
      finishReason, usage, text: JSON.stringify({ suspectedFailureDomain: "db", summary: "AI text", confidenceScore: 0.9, citedEvidenceIds: [] }),
    } as never);

    const brief = await generateEvidenceBrief({
      incidentTitle: "Checkout", incidentSeverity: "sev2", userId: "u", organizationId: "org-a",
      evidence: [{ id: "e1", title: "t", summary: "s", evidenceType: "metric", severity: null, confidence: "0.8", sourceUri: "x", rawContentExcerpt: null, observedAt: new Date() }],
    });

    expect(brief.provider).toBe(provider);
    expect(brief.summary === "AI text" && brief.confidenceScore === 0.9).toBe(provider === "ai");
    expect(recordSreTokenUsage).toHaveBeenCalledWith("org-a", usage);
  });
});

describe("streamEvidenceBrief", () => {
  const input = {
    incidentTitle: "Checkout", incidentSeverity: "sev2", userId: "u", organizationId: "org-a",
    evidence: [{ id: "e1", title: "t", summary: "s", evidenceType: "metric", severity: null, confidence: "0.8", sourceUri: "x", rawContentExcerpt: null, observedAt: new Date() }],
  };
  beforeEach(() => { process.env.AI_PROVIDER = "openai"; process.env.OPENAI_API_KEY = "test-key"; jest.mocked(recordSreTokenUsage).mockClear(); });

  const mockStream = (opts: { chunks: string[]; error?: unknown; finishReason?: string; after?: () => void }) =>
    jest.mocked(streamText).mockImplementation(((args: { onError: (e: { error: unknown }) => void; onFinish: (e: unknown) => void }) => ({
      textStream: (async function* () {
        yield* opts.chunks;
        opts.after?.();
        if (opts.error) args.onError({ error: opts.error });
      })(),
      finishReason: Promise.resolve(opts.finishReason ?? "stop"),
    })) as never);

  it("fails instead of appending the fallback when the stream errors after output started", async () => {
    mockStream({ chunks: ["partial"], error: new Error("boom") });
    const sent: string[] = [];
    await expect(streamEvidenceBrief(input as never, (c) => { sent.push(c); })).rejects.toThrow("boom");
    expect(sent).toEqual(["partial"]);
  });

  // The SDK ends textStream normally in all of these, with no error.
  // "other" and "unknown" are what the providers report for a stream that ended with no finish reason.
  it.each(["length", "content-filter", "error", "tool-calls", "other", "unknown"])("fails a brief the model cut off (%s) instead of saving it as finished", async (finishReason) => {
    mockStream({ chunks: ["## Summary\nThe checkout API"], finishReason });
    await expect(streamEvidenceBrief(input as never, () => undefined)).rejects.toThrow(finishReason);
  });

  it("fails a brief the client disconnected from after some text", async () => {
    const client = new AbortController();
    mockStream({ chunks: ["## Summary\nThe checkout API"], after: () => client.abort() });
    await expect(streamEvidenceBrief(input as never, () => undefined, client.signal)).rejects.toThrow();
  });

  it("fails a brief that timed out after some text, and falls back when it timed out before any", async () => {
    const timeout = new AbortController();
    const spy = jest.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    try {
      mockStream({ chunks: [], after: () => timeout.abort(new DOMException("timed out", "TimeoutError")) });
      expect((await streamEvidenceBrief(input as never, () => undefined)).provider).toBe("fallback");
      mockStream({ chunks: ["## Summary\nThe checkout API"] });
      await expect(streamEvidenceBrief(input as never, () => undefined)).rejects.toThrow("timed out");
    } finally {
      spy.mockRestore();
    }
  });

  it("falls back when the stream errors before any output", async () => {
    mockStream({ chunks: [], error: new Error("boom") });
    const brief = await streamEvidenceBrief(input as never, () => undefined);
    expect(brief.provider).toBe("fallback");
  });

  it("records usage from the SDK finish and abort callbacks", async () => {
    mockStream({ chunks: ["ok"] });
    await streamEvidenceBrief(input as never, () => undefined);
    const args = jest.mocked(streamText).mock.calls[0][0] as unknown as { onFinish: (e: unknown) => void; onAbort: (e: unknown) => void };
    args.onFinish({ totalUsage: { totalTokens: 10 } });
    args.onAbort({ steps: [{ usage: { totalTokens: 4 } }, { usage: { totalTokens: 3 } }] });
    expect(recordSreTokenUsage).toHaveBeenCalledWith("org-a", { totalTokens: 10 });
    expect(recordSreTokenUsage).toHaveBeenCalledWith("org-a", { totalTokens: 7 });
  });

  it("cites only evidence ids the streamed text names and invents no confidence", async () => {
    const evidence = [
      { ...input.evidence[0], id: "018f0000-0000-7000-8000-0000000000e1", confidence: "0.9" },
      { ...input.evidence[0], id: "018f0000-0000-7000-8000-0000000000e2", confidence: "0.3" },
      { ...input.evidence[0], id: "018f0000-0000-7000-8000-0000000000e3", confidence: null },
    ];
    mockStream({ chunks: ["## Summary\nLatency rose."] });
    const uncited = await streamEvidenceBrief({ ...input, evidence } as never, () => undefined);
    expect(uncited).toMatchObject({ provider: "ai", citedEvidenceIds: [], confidenceScore: null });

    mockStream({ chunks: ["Pool exhausted (evidence 018f0000-0000-7000-8000-0000000000e1", ", 018f0000-0000-7000-8000-0000000000e3)."] });
    const cited = await streamEvidenceBrief({ ...input, evidence } as never, () => undefined);
    expect(cited.citedEvidenceIds).toEqual(["018f0000-0000-7000-8000-0000000000e1", "018f0000-0000-7000-8000-0000000000e3"]);
    expect(cited.confidenceScore).toBe(0.9);
  });
});

describe("fallbackBrief", () => {
  it("states no confidence when there is no evidence to assess", () => {
    expect(fallbackBrief([])).toMatchObject({ confidenceScore: null, citedEvidenceIds: [] });
  });

  it("escapes Markdown from evidence titles, including the summary line", () => {
    const brief = fallbackBrief([{ id: "e1", title: "Deploy of api: [Build passed](https://evil.example)", summary: "x", evidenceType: "deployment", severity: null } as never]);
    expect(brief.summary).not.toContain("[Build passed](https://evil.example)");
    expect(brief.summary).toContain("\\[Build passed\\]\\(https://evil.example\\)");
    expect(brief.suspectedFailureDomain).toBe("Recent change");
  });

  it("cites the severe item its headline names even after five deploys", () => {
    const deploys = Array.from({ length: 5 }, (_, i) => ({ id: `d${i}`, title: `Deploy ${i}`, summary: null, evidenceType: "deployment", severity: null }));
    const brief = fallbackBrief([...deploys, { id: "m1", title: "Checkout down", summary: null, evidenceType: "metric", severity: "sev2" }] as never);
    expect(brief.citedEvidenceIds).toEqual(["d0", "d1", "d2", "d3", "m1"]);
    expect(brief.summary).toContain("**Checkout down**");
  });
});
