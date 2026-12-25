import {
  K6ErrorClassifier,
  K6FailureCategory,
  K6FixDecisionEngine,
  K6LogParser,
} from "./k6-classifier";

describe("K6ErrorClassifier.classifyError", () => {
  it.each([
    ["SyntaxError: Unexpected token", K6FailureCategory.SCRIPT_ERRORS],
    ["400 Bad Request", K6FailureCategory.HTTP_REQUEST_ISSUES],
    ["threshold failed: http_req_duration", K6FailureCategory.THRESHOLD_FAILURES],
    ["expected 200 but got 404", K6FailureCategory.INCORRECT_ASSERTIONS],
    ["connection refused while dialing", K6FailureCategory.NETWORK_ISSUES],
    ["401 Unauthorized", K6FailureCategory.AUTHENTICATION_FAILURES],
    ["502 Bad Gateway", K6FailureCategory.SERVER_ERRORS],
    ["ERRO response time exceeded 500 ms", K6FailureCategory.THRESHOLD_FAILURES],
    ["429 Too Many Requests", K6FailureCategory.RATE_LIMITING],
    ["host not found", K6FailureCategory.INFRASTRUCTURE_DOWN],
    ["out of memory", K6FailureCategory.RESOURCE_CONSTRAINTS],
  ] as const)("classifies %j as %s", (message, category) => {
    expect(K6ErrorClassifier.classifyError(message).category).toBe(category);
  });

  it("matches keywords case-insensitively", () => {
    expect(K6ErrorClassifier.classifyError("SYNTAXERROR").category).toBe(
      K6FailureCategory.SCRIPT_ERRORS,
    );
  });

  it("returns the unknown category with low confidence for unrecognised text", () => {
    const result = K6ErrorClassifier.classifyError("zzz qqq");
    expect(result.category).toBe(K6FailureCategory.UNKNOWN);
    expect(result.aiFixable).toBe(false);
    expect(result.confidence).toBeLessThanOrEqual(0.5);
  });

  it("marks only script, request, threshold and assertion failures as AI-fixable", () => {
    const fixable = [
      "SyntaxError: x",
      "400 Bad Request",
      "threshold failed",
      "check failed",
    ];
    const manual = [
      "connection refused",
      "401 Unauthorized",
      "500 Internal Server Error",
      "429 Too Many Requests",
      "host not found",
      "out of memory",
    ];
    for (const message of fixable) {
      expect(K6ErrorClassifier.classifyError(message).aiFixable).toBe(true);
    }
    for (const message of manual) {
      expect(K6ErrorClassifier.classifyError(message).aiFixable).toBe(false);
    }
  });
});

describe("K6LogParser.parseConsoleLog", () => {
  it("keeps only error lines and reports 1-based line numbers", () => {
    const log = [
      "starting test",
      "✗ expected 200 but got 404",
      "plain line",
      "SyntaxError: boom",
    ].join("\n");

    const errors = K6LogParser.parseConsoleLog(log);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatchObject({
      message: "✗ expected 200 but got 404",
      location: "line 2",
      classification: { category: K6FailureCategory.INCORRECT_ASSERTIONS },
    });
    expect(errors[1]).toMatchObject({
      message: "SyntaxError: boom",
      location: "line 4",
      classification: { category: K6FailureCategory.SCRIPT_ERRORS },
    });
  });

  it("returns an empty list when the log has no errors", () => {
    expect(K6LogParser.parseConsoleLog("all good\nstill good")).toEqual([]);
  });
});

describe("K6LogParser.parseSummaryJSON", () => {
  it("reports failing thresholds and checks but not passing ones", () => {
    const summary = JSON.stringify({
      metrics: {
        http_req_duration: {
          thresholds: {
            "p(95)<500": { ok: false },
            "p(99)<1000": { ok: true },
          },
        },
        http_req_failed: { thresholds: { "rate<0.01": { ok: false } } },
      },
      root_group: {
        checks: [
          { name: "status is 200", fails: 3 },
          { name: "body present", fails: 0 },
        ],
      },
    });

    const errors = K6LogParser.parseSummaryJSON(summary);
    expect(errors.map((error) => error.message)).toEqual([
      "Threshold failed: http_req_duration - p(95)<500",
      "Threshold failed: http_req_failed - rate<0.01",
      "Check failed: status is 200 (3 failures)",
    ]);
    expect(errors.every((error) => error.classification)).toBe(true);
    expect(errors[0].location).toBe("threshold");
    expect(errors[2].location).toBe("check");
  });

  it("reads the file k6 writes for --summary-export: true is a crossed threshold, checks and groups are listed by name", () => {
    const summary = {
      metrics: {
        http_req_duration: { avg: 700, thresholds: { "p(95)<500": true, "p(99)<1000": false } },
        checks: { passes: 4, fails: 5 },
      },
      root_group: {
        checks: { "status is 200": { name: "status is 200", passes: 1, fails: 3 }, "body present": { name: "body present", passes: 3, fails: 0 } },
        groups: { login: { name: "login", checks: { "has token": { name: "has token", passes: 0, fails: 2 } }, groups: {} } },
      },
    };
    expect(K6LogParser.parseSummaryJSON(JSON.stringify(summary)).map((error) => error.message)).toEqual([
      "Threshold failed: http_req_duration - p(95)<500",
      "Check failed: status is 200 (3 failures)",
      "Check failed: has token (2 failures)",
    ]);
  });

  it("returns an empty list for malformed JSON and logs the parse error", () => {
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(K6LogParser.parseSummaryJSON("{not json")).toEqual([]);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("returns an empty list when there are no failing metrics or checks", () => {
    expect(K6LogParser.parseSummaryJSON("{}")).toEqual([]);
  });
});

describe("k6 text written by a test script", () => {
  const elapsed = (run: () => unknown) => {
    const start = performance.now();
    run();
    return performance.now() - start;
  };

  it("stays fast on one long line", () => {
    expect(elapsed(() => K6LogParser.parseConsoleLog("ERRO " + "undefined ".repeat(50_000)))).toBeLessThan(1_000);
  });

  it("stops at 1,000 errors", () => {
    expect(K6LogParser.parseConsoleLog("failed\n".repeat(5_000))).toHaveLength(1_000);
    const checks = Array.from({ length: 5_000 }, () => ({ name: "c", fails: 1 }));
    expect(K6LogParser.parseSummaryJSON(JSON.stringify({ root_group: { checks } }))).toHaveLength(1_000);
  });

  it.each([
    ["metrics", (text: unknown) => ({ metrics: text })],
    ["thresholds", (text: unknown) => ({ metrics: { a: { thresholds: text } } })],
    ["a nested check name", (_: unknown, nested: unknown) => ({ root_group: { checks: [{ name: nested, fails: 1 }] } })],
    ["a nested check count", (_: unknown, nested: unknown) => ({ root_group: { checks: [{ name: "c", fails: nested }] } })],
  ])("stays fast on a long text as %s", (_name, build) => {
    const text = "a".repeat(3_000_000);
    let nested: unknown = text;
    for (let i = 0; i < 2_000; i++) nested = ["b", nested];
    const summary = JSON.stringify(build(text, nested));
    expect(elapsed(() => K6LogParser.parseSummaryJSON(summary))).toBeLessThan(1_000);
  });

  it("shortens a very long threshold, metric or check name", () => {
    const name = "n".repeat(100_000);
    const summary = { metrics: { [name]: { thresholds: { [name]: { ok: false } } } }, root_group: { checks: [{ name, fails: 2 }] } };
    for (const error of K6LogParser.parseSummaryJSON(JSON.stringify(summary))) {
      expect(error.message.length).toBeLessThan(1_000);
    }
  });
});

describe("K6FixDecisionEngine.shouldAttemptFix", () => {
  const error = (message: string) => ({
    message,
    location: "line 1",
    classification: K6ErrorClassifier.classifyError(message),
  });

  it("does not attempt a fix when there are no errors", () => {
    expect(K6FixDecisionEngine.shouldAttemptFix([])).toEqual({
      shouldAttemptFix: false,
      confidence: 0,
      fixableErrors: 0,
      totalErrors: 0,
      reasons: ["No errors detected"],
    });
  });

  it("does not attempt a fix when every error needs manual investigation", () => {
    const result = K6FixDecisionEngine.shouldAttemptFix([
      error("connection refused"),
      error("401 Unauthorized"),
    ]);
    expect(result.shouldAttemptFix).toBe(false);
    expect(result.fixableErrors).toBe(0);
    expect(result.totalErrors).toBe(2);
    expect(result.reasons).toHaveLength(2);
  });

  it("attempts a fix when all errors are fixable", () => {
    const result = K6FixDecisionEngine.shouldAttemptFix([error("SyntaxError: x")]);
    expect(result).toMatchObject({
      shouldAttemptFix: true,
      fixableErrors: 1,
      totalErrors: 1,
    });
    expect(result.confidence).toBeGreaterThan(0.6);
  });

  it("declines when fixable errors are too small a share of the total", () => {
    const result = K6FixDecisionEngine.shouldAttemptFix([
      error("SyntaxError: x"),
      error("connection refused"),
      error("401 Unauthorized"),
    ]);
    expect(result.shouldAttemptFix).toBe(false);
    expect(result.confidence).toBeLessThanOrEqual(0.6);
    expect(result.fixableErrors).toBe(1);
    expect(result.totalErrors).toBe(3);
  });

  it("attempts a fix when fixable errors dominate", () => {
    const result = K6FixDecisionEngine.shouldAttemptFix([
      error("SyntaxError: x"),
      error("400 Bad Request"),
      error("threshold failed"),
      error("connection refused"),
    ]);
    expect(result.shouldAttemptFix).toBe(true);
    expect(result.fixableErrors).toBe(3);
    expect(result.totalErrors).toBe(4);
  });
});
