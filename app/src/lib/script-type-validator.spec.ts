/** @jest-environment node */
import {
  importsAgentTest,
  validateScriptTypeMatch,
  validateTestScript,
  normalizeTestType,
  parseTestType,
  isTestTypeOmitted,
  isTestTypeCompatibleWithJobType,
  getJobTestTypeMismatchError,
} from "./script-type-validator";

describe("validateScriptTypeMatch", () => {
  const k6Script = `
import http from 'k6/http'
import { check, sleep } from 'k6'

export const options = {
  vus: 10,
  duration: '30s',
}

export default function () {
  const res = http.get('https://example.com')
  check(res, {
    'status is 200': (r) => r.status === 200,
  })
  sleep(1)
}
`;

  const playwrightScript = `
import { test, expect } from '@playwright/test'

test('homepage has title', async ({ page }) => {
  await page.goto('https://example.com')
  await expect(page).toHaveTitle(/Example/)
})
`;

  it("should accept k6 script with performance type", () => {
    const result = validateScriptTypeMatch(k6Script, "performance");
    expect(result.valid).toBe(true);
    expect(result.error).toBeUndefined();
  });

  it("should reject k6 script with browser type", () => {
    const result = validateScriptTypeMatch(k6Script, "browser");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("k6 imports");
    expect(result.error).toContain('"browser"');
    expect(result.suggestedType).toBe("performance");
  });

  it("should reject k6 script with api type", () => {
    const result = validateScriptTypeMatch(k6Script, "api");
    expect(result.valid).toBe(false);
    expect(result.suggestedType).toBe("performance");
  });

  it("should reject k6 script with database type", () => {
    const result = validateScriptTypeMatch(k6Script, "database");
    expect(result.valid).toBe(false);
  });

  it("should reject k6 script with custom type", () => {
    const result = validateScriptTypeMatch(k6Script, "custom");
    expect(result.valid).toBe(false);
  });

  it("should accept playwright script with browser type", () => {
    const result = validateScriptTypeMatch(playwrightScript, "browser");
    expect(result.valid).toBe(true);
  });

  it("should accept playwright script with api type", () => {
    const result = validateScriptTypeMatch(playwrightScript, "api");
    expect(result.valid).toBe(true);
  });

  it("should accept playwright script with database type", () => {
    const result = validateScriptTypeMatch(playwrightScript, "database");
    expect(result.valid).toBe(true);
  });

  it("should accept playwright script with custom type", () => {
    const result = validateScriptTypeMatch(playwrightScript, "custom");
    expect(result.valid).toBe(true);
  });

  it("should reject playwright script with performance type", () => {
    const result = validateScriptTypeMatch(playwrightScript, "performance");
    expect(result.valid).toBe(false);
    expect(result.error).toContain("does not contain k6 imports");
    expect(result.suggestedType).toBe("browser");
  });

  it("should accept empty script with any type", () => {
    expect(validateScriptTypeMatch("", "browser").valid).toBe(true);
    expect(validateScriptTypeMatch("", "performance").valid).toBe(true);
    expect(validateScriptTypeMatch("  ", "browser").valid).toBe(true);
  });
});

describe("parseTestType", () => {
  it("accepts case and whitespace variants and aliases", () => {
    expect(parseTestType(" Agent ")).toBe("agent");
    expect(parseTestType("AGENT")).toBe("agent");
    expect(parseTestType("K6")).toBe("performance");
  });
  it("returns undefined for anything else, instead of browser", () => {
    for (const v of ["agents", "", "bogus", 1, null, undefined]) expect(parseTestType(v)).toBeUndefined();
  });
  it("treats only undefined, null and empty string as omitted", () => {
    expect([undefined, null, ""].every(isTestTypeOmitted)).toBe(true);
    expect(isTestTypeOmitted(" ")).toBe(false);
  });
});

describe("normalizeTestType", () => {
  it("should normalize 'playwright' to 'browser'", () => {
    expect(normalizeTestType("playwright")).toBe("browser");
    expect(normalizeTestType("Playwright")).toBe("browser");
    expect(normalizeTestType("PLAYWRIGHT")).toBe("browser");
  });

  it("should normalize 'k6' to 'performance'", () => {
    expect(normalizeTestType("k6")).toBe("performance");
    expect(normalizeTestType("K6")).toBe("performance");
  });

  it("should normalize 'load' to 'performance'", () => {
    expect(normalizeTestType("load")).toBe("performance");
    expect(normalizeTestType("Load")).toBe("performance");
  });

  it("should pass through valid types unchanged", () => {
    expect(normalizeTestType("browser")).toBe("browser");
    expect(normalizeTestType("performance")).toBe("performance");
    expect(normalizeTestType("api")).toBe("api");
    expect(normalizeTestType("database")).toBe("database");
    expect(normalizeTestType("custom")).toBe("custom");
    expect(normalizeTestType("agent")).toBe("agent");
    expect(normalizeTestType(" Agent ")).toBe("agent");
  });

  it("should default to 'browser' for unknown values", () => {
    expect(normalizeTestType("unknown")).toBe("browser");
    expect(normalizeTestType("")).toBe("browser");
    expect(normalizeTestType(undefined)).toBe("browser");
    expect(normalizeTestType(null)).toBe("browser");
    expect(normalizeTestType(42)).toBe("browser");
  });
});

describe("isTestTypeCompatibleWithJobType", () => {
  it("should allow browser/api/database/custom tests in playwright jobs", () => {
    expect(isTestTypeCompatibleWithJobType("browser", "playwright")).toBe(true);
    expect(isTestTypeCompatibleWithJobType("api", "playwright")).toBe(true);
    expect(isTestTypeCompatibleWithJobType("database", "playwright")).toBe(
      true,
    );
    expect(isTestTypeCompatibleWithJobType("custom", "playwright")).toBe(true);
  });

  it("should reject performance tests in playwright jobs", () => {
    expect(isTestTypeCompatibleWithJobType("performance", "playwright")).toBe(
      false,
    );
  });

  it("should allow performance tests in k6 jobs", () => {
    expect(isTestTypeCompatibleWithJobType("performance", "k6")).toBe(true);
  });

  it("should reject non-performance tests in k6 jobs", () => {
    expect(isTestTypeCompatibleWithJobType("browser", "k6")).toBe(false);
    expect(isTestTypeCompatibleWithJobType("api", "k6")).toBe(false);
    expect(isTestTypeCompatibleWithJobType("database", "k6")).toBe(false);
    expect(isTestTypeCompatibleWithJobType("custom", "k6")).toBe(false);
  });
});

describe("getJobTestTypeMismatchError", () => {
  it("should return error for performance test in playwright job", () => {
    const error = getJobTestTypeMismatchError(
      "test-1",
      "performance",
      "playwright",
    );
    expect(error).toContain("test-1");
    expect(error).toContain("performance");
    expect(error).toContain("Playwright");
  });

  it("should return error for browser test in k6 job", () => {
    const error = getJobTestTypeMismatchError("test-2", "browser", "k6");
    expect(error).toContain("test-2");
    expect(error).toContain("browser");
    expect(error).toContain("k6");
  });

  it("should return empty string for compatible combinations", () => {
    expect(getJobTestTypeMismatchError("test-3", "browser", "playwright")).toBe(
      "",
    );
    expect(getJobTestTypeMismatchError("test-4", "performance", "k6")).toBe("");
  });
});

describe("validateTestScript", () => {
  it("rejects malformed source on saved-test submission", () => {
    expect(validateTestScript("const x = ;", "browser").valid).toBe(false);
  });
  it("names the import that a pasted script declares twice", () => {
    const script = "import { expect, test } from '@playwright/test';\n\nimport { test, expect } from '@playwright/test';\ntest('a', async () => { expect(1).toBe(1); });";
    expect(validateTestScript(script, "browser")).toMatchObject({
      valid: false,
      error: "Syntax error: Identifier 'test' has already been declared",
      errorType: "syntax",
    });
  });
  it("accepts a type imported without the type keyword", () => {
    const script = "import { test, Page } from '@playwright/test';\nconst open = (page: Page) => page.goto('/');\ntest('a', async ({ page }) => { await open(page); });";
    expect(validateTestScript(script, "browser").valid).toBe(true);
  });
  it("accepts TypeScript and Node built-ins", () => {
    expect(
      validateTestScript(
        "import fs from 'node:fs'; const x: boolean = fs.existsSync('/tmp');",
        "browser",
      ),
    ).toEqual({ valid: true });
  });
});

describe("agent-test import must be type agent", () => {
  const esm = "import { test } from '@playwright/test';\nimport { agent } from '@supercheck/agent-test';";
  const cjs = "const { agent } = require(\"@supercheck/agent-test\");";

  it.each(["browser", "api", "database", "custom"] as const)("rejects an agent script saved as %s", (type) => {
    for (const script of [esm, cjs]) {
      expect(validateScriptTypeMatch(script, type)).toMatchObject({ valid: false, suggestedType: "agent" });
    }
  });

  it.each([
    "import '@supercheck/agent-test';",
    "const m = await import('@supercheck/agent-test');",
    "const m = require ( `@supercheck/agent-test` );",
    "import { agent } from \"@supercheck/agent-test\";",
  ])("detects %s", (script) => {
    expect(validateScriptTypeMatch(script, "browser")).toMatchObject({ valid: false, suggestedType: "agent" });
  });

  it.each([
    "// Example: import '@supercheck/agent-test'\nimport { test } from '@playwright/test';",
    "/* see import { agent } from '@supercheck/agent-test' */\nimport { test } from '@playwright/test';",
    "import type { AgentReply } from '@supercheck/agent-test';\nimport { test } from '@playwright/test';",
  ])("ignores a mention in a comment or a type-only import: %s", (script) => {
    expect(validateScriptTypeMatch(script, "browser").valid).toBe(true);
  });

  it("detects a runtime import after a semicolonless type import", () => {
    expect(validateScriptTypeMatch("import type { AgentReply } from '@supercheck/agent-test'\nimport { test, expect } from '@supercheck/agent-test'", "browser")).toMatchObject({ valid: false, suggestedType: "agent" });
  });

  it.each([
    ["comments that are never closed", "/*a".repeat(70_000)],
    ["type imports without a module", `'${"import type ".repeat(20_000)}'`],
    ["blanks after an import", `import${" ".repeat(60_000)}x`],
  ])("stays fast on %s", (_name, script) => {
    const start = performance.now();
    expect(importsAgentTest(script)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("still detects a runtime import next to a URL comment", () => {
    const script = "const base = 'https://example.com'; // docs\nimport { agent } from '@supercheck/agent-test';";
    expect(validateScriptTypeMatch(script, "browser")).toMatchObject({ valid: false, suggestedType: "agent" });
  });

  it("accepts the agent type, and does not force plain scripts to agent", () => {
    expect(validateScriptTypeMatch(esm, "agent").valid).toBe(true);
    expect(validateScriptTypeMatch("import { test } from '@playwright/test';", "browser").valid).toBe(true);
  });

  it("flows through validateTestScript (save, playground and validate-script)", () => {
    expect(validateTestScript(esm, "browser")).toMatchObject({ valid: false, errorType: "type" });
  });
});
