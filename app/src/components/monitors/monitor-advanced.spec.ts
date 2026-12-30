import { monitorNameError } from "@/lib/monitor-write";
import { advancedSummary, derivedTitle, isInAdvanced } from "./monitor-advanced";
import type { FormValues } from "./monitor-form";

describe("derivedTitle", () => {
  it.each<[FormValues["type"], string, string]>([
    ["website", " https://ops:hunter2@Shop.example.com:8443/a?token=s3cret#x ", "shop.example.com"],
    ["http_request", "http://[2001:db8::1]:8080/health", "[2001:db8::1]"],
    ["mcp_server", "https://mcp.example.com/mcp?key=s3cret", "mcp.example.com"],
    ["ping_host", " db.example.com ", "db.example.com"],
    ["port_check", "2001:db8::1", "2001:db8::1"],
    // Not usable, so nothing of it is shown either.
    ["ping_host", "https://ops:hunter2@example.com", ""],
    ["port_check", "example.com?token=s3cret", ""],
    ["website", "https://${secret}/", ""],
    ["website", "example", ""],
    ["website", "", ""],
    ["heartbeat", "", ""],
  ])("names a %s monitor for %s after the host only", (type, target, title) => {
    expect(derivedTitle(type, target, "ignored")).toBe(title);
  });

  it.each([
    ["Checkout journey", "Checkout journey"],
    ["Two\nlines", "Two lines"],
    ["Bot <script>alert(1)</script>", "Bot"],
    ["onboarding=ok", "onboarding=ok"],
    ["\u{1F600}".repeat(300), "\u{1F600}".repeat(255)],
    [undefined, ""],
  ])("names a synthetic monitor after its test %#", (name, title) => {
    expect(derivedTitle("synthetic_test", "https://ignored.example.com", name)).toBe(title);
    if (title) expect(monitorNameError(title)).toBeNull();
  });
});

describe("isInAdvanced", () => {
  it("counts the title only where it is not on top", () => {
    expect(isInAdvanced("name", false)).toBe(true);
    expect(isInAdvanced("name", true)).toBe(false);
    expect(["target", "interval", "portConfig_port", "mcpConfig_secretKey", "aiConfig_model", "heartbeatConfig_cron"].some((field) => isInAdvanced(field, false))).toBe(false);
    expect(["httpConfig_headers", "mcpConfig_timeoutSeconds", "aiConfig_keyHeader", "tags"].every((field) => isInAdvanced(field, true))).toBe(true);
  });
});

describe("advancedSummary", () => {
  const summary = (values: Partial<FormValues>, titleOnTop = false) => advancedSummary({ name: "", ...values } as FormValues, titleOnTop);

  it.each<[Partial<FormValues>, string]>([
    [{ type: "http_request" }, "GET, expects any 2xx"],
    [{ type: "website", websiteConfig_enableSslCheck: false }, "Expects any 2xx, SSL check off"],
    [{ type: "website", target: "http://example.com", websiteConfig_enableSslCheck: true }, "Expects any 2xx, SSL check off"],
    [{ type: "port_check", portConfig_protocol: "tcp" }, "TCP, expects an open port"],
    [{ type: "ping_host" }, ""],
    [{ type: "synthetic_test" }, ""],
    [{ type: "mcp_server", mcpConfig_protocol: "auto", mcpConfig_requiredTools: [] }, "30 s timeout"],
    [{ type: "http_request", preset: "ai_endpoint", aiConfig_timeoutSeconds: "60" }, "60 s limit"],
  ])("names the defaults, which leave the section closed: %j", (values, text) => {
    expect(summary(values)).toEqual({ text, changed: false });
  });

  it.each<[Partial<FormValues>, string]>([
    [
      { type: "http_request", httpConfig_method: "POST", httpConfig_expectedStatusCodes: "200, 404", httpConfig_headers: '{"X-Key":"s3cret"}', httpConfig_body: "s3cret", httpConfig_authType: "bearer", httpConfig_authToken: "s3cret", httpConfig_keywordInBody: "ok" },
      "POST, expects 200, 404, own headers, request body, bearer token, content check",
    ],
    [{ type: "website", target: "https://example.com", httpConfig_expectedStatusCodes: "300-399", websiteConfig_enableSslCheck: true, httpConfig_authType: "basic", httpConfig_authUsername: "s3cret" }, "Expects any 3xx, SSL check on, basic auth"],
    [{ type: "port_check", portConfig_protocol: "udp", portConfig_expectClosed: true }, "UDP, expects a closed port"],
    [
      { type: "mcp_server", mcpConfig_timeoutSeconds: "20", mcpConfig_requiredTools: ["a"], mcpConfig_toolName: "a", mcpConfig_slowMs: "2000", mcpConfig_protocol: "2026" },
      "20 s timeout, 1 required tool, calls a tool, slow after 2000 ms, 2026 protocol",
    ],
    [
      { type: "http_request", preset: "ai_endpoint", aiConfig_timeoutSeconds: "30", aiConfig_keyHeader: "api-key", aiConfig_prompt: "Hi", aiConfig_expectText: "OK", aiConfig_maxTokens: "32", aiConfig_firstTokenTimeoutSeconds: "2", aiConfig_warnTotalTokens: "5" },
      "30 s limit, own key header, own prompt, reply check, max 32 tokens, first token limit, warning limits",
    ],
    [{ type: "ping_host", name: "DB", tags: [{ id: "1", name: "a", color: null }, { id: "2", name: "b", color: null }] }, "Own title, 2 tags"],
  ])("names what someone set, without any secret: %j", (values, text) => {
    expect(summary(values)).toEqual({ text, changed: true });
  });

  it("does not name a body that the method does not send", () => {
    expect(summary({ type: "http_request", httpConfig_method: "GET", httpConfig_body: "x" })).toEqual({ text: "GET, expects any 2xx", changed: false });
    expect(summary({ type: "http_request", httpConfig_method: "DELETE", httpConfig_body: "x" }).text).toBe("DELETE, expects any 2xx, request body");
  });

  it("does not count a title that is on top", () => {
    expect(summary({ type: "ping_host", name: "DB" }, true)).toEqual({ text: "", changed: false });
  });
});
