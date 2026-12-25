/**
 * Script-Type Cross-Validation
 * ----------------------------
 * Centralized validation to ensure a test script matches its declared type.
 * Prevents k6 scripts from being saved as browser/api/database/custom types,
 * and Playwright scripts from being saved as performance type.
 *
 * Used by:
 * - POST/PUT /api/tests (create/update)
 * - POST /api/jobs (create) and PUT /api/jobs (update) for test-type-to-job-type validation
 * - POST /api/jobs/run (execution)
 * - save-test server action
 */

import type { TestType } from "@/db/schema/types";
import {
  validateScriptSyntax,
  type ScriptValidationResult,
} from "./script-validation";
import { isK6Script, validateK6Script } from "@/lib/k6-validator";

export interface ScriptTypeValidationResult {
  valid: boolean;
  error?: string;
  /** If the script type doesn't match, this is the correct type */
  suggestedType?: TestType;
}

/**
 * Validates that a test script matches its declared type.
 *
 * Rules:
 * - k6 scripts (importing from 'k6/*') MUST have type "performance"
 * - Non-k6 scripts MUST NOT have type "performance"
 * - Scripts importing '@supercheck/agent-test' MUST have type "agent" (one-directional)
 */
const AGENT_IMPORT = /(?:\bfrom|\bimport|\brequire)\s*(?:\(\s*)?['"`]@supercheck\/agent-test['"`]/;

/** True when the script loads @supercheck/agent-test at runtime; comments and `import type` don't count. */
export function importsAgentTest(script: string): boolean {
  // Past the last "*/" no comment is closed, and looking for its end from every "/*" takes minutes on a long script.
  const lastCommentEnd = script.lastIndexOf("*/") + 2;
  const code = (script.slice(0, lastCommentEnd).replace(/\/\*[\s\S]*?\*\//g, "") + script.slice(lastCommentEnd))
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    // Up to the type import's own module string only: semicolonless code must not swallow the next import.
    .replace(/\bimport\s+type\b(?:(?!\bimport\s+type\b)[^'"`])*['"`][^'"`]*['"`]/g, "");
  return AGENT_IMPORT.test(code);
}

export function validateScriptTypeMatch(
  script: string,
  declaredType: TestType,
): ScriptTypeValidationResult {
  if (!script || script.trim().length === 0) {
    return { valid: true };
  }

  const scriptIsK6 = isK6Script(script);
  const isPerformanceType = declaredType === "performance";

  if (scriptIsK6 && !isPerformanceType) {
    return {
      valid: false,
      error: `Script contains k6 imports but test type is "${declaredType}". k6 performance scripts must use type "performance".`,
      suggestedType: "performance",
    };
  }

  if (!scriptIsK6 && isPerformanceType) {
    return {
      valid: false,
      error:
        'Test type is "performance" but the script does not contain k6 imports. Performance tests require k6 scripts. Use a Playwright-based test type (browser, api, database, custom, or agent) for non-k6 scripts.',
      suggestedType: "browser",
    };
  }

  if (declaredType !== "agent" && importsAgentTest(script)) {
    return {
      valid: false,
      error: `Script imports @supercheck/agent-test but test type is "${declaredType}". Agent test scripts must use type "agent".`,
      suggestedType: "agent",
    };
  }

  return { valid: true };
}

/**
 * Parses a raw type string, ignoring case and surrounding whitespace.
 * Returns undefined for anything that is not a test type or alias.
 *
 * Alias mappings:
 * - "playwright" → "browser"
 * - "k6" → "performance"
 * - "load" → "performance"
 */
export function parseTestType(value: unknown): TestType | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "playwright") return "browser";
  if (normalized === "k6") return "performance";
  if (normalized === "load") return "performance";
  if (
    normalized === "browser" ||
    normalized === "performance" ||
    normalized === "api" ||
    normalized === "database" ||
    normalized === "custom" ||
    normalized === "agent"
  ) {
    return normalized;
  }
  return undefined;
}

/** Like parseTestType, but defaults to "browser" for unknown values. */
export function normalizeTestType(value: unknown): TestType {
  return parseTestType(value) ?? "browser";
}

/** Not sent: the caller's default applies. Anything else must be a valid type. */
export const isTestTypeOmitted = (value: unknown) =>
  value === undefined || value === null || value === "";

export const INVALID_TEST_TYPE_MESSAGE =
  "Invalid test type. Expected one of: browser, performance, api, database, custom, agent.";

/**
 * Checks if a test type is compatible with a given job type.
 *
 * Rules:
 * - Playwright jobs: only browser, api, database, custom tests
 * - k6 jobs: only performance tests
 */
export function isTestTypeCompatibleWithJobType(
  testType: TestType,
  jobType: "playwright" | "k6",
): boolean {
  if (jobType === "k6") {
    return testType === "performance";
  }
  // Playwright jobs should NOT contain k6/performance tests
  return testType !== "performance";
}

/**
 * Returns a human-readable error for test-type/job-type mismatch.
 */
export function getJobTestTypeMismatchError(
  testId: string,
  testType: TestType,
  jobType: "playwright" | "k6",
): string {
  if (jobType === "k6" && testType !== "performance") {
    return `Test ${testId} has type "${testType}" and cannot be added to a k6 job. k6 jobs only accept performance tests.`;
  }
  if (jobType !== "k6" && testType === "performance") {
    return `Test ${testId} has type "performance" (k6) and cannot be added to a Playwright job. Playwright jobs do not support k6 performance tests.`;
  }
  return "";
}

/** Shared submission feedback for UI, API and CLI; never a security boundary. */
export function validateTestScript(
  script: string,
  declaredType?: TestType,
): ScriptValidationResult {
  const syntax = validateScriptSyntax(script);
  if (!syntax.valid) return syntax;
  if (!script.trim()) return { valid: true }; // Empty drafts remain saveable.
  if (declaredType) {
    const match = validateScriptTypeMatch(
      script,
      normalizeTestType(declaredType),
    );
    if (!match.valid) return { ...match, errorType: "type" };
  }
  if (isK6Script(script)) {
    const result = validateK6Script(script, { selectedTestType: declaredType });
    if (!result.valid)
      return {
        valid: false,
        error: result.errors.join(", "),
        errorType: "type",
        warnings: result.warnings,
      };
    return { valid: true, warnings: result.warnings };
  }
  return { valid: true };
}
