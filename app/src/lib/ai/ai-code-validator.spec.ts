import {
  AICodeValidator,
  aiCodeValidator,
  validateAICode,
} from "./ai-code-validator";

const PLAYWRIGHT_SCRIPT = `
  const { test, expect } = require('@playwright/test');
  test('homepage', async ({ page }) => {
    await page.goto('https://example.com');
    await expect(page.locator('h1')).toBeVisible();
    await page.evaluate(() => document.title);
  });
`;

const K6_SCRIPT = `
  import http from 'k6/http';
  import { check, sleep } from 'k6';

  export const options = { vus: 10, duration: '30s' };

  export default () => {
    const res = http.get('https://test.k6.io');
    check(res, { 'status is 200': (r) => r.status === 200 });
    sleep(1);
  };
`;

describe("AICodeValidator", () => {
  const validator = AICodeValidator.getInstance();

  it("is a singleton and matches the exported instance", () => {
    expect(AICodeValidator.getInstance()).toBe(validator);
    expect(aiCodeValidator).toBe(validator);
  });

  it("accepts a valid Playwright script and returns its trimmed source", () => {
    const result = validator.validate(PLAYWRIGHT_SCRIPT, { testType: "browser" });
    expect(result.isValid).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.sanitizedCode).toBe(PLAYWRIGHT_SCRIPT.trim());
  });

  it("accepts a valid k6 script for performance tests", () => {
    const result = validator.validate(K6_SCRIPT, { testType: "performance" });
    expect(result.isValid).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.sanitizedCode).toBe(K6_SCRIPT.trim());
  });

  it("accepts empty input without violations", () => {
    expect(validator.validate("")).toEqual({
      isValid: true,
      violations: [],
      sanitizedCode: "",
      warnings: [],
    });
  });

  it("has no internal size limit for safe code", () => {
    const largeScript = "const value = 1;\n".repeat(10_000);
    const result = validator.validate(largeScript);
    expect(result.isValid).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it.each([
    ["eval", 'eval("alert(1)")', "eval_like"],
    ["new Function", 'new Function("return this")()', "eval_like"],
    ["Function constructor", 'Function("return process")()', "eval_like"],
    ["string setTimeout", 'setTimeout("doWork()", 10)', "eval_like"],
    ["WebAssembly compile", "WebAssembly.compile(bytes)", "dynamic_code"],
    ["child_process require", 'require("child_process")', "shell_execution"],
    ["exec call", "exec('rm -rf /')", "shell_execution"],
    ["process.env", "const key = process.env.SECRET_KEY;", "process_access"],
    ["prototype pollution", "obj.__proto__ = {}", "prototype_pollution"],
    ["fs require", 'const fs = require("fs");', "dangerous_import"],
    [
      "filesystem write",
      'fs.writeFileSync("/tmp/out", "data");',
      "filesystem_access",
    ],
  ])("rejects %s with a %s violation", (_name, code, type) => {
    const result = validator.validate(code);
    expect(result.isValid).toBe(false);
    expect(result.violations.map((violation) => violation.type)).toContain(type);
    expect(result.sanitizedCode).toBeUndefined();
  });

  it("treats dangerous imports as advisory for performance tests", () => {
    const result = validator.validate('const fs = require("fs");', {
      testType: "performance",
    });
    const violation = result.violations.find(
      (entry) => entry.type === "dangerous_import",
    );
    expect(violation?.severity).toBe("medium");
    expect(result.isValid).toBe(true);
  });

  it("warns instead of failing for external network access in API and performance tests", () => {
    const api = validator.validate('fetch("http://example.com/data")', {
      testType: "api",
    });
    expect(api.isValid).toBe(true);
    expect(api.violations).toEqual([]);
    expect(api.warnings.join(" ")).toContain("Network access to external URL");

    const performance = validator.validate('fetch("http://example.com/data")', {
      testType: "performance",
    });
    expect(performance.isValid).toBe(true);
    expect(performance.warnings).toHaveLength(1);
  });

  it("flags external network access for browser tests without failing the result", () => {
    const result = validator.validate('fetch("http://example.com/data")', {
      testType: "browser",
    });
    expect(result.isValid).toBe(true);
    expect(result.violations).toContainEqual(
      expect.objectContaining({ type: "network_access", severity: "medium" }),
    );
  });

  it("only reports obfuscation once the same pattern repeats more than three times", () => {
    const few = validator.validate("const a = '\\x41';");
    expect(few.violations.some((entry) => entry.type === "obfuscation")).toBe(false);
    expect(few.warnings.join(" ")).toContain("Possible obfuscation pattern");

    const many = validator.validate("\\x41\\x42\\x43\\x44");
    expect(many.violations).toContainEqual(
      expect.objectContaining({ type: "obfuscation", severity: "medium" }),
    );
  });

  it("adds strict-mode checks for document.write, innerHTML and script injection", () => {
    const write = validator.validate("document.write('<p>x</p>')", {
      strict: true,
    });
    expect(write.violations).toContainEqual(
      expect.objectContaining({
        type: "dangerous_function",
        message: expect.stringContaining("document.write"),
      }),
    );

    const inner = validator.validate("el.innerHTML = '<b>x</b>';", {
      strict: true,
    });
    expect(inner.violations).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("innerHTML"),
      }),
    );

    const script = validator.validate("document.createElement('script');", {
      strict: true,
    });
    expect(script.isValid).toBe(false);
    expect(script.violations).toContainEqual(
      expect.objectContaining({ severity: "high" }),
    );
  });

  it("strips control characters before analysis", () => {
    const result = validator.validate("const x = 1;\u0000\u0001\u0002");
    expect(result.isValid).toBe(true);
  });

  it("quickValidate detects critical patterns and passes safe chunks", () => {
    expect(validator.quickValidate('eval("x")')).toEqual({
      hasIssues: true,
      issues: expect.arrayContaining([expect.stringContaining("Critical security")]),
    });
    expect(validator.quickValidate("const x = 1;")).toEqual({
      hasIssues: false,
      issues: [],
    });
  });
});

describe("validateAICode", () => {
  it("delegates to the shared validator", () => {
    expect(validateAICode(PLAYWRIGHT_SCRIPT, { testType: "browser" })).toEqual(
      aiCodeValidator.validate(PLAYWRIGHT_SCRIPT, { testType: "browser" }),
    );
    expect(validateAICode('eval("x")').isValid).toBe(false);
  });
});
