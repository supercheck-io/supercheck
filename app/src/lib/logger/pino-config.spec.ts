/** @jest-environment node */
import { APICallError, JSONParseError, RetryError, TypeValidationError } from "ai";
import pino from "pino";
import { pinoConfig } from "./pino-config";
import { safeErrorFields, scrubSerializedError } from "@/lib/log-safe-error";
import { SreAgentIncompleteResponseError } from "@/sre/lib/agent-runner";

function capturedLogger() {
  const lines: Record<string, unknown>[] = [];
  const stream = { write: (line: string) => void lines.push(JSON.parse(line)) };
  // pinoConfig is silent under NODE_ENV=test; keep every other option.
  const logger = pino({ ...pinoConfig, level: "info" }, stream);
  return { logger, lines };
}

describe("pinoConfig error -> err hook", () => {
  it("moves an Error logged as error to err, keeping other fields", () => {
    const { logger, lines } = capturedLogger();
    const failure = new Error("boom");
    const context = { module: "runs", runId: "r1", error: failure };

    logger.error(context, "run failed");

    expect(context).toEqual({ module: "runs", runId: "r1", error: failure });
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line.msg).toBe("run failed");
    expect(line.module).toBe("runs");
    expect(line.runId).toBe("r1");
    expect(line.error).toBeUndefined();
    expect((line.err as Record<string, unknown>).message).toBe("boom");
    expect(String((line.err as Record<string, unknown>).stack)).toMatch(/\n\s+at /);
  });

  it("leaves an existing err alone", () => {
    const { logger, lines } = capturedLogger();
    const err = new Error("err wins");
    logger.error({ err, error: new Error("ignored") }, "both set");

    expect((lines[0].err as Record<string, unknown>).message).toBe("err wins");
    // The hook did not move the `error` value; the `error` serializer still ran on it.
    expect((lines[0].error as Record<string, unknown>).message).toBe("ignored");
  });

  it("leaves a non-Error error value alone", () => {
    const { logger, lines } = capturedLogger();
    const fields = { message: "nope", name: "Error" };
    logger.error({ error: fields }, "plain object");
    logger.error({ error: "a string" }, "string error");

    expect((lines[0].error as Record<string, unknown>).message).toBe("nope");
    expect(lines[0].err).toBeUndefined();
    expect(lines[1].error).toBe("a string");
    expect(lines[1].err).toBeUndefined();
  });

  it("works through a child logger and keeps interpolation", () => {
    const { logger, lines } = capturedLogger();
    logger.child({ module: "sweep" }).error({ error: new Error("boom") }, "failed %s", "twice");

    expect(lines[0].module).toBe("sweep");
    expect(lines[0].msg).toBe("failed twice");
    expect((lines[0].err as Record<string, unknown>).message).toBe("boom");
  });

  it("leaves an Error passed as the first argument alone", () => {
    const { logger, lines } = capturedLogger();
    const outer = Object.assign(new Error("outer"), { error: new Error("inner") });
    logger.error(outer, "msg");

    expect((lines[0].err as Record<string, unknown>).message).toBe("outer");
  });

  it("does not move error when no message is given", () => {
    const { logger, lines } = capturedLogger();
    logger.error({ error: new Error("raw detail") });

    expect(lines[0].err).toBeUndefined();
    expect(lines[0].msg).toBeUndefined();
  });

  it("still logs a message-only call", () => {
    const { logger, lines } = capturedLogger();
    logger.info("just a message");

    expect(lines[0].msg).toBe("just a message");
  });
});

function drizzleError(token: string) {
  const pg = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
  return Object.assign(new Error(`Failed query: select * from session where token = $1\nparams: ${token}`), {
    query: "select * from session where token = $1",
    params: [token],
    cause: pg,
  });
}

describe("pino error serializers", () => {
  it.each(["err", "error"] as const)("keep a failed query's parameters out of %s", (key) => {
    const out = pinoConfig.serializers[key](drizzleError("tok_live_123")) as Record<string, unknown>;
    expect(JSON.stringify(out)).not.toContain("tok_live_123");
    expect(out.params).toBeUndefined();
    expect(out.query).toBe("select * from session where token = $1");
    expect(String(out.stack)).toMatch(/\n\s+at /);
    // The root cause stays readable.
    expect(String(out.stack)).toContain("caused by: Error: canceling statement due to statement timeout");
  });
});

describe("AI errors", () => {
  it.each(["err", "error"] as const)("keep a partial answer out of the log when logged as %s", (key) => {
    const { logger, lines } = capturedLogger();
    const error = new SreAgentIncompleteResponseError("length", { inputTokens: 1, outputTokens: 2, totalTokens: 3 }, "PARTIAL ANSWER");
    logger.error({ [key]: error }, "SRE agent error");

    expect(error.text).toBe("PARTIAL ANSWER");
    expect(JSON.stringify(lines[0])).not.toContain("PARTIAL ANSWER");
    expect(lines[0].err).toMatchObject({ finishReason: "length", usage: { totalTokens: 3 } });
  });

  const providerError = () =>
    new APICallError({
      message: "bad request",
      url: "https://ai.example.com",
      requestBodyValues: { messages: [{ role: "user", content: "THE PROMPT" }] },
      statusCode: 400,
      responseBody: '{"error":"THE RESPONSE"}',
      data: { error: "THE RESPONSE" },
      isRetryable: true,
    });
  it.each([
    ["the provider's own error", providerError],
    ["a retry error", () => new RetryError({ message: "failed after 3 attempts", reason: "maxRetriesExceeded", errors: [providerError(), providerError()] })],
    ["a plain cause", () => Object.assign(new Error("wrapped"), { cause: { ...providerError() } })],
  ])("keep the prompt and the provider's response out of the log: %s", (_name, make) => {
    const { logger, lines } = capturedLogger();
    logger.warn({ err: make() }, "brief failed");

    const line = JSON.stringify(lines[0]);
    expect(line).not.toContain("THE PROMPT");
    expect(line).not.toContain("THE RESPONSE");
    expect(line).toContain('"statusCode":400');
  });

  // The SDK quotes what it could not read in the message. That text may look like a stack trace.
  const page = "<html>THE RESPONSE\n    at line (page.html:1)\nMORE OF THE RESPONSE</html>";
  const unreadable = () => {
    try {
      return JSON.parse(page);
    } catch (cause) {
      return new JSONParseError({ text: page, cause });
    }
  };
  it.each([
    ["text that is not JSON", unreadable],
    ["JSON of the wrong shape", () => new TypeValidationError({ value: { reply: page }, cause: new Error("expected a string"), context: { field: "choices" } })],
    ["the call that got it", () => new APICallError({ message: "Invalid JSON response", url: "https://ai.example.com", requestBodyValues: {}, statusCode: 200, responseBody: page, cause: unreadable() })],
  ])("keep a response the SDK could not read out of the log: %s", (_name, make) => {
    const { logger, lines } = capturedLogger();
    logger.warn({ err: make(), fields: safeErrorFields(make()) }, "brief failed");

    expect(JSON.stringify(lines[0])).not.toContain("THE RESPONSE");
    expect(lines[0].err).toMatchObject({ message: expect.stringMatching(/(JSON parsing|Type validation) failed.*: \[redacted\]$/) });
  });
});

describe("scrubSerializedError", () => {
  it("passes non-objects through", () => {
    expect(scrubSerializedError(undefined)).toBeUndefined();
    expect(scrubSerializedError("x")).toBe("x");
  });

  it("does not throw on a hostile object", () => {
    const hostile = new Proxy({}, { ownKeys() { throw new Error("nope"); } });
    expect(scrubSerializedError(hostile)).toEqual({ type: "Error", message: "[unprintable]" });
  });
});
