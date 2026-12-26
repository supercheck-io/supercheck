/** @jest-environment node */
const mockRequireAuthContext = jest.fn();
const mockCanView = jest.fn();
const mockPayload = jest.fn();
const mockRethrow = jest.fn();
jest.mock("server-only", () => ({}));
jest.mock("next/navigation", () => ({ unstable_rethrow: (e: unknown) => mockRethrow(e) }));
jest.mock("@/lib/auth-context", () => {
  const actual = jest.requireActual("@/lib/auth-context");
  return { isAuthError: actual.isAuthError, isProjectConfigError: actual.isProjectConfigError, requireAuthContext: () => mockRequireAuthContext() };
});
const mockLogError = jest.fn();
jest.mock("@/lib/logger/index", () => ({ createLogger: () => ({ error: (...a: unknown[]) => mockLogError(...a) }) }));
jest.mock("@/lib/rbac/middleware", () => ({ checkPermissionWithContext: (...a: unknown[]) => mockCanView(...a) }));
jest.mock("./load", () => ({ getCommandCenter: (...a: unknown[]) => mockPayload(...a) }));
import { loadCommandCenterSeed } from "./load-seed";

const context = { userId: "u1", organizationId: "org-a", project: { id: "project-a" } };

describe("loadCommandCenterSeed", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireAuthContext.mockResolvedValue(context);
    mockCanView.mockReturnValue(true);
    mockPayload.mockResolvedValue({ broken: false });
  });

  it("reads the current project's data with the same access rule as the route", async () => {
    const seed = await loadCommandCenterSeed();
    expect(mockCanView).toHaveBeenCalledWith("project", "view", context);
    expect(mockPayload).toHaveBeenCalledWith(context);
    expect(seed).toEqual({ userId: "u1", data: { broken: false } });
  });

  it("reads nothing for a CLI token, which is for one project only", async () => {
    mockRequireAuthContext.mockResolvedValue({ ...context, isCliAuth: true });
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(mockPayload).not.toHaveBeenCalled();
  });

  it("reads nothing without project view access", async () => {
    mockCanView.mockReturnValue(false);
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(mockPayload).not.toHaveBeenCalled();
  });

  it.each([
    "Authentication required",
    "Authentication failed",
    "No active project found. Please ensure you have access to at least one project.",
  ])("resolves to null without logging a failure for an expected session state (%s)", async (message) => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockRequireAuthContext.mockRejectedValue(new Error(message));
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(mockLogError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled(); // the old code logged these with console.error
    consoleError.mockRestore();
  });

  it.each([
    'password authentication failed for user "supercheck"',
    "NOAUTH Authentication required.",
  ])("reports a database or Redis login failure during sign-in as an outage (%s)", async (message) => {
    mockRequireAuthContext.mockRejectedValue(new Error(message));
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledWith(expect.objectContaining({ errorName: "Error" }), "Command Center seed failed");
  });

  it("reports any Postgres authorization failure by its code", async () => {
    mockRequireAuthContext.mockRejectedValue(Object.assign(new Error("Authentication failed"), { code: "28000" }));
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledWith({ errorName: "Error", code: "28000" }, "Command Center seed failed");
    mockRequireAuthContext.mockRejectedValue(new Error('peer authentication failed for user "supercheck"'));
    await loadCommandCenterSeed();
    expect(mockLogError).toHaveBeenCalledTimes(2);
    // A code on the wrapper must not hide the Postgres code on its cause, and a bare password failure still counts.
    mockRequireAuthContext.mockRejectedValue(Object.assign(new Error("Authentication failed"), { code: "WRAPPED", cause: { code: "28P01" } }));
    await loadCommandCenterSeed();
    mockRequireAuthContext.mockRejectedValue(new Error("password authentication failed"));
    await loadCommandCenterSeed();
    expect(mockLogError).toHaveBeenCalledTimes(4);
  });

  it("logs the SQLSTATE from a wrapped error's cause", async () => {
    mockRequireAuthContext.mockRejectedValue(Object.assign(new Error("Failed query"), { code: "WRAPPED", cause: { code: "28P01" } }));
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledWith({ errorName: "Error", code: "28P01" }, "Command Center seed failed");
  });

  it("reports a query failure even when its message mentions authentication", async () => {
    mockPayload.mockRejectedValue(new Error("Authentication failed"));
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledTimes(1);
  });

  it("lets Next's own control-flow errors (redirect, dynamic usage) through", async () => {
    const signal = new Error("NEXT_REDIRECT");
    mockRethrow.mockImplementationOnce((e: unknown) => { throw e; });
    mockRequireAuthContext.mockRejectedValue(signal);
    await expect(loadCommandCenterSeed()).rejects.toBe(signal);
  });

  it("reports a failed query as an error by name and code only, never its parameters", async () => {
    mockPayload.mockRejectedValue(Object.assign(new Error("Failed query: select 1\nparams: secret-value"), { code: "57014" }));
    expect(await loadCommandCenterSeed()).toBeNull();
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain("secret-value");
    expect(mockLogError).toHaveBeenCalledWith({ errorName: "Error", code: "57014" }, "Command Center seed failed");
  });

  it("gives up after its deadline so the client requests the data", async () => {
    jest.useFakeTimers();
    try {
      mockPayload.mockReturnValue(new Promise(() => {}));
      const pending = loadCommandCenterSeed();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});
