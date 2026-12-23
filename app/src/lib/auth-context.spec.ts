/**
 * Draft test for task 24 — `isAuthError` classification.
 *
 * Why this test exists: `app/src/lib/auth-context.ts` has no spec. Every consumer
 * stubs `isAuthError` with `jest.fn(() => false)` (see
 * `src/app/api/execution-routes.spec.ts:21`, `src/app/api/organizations/route.spec.ts:3`,
 * and the members/invite route spec). So the real classification logic — which
 * decides whether a failed request becomes a 401 or a 500 — has no coverage at
 * all, and a regression in it would leave every test green while changing the
 * HTTP status users receive.
 *
 * This test must FAIL when the behaviour is broken; that was verified by removing
 * one message branch from the implementation and re-running.
 */
import { AuthError, authErrorStatus, isAuthError, isProjectConfigError } from "./auth-context";

describe("isAuthError", () => {
  it("treats an AuthError instance as an authentication error", () => {
    expect(isAuthError(new AuthError("anything at all"))).toBe(true);
  });

  it.each([
    "Authentication required",
    "Invalid or expired CLI token",
    "Invalid token type. Use a CLI token for API access.",
    "Authentication failed",
    "No active project found",
  ])("classifies the documented message %p as an authentication error", (message) => {
    expect(isAuthError(new Error(message))).toBe(true);
  });

  it("is case-insensitive, since guards uppercase these messages inconsistently", () => {
    expect(isAuthError(new Error("AUTHENTICATION REQUIRED"))).toBe(true);
  });

  it.each([
    "ECONNREFUSED connecting to postgres",
    "duplicate key value violates unique constraint",
    "Insufficient permissions",
    "",
  ])("does not classify the unrelated error %p as an authentication error", (message) => {
    expect(isAuthError(new Error(message))).toBe(false);
  });

  it.each([undefined, null, "Authentication required", 42, {}, []])(
    "returns false rather than throwing for the non-Error value %p",
    (value) => {
      expect(isAuthError(value)).toBe(false);
    },
  );
});

describe("isAuthError / isProjectConfigError overlap", () => {
  // requireProjectContext throws this for a signed-in member with no project they may use: handlers answer 403, not 401.
  it("answers 403 for a missing project, which still matches both predicates", () => {
    const missingProject = Object.assign(new Error("No active project found"), { code: "PROJECT_ACCESS_DENIED" });
    expect(isAuthError(missingProject)).toBe(true);
    expect(isProjectConfigError(missingProject)).toBe(true);
    expect(authErrorStatus(missingProject)).toBe(403);
  });
});

// requireProjectContext throws these when a session may not use the requested project; they answered 500 before.
it("maps project access denial to a 403 auth error", () => {
  // Matched by code, so rewording the message cannot turn the denial into a 401 or 500.
  const denied = Object.assign(new Error("Any wording"), { code: "PROJECT_ACCESS_DENIED" });
  expect(isAuthError(denied)).toBe(true);
  expect(authErrorStatus(denied)).toBe(403);
  expect(isAuthError(new Error("Access denied: You do not have access to the requested project."))).toBe(false);
  expect(isAuthError(new Error("Access denied: Insufficient permissions to view this run"))).toBe(false);
});
