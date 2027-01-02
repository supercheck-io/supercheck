import { validateMonitorConfiguration } from "./monitor-validation";

describe("validateMonitorConfiguration", () => {
  it.each(["2001:4860:4860::8888", "2606:4700:4700::1111"])("accepts IPv6 target %s while worker SSRF remains authoritative", (target) => {
    expect(validateMonitorConfiguration({ type: "port_check", target, config: { port: 443, protocol: "tcp" } })).toEqual({ success: true });
  });
  it.each([1, 443, 65535])("accepts valid port %i", (port) => {
    expect(
      validateMonitorConfiguration({
        type: "port_check",
        target: "example.com",
        config: { port, protocol: "tcp", timeoutSeconds: 10 },
      }),
    ).toEqual({ success: true });
  });

  it.each([0, 65536, 1.5, "443", null])("rejects invalid port %p", (port) => {
    expect(
      validateMonitorConfiguration({
        type: "port_check",
        target: "example.com",
        config: { port, protocol: "tcp" },
      }),
    ).toMatchObject({ success: false, error: "Invalid monitor configuration" });
  });

  it.each(["TCP", "http", "", undefined])("rejects protocol %p", (protocol) => {
    expect(
      validateMonitorConfiguration({
        type: "port_check",
        target: "example.com",
        config: { port: 443, protocol },
      }),
    ).toMatchObject({ success: false });
  });

  it("rejects invalid type, target, timeout, SSL warning days, and synthetic ID", () => {
    const cases = [
      { type: "unknown", target: "example.com", config: {} },
      { type: "website", target: "javascript:alert(1)", config: {} },
      { type: "ping_host", target: "bad host", config: {} },
      {
        type: "ping_host",
        target: "example.com",
        config: { timeoutSeconds: 0 },
      },
      {
        type: "website",
        target: "https://example.com",
        config: { sslDaysUntilExpirationWarning: 366 },
      },
      { type: "synthetic_test", target: "", config: { testId: "not-a-uuid" } },
    ];

    for (const input of cases) {
      expect(validateMonitorConfiguration(input)).toMatchObject({
        success: false,
      });
    }
  });
});

describe("stored legacy locations", () => {
  const legacy = { locationConfig: { enabled: true, locations: "eu-central" } };
  const run = (incoming: object) =>
    validateMonitorConfiguration({ type: "website", target: "https://example.com", config: { ...legacy, ...incoming }, incomingConfig: incoming });
  it("does not block a write that leaves locations alone", () => {
    expect(run({ timeoutSeconds: 30 })).toEqual({ success: true });
  });
  it("does not block a write that sends no config at all (a rename or pause)", () => {
    expect(validateMonitorConfiguration({ type: "website", target: "https://example.com", config: legacy })).toEqual({ success: true });
  });
  it("does not block an edit form that sends the stored list back unchanged", () => {
    const incoming = { ...legacy, timeoutSeconds: 30 };
    expect(validateMonitorConfiguration({ type: "website", target: "https://example.com", config: incoming, incomingConfig: incoming, storedConfig: legacy })).toEqual({ success: true });
  });
  it("still rejects a bad list the client sends", () => {
    expect(run({ locationConfig: { locations: "eu-central" } })).toMatchObject({ success: false });
  });
});

describe("location policy and unsupported assertions", () => {
  const site = (config: object) => validateMonitorConfiguration({ type: "website", target: "https://example.com", config, incomingConfig: config });
  const locations = (extra: object) => ({ locationConfig: { enabled: true, locations: ["eu-central"], threshold: 50, strategy: "majority", ...extra } });

  it.each([0, -1, 101, 50.5, "50"])("rejects locationConfig.threshold %p (c17)", (threshold) => {
    expect(site(locations({ threshold })).success).toBe(false);
  });
  it.each([
    ["a string", "eu-central"],
    ["an object", { a: 1 }],
    ["non-string entries", ["eu-central", 5]],
    ["an empty code", [""]],
    ["a code over 64 characters", ["x".repeat(65)]],
    ["more than 50 entries", Array.from({ length: 51 }, (_, i) => `r${i}`)],
  ])("rejects locationConfig.locations that is %s", (_label, value) => {
    expect(site(locations({ locations: value }))).toMatchObject({ success: false, error: "Invalid monitor configuration" });
  });
  it("accepts a list of 50 codes and an omitted list", () => {
    expect(site(locations({ locations: Array.from({ length: 50 }, (_, i) => `r${i}`) }))).toEqual({ success: true });
    expect(site({ locationConfig: { enabled: true } })).toEqual({ success: true });
  });
  it("rejects an unknown strategy (c17)", () => {
    expect(site(locations({ strategy: "most" })).success).toBe(false);
  });
  it.each([1, 50, 100])("accepts threshold %p", (threshold) => {
    expect(site(locations({ threshold }))).toEqual({ success: true });
  });
  it.each(["responseBodyJsonPath", "checkExpiration", "daysUntilExpirationWarning", "checkRevocation", "sslCheckOnStatusChange"])(
    "rejects %s, which no probe evaluates (c15)",
    (key) => {
      expect(site({ [key]: { path: "$.a", expectedValue: 1 } }).success).toBe(false);
    },
  );
  it("does not reject a stored legacy key when the client sent no config", () => {
    expect(
      validateMonitorConfiguration({ type: "website", target: "https://example.com", config: { checkExpiration: true }, incomingConfig: undefined }),
    ).toEqual({ success: true });
  });
  it.each(["FOO", 5, ["GET"], { a: 1 }])("rejects http method %p", (method) => {
    expect(site({ method }).success).toBe(false);
  });
  it.each(["get", "", "PATCH"])("accepts http method %p (the worker upper-cases, blank is GET)", (method) => {
    expect(site({ method }).success).toBe(true);
  });
  it("accepts a spaced range the worker evaluates", () => {
    expect(site({ expectedStatusCodes: "200 - 299" }).success).toBe(true);
  });
  it.each(["abc", "99", "600", "299-200", "2xx,abc", "20x"])("rejects expectedStatusCodes %p", (expectedStatusCodes) => {
    expect(site({ expectedStatusCodes }).success).toBe(false);
  });
  it.each(["200", "200-299", "2xx", "200-299, 301,4xx", "", "2XX", "4Xx"])("accepts expectedStatusCodes %p", (expectedStatusCodes) => {
    expect(site({ method: "POST", expectedStatusCodes }).success).toBe(true);
  });
  it("does not reject a stored legacy method when the client sent no config", () => {
    expect(
      validateMonitorConfiguration({ type: "website", target: "https://example.com", config: { method: "FOO" }, incomingConfig: undefined }),
    ).toEqual({ success: true });
  });
  it("says http(s) for an ftp:// website target", () => {
    expect(validateMonitorConfiguration({ type: "website", target: "ftp://example.com", config: {} })).toMatchObject({
      success: false,
      details: "target must be a valid HTTP or HTTPS URL",
    });
  });
  it("lets a client clear an unsupported key with null", () => {
    expect(site({ responseBodyJsonPath: null })).toEqual({ success: true });
  });
});

describe("target length and control characters", () => {
  const check = (target: string) => validateMonitorConfiguration({ type: "http_request", target, config: {} });
  it("rejects a target over 2048 characters and one with control characters", () => {
    expect(check(`https://example.com/${"a".repeat(2048)}`)).toMatchObject({ success: false });
    expect(check("https://example.com/a\u0000b")).toMatchObject({ success: false });
    expect(check("https://example.com/a\nb")).toMatchObject({ success: false });
  });
  it("accepts a target at the limit", () => {
    expect(check(`https://example.com/${"a".repeat(2048 - 20)}`)).toEqual({ success: true });
  });
});

describe("AI endpoint preset validation", () => {
  const ok = { model: "gpt-4o-mini" };
  const run = (config: Record<string, unknown>, type = "http_request") =>
    validateMonitorConfiguration({ type, target: "https://api.openai.com/v1/chat/completions", config, incomingConfig: config });

  it("names a missing preset field", () => {
    expect(run({ aiEndpoint: {} })).toMatchObject({ success: false, details: "config.aiEndpoint.model is required" });
  });

  it("requires https when a project secret is sent, unless internal targets are allowed", () => {
    const http = (config: Record<string, unknown>) =>
      validateMonitorConfiguration({ type: "http_request", target: "http://api.example.com/v1/chat/completions", config, incomingConfig: config });
    expect(http({ aiEndpoint: { ...ok, secretKey: "KEY" } })).toMatchObject({ success: false, details: expect.stringContaining("https") });
    expect(http({ auth: { type: "bearer", secretKey: "KEY" } })).toMatchObject({ success: false });
    for (const target of ["http:api.example.com/v1/chat/completions", "http:/api.example.com/v1", "HTTP://api.example.com/v1"]) {
      expect(
        validateMonitorConfiguration({ type: "http_request", target, config: { aiEndpoint: { ...ok, secretKey: "KEY" } }, incomingConfig: {} }),
      ).toMatchObject({ success: false });
    }
    expect(http({ aiEndpoint: ok })).toEqual({ success: true });
    process.env.ALLOW_INTERNAL_TARGETS = "true";
    try {
      expect(http({ aiEndpoint: { ...ok, secretKey: "KEY" } })).toEqual({ success: true });
    } finally {
      delete process.env.ALLOW_INTERNAL_TARGETS;
    }
  });

  it("accepts a minimal and a full preset", () => {
    expect(run({ aiEndpoint: ok })).toEqual({ success: true });
    expect(
      run({
        timeoutSeconds: 60,
        aiEndpoint: { ...ok, secretKey: "OPENAI_KEY", keyHeader: "x-api-key", prompt: "hi", maxTokens: 512, expectText: "ok", firstTokenTimeoutMs: 500 },
      }),
    ).toEqual({ success: true });
  });

  it("rejects the preset on website monitors", () => {
    expect(run({ aiEndpoint: ok }, "website")).toMatchObject({ success: false, details: expect.stringContaining("http_request") });
  });

  it.each([
    [{}],
    [{ model: "" }],
    [{ model: "x".repeat(201) }],
    [{ ...ok, prompt: "" }],
    [{ ...ok, prompt: "x".repeat(2001) }],
    [{ ...ok, maxTokens: 0 }],
    [{ ...ok, maxTokens: 513 }],
    [{ ...ok, firstTokenTimeoutMs: 499 }],
    [{ ...ok, firstTokenTimeoutMs: 60001 }],
    [{ ...ok, keyHeader: "bad header" }],
    [{ ...ok, keyHeader: "Cookie" }],
    [{ ...ok, secretKey: "" }],
    [{ ...ok, extra: 1 }],
  ])("rejects invalid aiEndpoint %j", (aiEndpoint) => {
    expect(run({ aiEndpoint })).toMatchObject({ success: false, error: "Invalid monitor configuration" });
  });

  it.each([
    [{ method: "POST" }],
    [{ headers: { a: "b" } }],
    [{ body: "x" }],
    [{ keywordInBody: "x" }],
    [{ expectedStatusCodes: "200" }],
    [{ auth: { type: "bearer", token: "t" } }],
  ])("rejects request field %j beside the preset", (extra) => {
    expect(run({ aiEndpoint: ok, ...extra })).toMatchObject({ success: false, details: expect.stringContaining("cannot be set together") });
  });

  it("allows auth type none and rejects a total time limit outside 5-120", () => {
    expect(run({ aiEndpoint: ok, auth: { type: "none" } })).toEqual({ success: true });
    expect(run({ aiEndpoint: ok, timeoutSeconds: 4 })).toMatchObject({ success: false });
    expect(run({ aiEndpoint: ok, timeoutSeconds: 121 })).toMatchObject({ success: false });
  });

  it("validates auth.secretKey shape and exclusivity", () => {
    expect(run({ auth: { type: "bearer", secretKey: "API_TOKEN" } })).toEqual({ success: true });
    expect(run({ auth: { type: "basic", username: "u", secretKey: "PW" } })).toEqual({ success: true });
    expect(run({ auth: { type: "bearer", secretKey: "API_TOKEN", token: "inline" } })).toMatchObject({ success: false });
    expect(run({ auth: { type: "basic", secretKey: "PW", password: "inline" } })).toMatchObject({ success: false });
    expect(run({ auth: { type: "none", secretKey: "PW" } })).toMatchObject({ success: false });
    expect(run({ auth: { type: "bearer", secretKey: "" } })).toMatchObject({ success: false });
  });

  it("needs an explicit bearer or basic type, and a username for basic, with auth.secretKey", () => {
    expect(run({ auth: { secretKey: "API_TOKEN" } })).toMatchObject({ success: false, details: expect.stringContaining("bearer or basic") });
    expect(run({ auth: { type: "digest", secretKey: "API_TOKEN" } })).toMatchObject({ success: false });
    expect(run({ auth: { type: "basic", secretKey: "PW" } })).toMatchObject({ success: false, details: expect.stringContaining("username") });
    expect(run({ auth: { type: "basic", username: "  ", secretKey: "PW" } })).toMatchObject({ success: false });
  });

  it("keeps the first token limit within the total timeout (default 60 s)", () => {
    expect(run({ aiEndpoint: { ...ok, firstTokenTimeoutMs: 60000 } })).toEqual({ success: true });
    expect(run({ aiEndpoint: { ...ok, firstTokenTimeoutMs: 10001 }, timeoutSeconds: 10 })).toMatchObject({ success: false, details: expect.stringContaining("firstTokenTimeoutMs") });
    expect(run({ aiEndpoint: { ...ok, firstTokenTimeoutMs: 10000 }, timeoutSeconds: 10 })).toEqual({ success: true });
  });
});

describe("MCP monitor validation (B12)", () => {
  const url = "https://mcp.example.com/mcp";
  const base = { auth: { type: "none" as const } };
  const mcp = (config: Record<string, unknown>, target: string = url) =>
    validateMonitorConfiguration({ type: "mcp_server", target, config, incomingConfig: config });
  const restore = process.env.ALLOW_INTERNAL_TARGETS;
  afterEach(() => {
    if (restore === undefined) delete process.env.ALLOW_INTERNAL_TARGETS;
    else process.env.ALLOW_INTERNAL_TARGETS = restore;
  });

  it("accepts a minimal and a full config", () => {
    expect(mcp({ mcp: base })).toEqual({ success: true });
    expect(
      mcp({
        mcp: {
          auth: { type: "header", secretKey: "TOKEN", headerName: "X-Api-Key" },
          protocol: "2026",
          requiredTools: ["search_docs", "ns.tool:v1"],
          toolCall: { name: "search_docs", arguments: { q: "x" }, expectText: "ok" },
          slowMs: 2000,
        },
        timeoutSeconds: 45,
      }),
    ).toEqual({ success: true });
    expect(mcp({ mcp: { auth: { type: "bearer", secretKey: "TOKEN" } } })).toEqual({ success: true });
  });

  it.each([
    ["http scheme", "http://mcp.example.com/mcp"],
    ["ftp scheme", "ftp://mcp.example.com/mcp"],
    ["credentials", "https://user:pw@mcp.example.com/mcp"],
    ["username only", "https://user@mcp.example.com/mcp"],
    ["fragment", "https://mcp.example.com/mcp#access_token=x"],
    ["not a URL", "mcp.example.com"],
  ])("rejects a target with %s", (_name, target) => {
    expect(mcp({ mcp: base }, target)).toMatchObject({ success: false, error: "Invalid monitor target" });
  });

  it("allows http only with ALLOW_INTERNAL_TARGETS=true", () => {
    process.env.ALLOW_INTERNAL_TARGETS = "true";
    expect(mcp({ mcp: base }, "http://mcp.internal/mcp")).toEqual({ success: true });
    expect(mcp({ mcp: base }, "https://user:pw@mcp.internal/mcp")).toMatchObject({ success: false });
  });

  it.each([
    ["missing mcp", {}],
    ["unknown key", { mcp: { ...base, extra: 1 } }],
    ["bad login type", { mcp: { auth: { type: "basic" } } }],
    ["bearer without secret", { mcp: { auth: { type: "bearer" } } }],
    ["header without secret", { mcp: { auth: { type: "header", headerName: "X-Key" } } }],
    ["header without name", { mcp: { auth: { type: "header", secretKey: "T" } } }],
    ["bearer with header name", { mcp: { auth: { type: "bearer", secretKey: "T", headerName: "X-Key" } } }],
    ["none with secret", { mcp: { auth: { type: "none", secretKey: "T" } } }],
    ["forbidden header", { mcp: { auth: { type: "header", secretKey: "T", headerName: "Host" } } }],
    ["MCP protocol header", { mcp: { auth: { type: "header", secretKey: "T", headerName: "Mcp-Method" } } }],
    ["bad header name", { mcp: { auth: { type: "header", secretKey: "T", headerName: "X Key" } } }],
    ["empty secret name", { mcp: { auth: { type: "bearer", secretKey: " " } } }],
    ["unknown protocol", { mcp: { ...base, protocol: "2024" } }],
    ["51 required tools", { mcp: { ...base, requiredTools: Array.from({ length: 51 }, (_, i) => `t${i}`) } }],
    ["tool name with space", { mcp: { ...base, requiredTools: ["bad name"] } }],
    ["tool name over 128 chars", { mcp: { ...base, requiredTools: ["a".repeat(129)] } }],
    ["tool call without name", { mcp: { ...base, toolCall: {} } }],
    ["arguments array", { mcp: { ...base, toolCall: { name: "t", arguments: [1] } } }],
    ["arguments over 8 KiB", { mcp: { ...base, toolCall: { name: "t", arguments: { big: "x".repeat(8200) } } } }],
    ["expectText over 500", { mcp: { ...base, toolCall: { name: "t", expectText: "x".repeat(501) } } }],
    ["slowMs under 100", { mcp: { ...base, slowMs: 99 } }],
    ["slowMs over 60000", { mcp: { ...base, slowMs: 60001 } }],
    ["timeout under 5", { mcp: base, timeoutSeconds: 4 }],
    ["timeout over 60", { mcp: base, timeoutSeconds: 61 }],
  ])("rejects %s", (_name, config) => {
    expect(mcp(config)).toMatchObject({ success: false, error: "Invalid monitor configuration" });
  });

  it.each([
    ["no config.mcp", {}, "config.mcp is required for mcp_server monitors"],
    ["no auth", { mcp: {} }, "config.mcp.auth is required"],
    ["no tool name", { mcp: { ...base, toolCall: {} } }, "config.mcp.toolCall.name is required"],
    ["bad protocol", { mcp: { ...base, protocol: "2024" } }, "config.mcp.protocol: "],
    ["non-string tool name", { mcp: { ...base, requiredTools: [42] } }, "config.mcp.requiredTools.0: "],
    ["no auth type", { mcp: { auth: {} } }, "config.mcp.auth.type is required"],
    ["bearer without secret", { mcp: { auth: { type: "bearer" } } }, "config.mcp.auth.secretKey is required"],
  ])("names the field when it rejects %s", (_name, config, details) => {
    expect(mcp(config)).toMatchObject({ success: false, details: expect.stringContaining(details) });
  });

  it("accepts the boundaries", () => {
    expect(mcp({ mcp: { ...base, slowMs: 100, requiredTools: Array.from({ length: 50 }, (_, i) => `t${i}`), toolCall: { name: "a".repeat(128), expectText: "x".repeat(500) } }, timeoutSeconds: 5 })).toEqual({ success: true });
    expect(mcp({ mcp: { ...base, slowMs: 60000 }, timeoutSeconds: 60 })).toEqual({ success: true });
  });

  it("allows config.mcp only on mcp_server monitors", () => {
    expect(validateMonitorConfiguration({ type: "http_request", target: "https://example.com", config: { mcp: base } })).toMatchObject({
      success: false,
      details: "config.mcp is only supported on mcp_server monitors",
    });
    expect(validateMonitorConfiguration({ type: "http_request", target: "https://example.com", config: {} })).toEqual({ success: true });
  });

  it("limits the AI endpoint warning fields", () => {
    const http = (aiEndpoint: Record<string, unknown>) =>
      validateMonitorConfiguration({ type: "http_request", target: "https://api.example.com/v1", config: { aiEndpoint: { model: "m", ...aiEndpoint } } });
    expect(http({ warnFirstTokenMs: 100, warnTotalTokens: 1_000_000 })).toEqual({ success: true });
    expect(http({ warnFirstTokenMs: 99 })).toMatchObject({ success: false });
    expect(http({ warnFirstTokenMs: 60001 })).toMatchObject({ success: false });
    expect(http({ warnTotalTokens: 0 })).toMatchObject({ success: false });
    expect(http({ warnTotalTokens: 1_000_001 })).toMatchObject({ success: false });
  });
});

describe("validateMonitorConfiguration heartbeat (B6)", () => {
  it("accepts an empty target and an optional grace of 1-1440 minutes", () => {
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: {} })).toEqual({ success: true });
    expect(validateMonitorConfiguration({ type: "heartbeat", target: undefined, config: null })).toEqual({ success: true });
    for (const graceMinutes of [1, 30, 1440]) {
      expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: { heartbeat: { graceMinutes } } })).toEqual({ success: true });
    }
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: { heartbeat: {} } })).toEqual({ success: true });
  });

  it("rejects a non-empty target", () => {
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "https://example.com", config: {} })).toMatchObject({
      success: false,
      details: "target must be empty for heartbeat monitors",
    });
  });

  it.each([0, 1441, 1.5, "10", null])("rejects grace %p", (graceMinutes) => {
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: { heartbeat: { graceMinutes } } })).toMatchObject({
      success: false,
      details: expect.stringContaining("config.heartbeat.graceMinutes"),
    });
  });

  it("accepts a cron schedule with an IANA time zone", () => {
    const heartbeat = { cron: "0 2 * * *", timezone: "Europe/Berlin", graceMinutes: 10 };
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: { heartbeat } })).toEqual({ success: true });
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: { heartbeat: { cron: "*/5 * * * *" } } })).toEqual({ success: true });
  });

  it.each([
    [{ cron: "nope" }, "config.heartbeat.cron"],
    [{ cron: "0 0 2 * * *" }, "config.heartbeat.cron"],
    [{ cron: 5 }, "config.heartbeat.cron"],
    [{ cron: "0 0 1 1 *" }, "31 days"],
    [{ cron: "0 2 * * *", timezone: "Mars/Olympus" }, "config.heartbeat.timezone"],
    [{ cron: "0 2 * * *", timezone: 3 }, "config.heartbeat.timezone"],
    [{ timezone: "Europe/Berlin" }, "needs config.heartbeat.cron"],
  ])("rejects heartbeat schedule %j", (heartbeat, text) => {
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: { heartbeat } })).toMatchObject({
      success: false,
      details: expect.stringContaining(text),
    });
  });

  it("rejects a heartbeat setting that is not an object", () => {
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config: { heartbeat: 5 } })).toMatchObject({ success: false });
  });

  it("rejects config.heartbeat sent for another monitor type", () => {
    expect(validateMonitorConfiguration({
      type: "http_request", target: "https://example.com", config: { heartbeat: { graceMinutes: 5 } }, incomingConfig: { heartbeat: { graceMinutes: 5 } },
    })).toMatchObject({ success: false, details: "config.heartbeat is only supported on heartbeat monitors" });
  });
});

describe("headers and URL credentials", () => {
  const http = (target: string, config: Record<string, unknown> = {}) =>
    validateMonitorConfiguration({ type: "http_request", target, config, incomingConfig: config, incomingTarget: target });

  it("accepts ordinary headers, including numbers", () => {
    expect(http("https://example.com", { headers: { "X-Api-Version": "2", "X-Count": 5, Accept: "a, b" } })).toEqual({ success: true });
  });
  it("rejects a tab in a header value, which the worker refuses on every check", () => {
    expect(http("https://example.com", { headers: { Accept: "a,\tb" } })).toMatchObject({ success: false });
  });
  it.each([
    [{ "X-Qa": "a\r\nX-Injected: 1" }],
    [{ "X-Qa": "a\nb" }],
    [{ "Bad Name": "x" }],
    [{ "X-Qa": { nested: true } }],
    [{ "X-Qa": "✓" }],
  ])("rejects headers %p", (headers) => {
    expect(http("https://example.com", { headers })).toMatchObject({ success: false, error: "Invalid monitor configuration" });
  });
  it("rejects a headers array", () => {
    expect(http("https://example.com", { headers: ["X-Qa: 1"] })).toMatchObject({ success: false });
  });
  it("rejects an oversized header value, name or total, with the field named", () => {
    expect(http("https://example.com", { headers: { "X-Big": "a".repeat(8193) } })).toMatchObject({
      success: false,
      details: expect.stringContaining("config.headers.X-Big"),
    });
    expect(http("https://example.com", { headers: { ["X".repeat(257)]: "1" } })).toMatchObject({ success: false });
    const many = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`X-H${i}`, "a".repeat(5000)]));
    expect(http("https://example.com", { headers: many })).toMatchObject({ success: false, details: expect.stringContaining("in total") });
    expect(http("https://example.com", { headers: { "X-Ok": "a".repeat(8192) } })).toEqual({ success: true });
  });
  it("counts numeric header values toward the total size", () => {
    const numeric = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`X-${String(i).padStart(3, "0")}${"a".repeat(200)}`, 1]));
    expect(http("https://example.com", { headers: numeric })).toMatchObject({ success: false, details: expect.stringContaining("in total") });
  });
  it("rejects a headers value that is not an object", () => {
    expect(http("https://example.com", { headers: "X-Qa: 1" })).toMatchObject({ success: false });
  });
  it.each(["https://user:pass@example.com/", "http://user@example.com", "HTTP://u:@example.com", "https:user:pass@example.com", "https:/user@example.com", "https:\\\\user@example.com"])("rejects credentials in target %s", (target) => {
    expect(http(target)).toMatchObject({ success: false, error: "Invalid monitor target" });
  });
});

describe("stored legacy values do not block unrelated edits", () => {
  it("accepts a pause of a monitor whose stored target has credentials and headers have legacy shapes", () => {
    expect(validateMonitorConfiguration({
      type: "http_request",
      target: "https://user:pass@example.com/",
      config: { headers: { X: null, "Bad Name": true } },
      incomingConfig: undefined,
      incomingTarget: undefined,
    })).toEqual({ success: true });
  });
});

describe("stored legacy location policy", () => {
  const legacy = { locationConfig: { enabled: true, locations: ["eu-central"], threshold: 0, strategy: "quorum" } };
  const run = (config: unknown, storedConfig: unknown) =>
    validateMonitorConfiguration({ type: "website", target: "https://example.com", config, incomingConfig: config, storedConfig });

  it("does not block a write that leaves it unchanged", () => {
    expect(run(legacy, legacy)).toEqual({ success: true });
    expect(run({ ...legacy, timeoutSeconds: 30 }, legacy)).toEqual({ success: true });
  });
  it.each([
    ["threshold", { threshold: 101 }],
    ["strategy", { strategy: "most" }],
  ])("still rejects another bad %s", (field, change) => {
    expect(run({ locationConfig: { ...legacy.locationConfig, ...change } }, legacy)).toMatchObject({ success: false, details: expect.stringContaining(field) });
  });
  it("accepts another saved setting of the wrong type that comes back unchanged, and rejects a changed one", () => {
    expect(run({ keywordInBody: ["ok"] }, { keywordInBody: ["ok"] })).toEqual({ success: true });
    expect(run({ keywordInBody: ["new"] }, { keywordInBody: ["ok"] })).toMatchObject({ success: false });
  });
  it("still rejects a bad value on a monitor that stored none", () => {
    expect(run(legacy, {})).toMatchObject({ success: false });
    expect(run(legacy, undefined)).toMatchObject({ success: false });
  });
});

describe("SSL Check needs an https target", () => {
  const ssl = { enableSslCheck: true };
  const site = (target: string, config: unknown, stored?: { target: string; config: unknown }) =>
    validateMonitorConfiguration({ type: "website", target, config, incomingConfig: config, storedConfig: stored?.config, storedTarget: stored?.target });
  const refused = { success: false, details: expect.stringContaining("needs an https:// target") };

  it("refuses it on http:// at create, and accepts https:// or the check off", () => {
    expect(site("http://example.com", ssl)).toMatchObject(refused);
    expect(site("HTTP://example.com", ssl)).toMatchObject(refused);
    expect(site("https://example.com", ssl)).toEqual({ success: true });
    expect(site("http://example.com", { enableSslCheck: false })).toEqual({ success: true });
  });

  it("refuses an update that turns it on, or moves the target to http:// while it is on", () => {
    expect(site("http://example.com", ssl, { target: "http://example.com", config: {} })).toMatchObject(refused);
    expect(site("http://example.com", ssl, { target: "https://example.com", config: ssl })).toMatchObject(refused);
  });

  it("keeps a monitor already saved that way editable", () => {
    expect(site("http://example.com", ssl, { target: "http://example.com", config: ssl })).toEqual({ success: true });
  });
});

describe("settings that would be ignored or could never work", () => {
  it("refuses an unknown heartbeat key the client sent, not a stored one", () => {
    const heartbeat = { schedule: { cron: "0 2 * * *" } };
    const config = { heartbeat };
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config, incomingConfig: config })).toMatchObject({
      success: false,
      details: "config.heartbeat.schedule is not supported. Use graceMinutes, cron, timezone",
    });
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config, storedConfig: config })).toEqual({ success: true });
    // The edit form and the CLI send the whole stored config back.
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config, storedConfig: config, incomingConfig: config })).toEqual({ success: true });
  });

  it.each(["cron", "timezone", "graceMinutes", "cronExpression"])("refuses a heartbeat setting placed next to config.heartbeat: %s", (key) => {
    const config = { [key]: "x" };
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config, incomingConfig: config })).toMatchObject({
      success: false,
      details: `config.${key} is not supported. Use graceMinutes, cron, timezone inside config.heartbeat`,
    });
    // A key saved before this rule is sent back by every edit.
    expect(validateMonitorConfiguration({ type: "heartbeat", target: "", config, storedConfig: config, incomingConfig: config })).toEqual({ success: true });
  });

  it("refuses a new host that ends in a number and is no IPv4 address, but keeps a saved one editable", () => {
    const ping = (target: string, incomingTarget?: string) => validateMonitorConfiguration({ type: "ping_host", target, incomingTarget, config: {}, incomingConfig: {} });
    for (const bad of ["999.1.1.1", "1.2.3", "host.256"]) expect(ping(bad, bad)).toMatchObject({ success: false, error: "Invalid monitor target" });
    for (const good of ["10.0.0.1", "4.example.com", "db1", "::1"]) expect(ping(good, good)).toEqual({ success: true });
    expect(ping("999.1.1.1")).toEqual({ success: true });
  });

  describe("ports Supercheck Cloud cannot reach", () => {
    const selfHosted = process.env.SELF_HOSTED;
    afterEach(() => {
      if (selfHosted === undefined) delete process.env.SELF_HOSTED;
      else process.env.SELF_HOSTED = selfHosted;
    });
    const port = (value: number, storedConfig?: unknown, storedType = "port_check") =>
      validateMonitorConfiguration({ storedType, type: "port_check", target: "example.com", incomingTarget: "example.com", config: { port: value, protocol: "tcp" }, incomingConfig: { port: value, protocol: "tcp" }, storedConfig });
    const url = (target: string, incomingTarget?: string) =>
      validateMonitorConfiguration({ type: "http_request", target, incomingTarget, config: {}, incomingConfig: {} });

    it("are refused on Cloud when a write sets them", () => {
      delete process.env.SELF_HOSTED;
      expect(port(6443)).toMatchObject({ success: false, details: expect.stringContaining("cannot connect to port 6443") });
      expect(url("https://example.com:9100/metrics", "https://example.com:9100/metrics")).toMatchObject({ success: false });
      // Saved before: still editable.
      expect(port(6443, { port: 6443 })).toEqual({ success: true });
      expect(url("https://example.com:9100/metrics")).toEqual({ success: true });
      for (const target of ["https://example.com", "https://example.com:8443/6443"]) expect(url(target, target)).toEqual({ success: true });
      expect(port(6442)).toEqual({ success: true });
      // A port that another type kept without using it starts to count when the monitor becomes a port check.
      expect(port(6443, { port: 6443 }, "http_request")).toMatchObject({ success: false });
      expect(url(" https://example.com:9100", " https://example.com:9100")).toMatchObject({ success: false });
      const ping = { port: 9100 };
      expect(validateMonitorConfiguration({ type: "ping_host", target: "example.com", incomingTarget: "example.com", config: ping, incomingConfig: ping })).toEqual({ success: true });
    });

    it("are accepted on a self-hosted server", () => {
      process.env.SELF_HOSTED = "true";
      expect(port(6443)).toEqual({ success: true });
    });
  });
});

describe("config value types the worker compares", () => {
  const save = (config: object, storedConfig?: object) =>
    validateMonitorConfiguration({ type: "website", target: "https://example.com", config, incomingConfig: config, storedConfig });

  it.each([
    ["keywordInBody", 200],
    ["keywordInBody", ["ok"]],
    ["keywordInBodyShouldBePresent", "true"],
    ["keywordInBodyShouldBePresent", "false"],
    ["expectClosed", "true"],
    ["expectClosed", 1],
    ["sslCheckFrequencyHours", "daily"],
    ["sslCheckFrequencyHours", "24"],
    ["sslCheckFrequencyHours", 0],
    ["sslCheckFrequencyHours", 1.5],
    ["sslCheckFrequencyHours", 8761],
    ["headers", ["X-Test: 1"]],
    ["headers", "X-Test: 1"],
  ])("rejects %s set to %j and names the field", (key, value) => {
    expect(save({ [key]: value })).toMatchObject({ success: false, details: expect.stringContaining(`config.${key} must be`) });
  });

  it.each([
    { keywordInBody: "ok", keywordInBodyShouldBePresent: false, expectClosed: true, sslCheckFrequencyHours: 24, headers: { "X-Test": "1" } },
    { keywordInBody: "", sslCheckFrequencyHours: 1 },
    { sslCheckFrequencyHours: 8760 },
    // A PATCH deletes a setting with null.
    { keywordInBody: null, keywordInBodyShouldBePresent: null, expectClosed: null, sslCheckFrequencyHours: null, headers: null },
    { keywordInBody: undefined, keywordInBodyShouldBePresent: undefined, expectClosed: undefined, sslCheckFrequencyHours: undefined },
  ])("accepts %j", (config) => {
    expect(save(config)).toEqual({ success: true });
  });

  it("does not let a stored bad value block an edit, but refuses a new one", () => {
    const legacy = { sslCheckFrequencyHours: "daily", keywordInBodyShouldBePresent: "true" };
    expect(save({ ...legacy, timeoutSeconds: 20 }, legacy)).toEqual({ success: true });
    expect(validateMonitorConfiguration({ type: "website", target: "https://example.com", config: legacy, storedConfig: legacy })).toEqual({ success: true });
    expect(save({ ...legacy, keywordInBodyShouldBePresent: "false" }, legacy)).toMatchObject({ success: false });
  });
});
