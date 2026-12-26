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
jest.mock("@/lib/dashboard/get-dashboard-payload", () => ({ getDashboardPayload: (...a: unknown[]) => mockPayload(...a) }));
import { loadDashboardSeed } from "./load-dashboard-seed";

const context = { userId: "u1", organizationId: "org-a", project: { id: "project-a" } };

describe("loadDashboardSeed", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireAuthContext.mockResolvedValue(context);
    mockCanView.mockReturnValue(true);
    mockPayload.mockResolvedValue({ jobs: { recentRuns30d: 4 } });
  });

  it("reads the current project's data with the same access rule as the route", async () => {
    const seed = await loadDashboardSeed();
    expect(mockCanView).toHaveBeenCalledWith("project", "view", context);
    expect(mockPayload).toHaveBeenCalledWith(context);
    expect(seed).toMatchObject({ userId: "u1", projectId: "project-a", data: { stats: { runs: 4 } } });
    expect(typeof seed?.updatedAt).toBe("number");
  });

  it("reads nothing without project view access", async () => {
    mockCanView.mockReturnValue(false);
    expect(await loadDashboardSeed()).toBeNull();
    expect(mockPayload).not.toHaveBeenCalled();
  });

  it.each([
    "Authentication required",
    "Authentication failed",
    "No active project found. Please ensure you have access to at least one project.",
  ])("resolves to null without logging a failure for an expected session state (%s)", async (message) => {
    const consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockRequireAuthContext.mockRejectedValue(new Error(message));
    expect(await loadDashboardSeed()).toBeNull();
    expect(mockLogError).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled(); // the old code logged these with console.error
    consoleError.mockRestore();
  });

  it.each([
    'password authentication failed for user "supercheck"',
    "NOAUTH Authentication required.",
  ])("reports a database or Redis login failure during sign-in as an outage (%s)", async (message) => {
    mockRequireAuthContext.mockRejectedValue(new Error(message));
    expect(await loadDashboardSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledWith(expect.objectContaining({ errorName: "Error" }), "Dashboard seed failed");
  });

  it("reports any Postgres authorization failure by its code", async () => {
    mockRequireAuthContext.mockRejectedValue(Object.assign(new Error("Authentication failed"), { code: "28000" }));
    expect(await loadDashboardSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledWith({ errorName: "Error", code: "28000" }, "Dashboard seed failed");
    mockRequireAuthContext.mockRejectedValue(new Error('peer authentication failed for user "supercheck"'));
    await loadDashboardSeed();
    expect(mockLogError).toHaveBeenCalledTimes(2);
    // A code on the wrapper must not hide the Postgres code on its cause, and a bare password failure still counts.
    mockRequireAuthContext.mockRejectedValue(Object.assign(new Error("Authentication failed"), { code: "WRAPPED", cause: { code: "28P01" } }));
    await loadDashboardSeed();
    mockRequireAuthContext.mockRejectedValue(new Error("password authentication failed"));
    await loadDashboardSeed();
    expect(mockLogError).toHaveBeenCalledTimes(4);
  });

  it("logs the SQLSTATE from a wrapped error's cause", async () => {
    mockRequireAuthContext.mockRejectedValue(Object.assign(new Error("Failed query"), { code: "WRAPPED", cause: { code: "28P01" } }));
    expect(await loadDashboardSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledWith({ errorName: "Error", code: "28P01" }, "Dashboard seed failed");
  });

  it("reports a dashboard query failure even when its message mentions authentication", async () => {
    mockPayload.mockRejectedValue(new Error("Authentication failed"));
    expect(await loadDashboardSeed()).toBeNull();
    expect(mockLogError).toHaveBeenCalledTimes(1);
  });

  it("lets Next's own control-flow errors (redirect, dynamic usage) through", async () => {
    const signal = new Error("NEXT_REDIRECT");
    mockRethrow.mockImplementationOnce((e: unknown) => { throw e; });
    mockRequireAuthContext.mockRejectedValue(signal);
    await expect(loadDashboardSeed()).rejects.toBe(signal);
  });

  it("reports a failed query as an error by name and code only, never its parameters", async () => {
    mockPayload.mockRejectedValue(Object.assign(new Error("Failed query: select 1\nparams: secret-value"), { code: "57014" }));
    expect(await loadDashboardSeed()).toBeNull();
    expect(JSON.stringify(mockLogError.mock.calls)).not.toContain("secret-value");
    expect(mockLogError).toHaveBeenCalledWith({ errorName: "Error", code: "57014" }, "Dashboard seed failed");
  });

  it("stamps the seed with the time the read started", async () => {
    let finish!: (v: unknown) => void;
    mockPayload.mockReturnValue(new Promise((r) => { finish = r; }));
    const before = Date.now();
    const pending = loadDashboardSeed();
    await new Promise((r) => setTimeout(r, 30));
    finish({});
    const seed = await pending;
    expect(seed!.updatedAt).toBeGreaterThanOrEqual(before);
    expect(seed!.updatedAt).toBeLessThan(Date.now() - 20);
  });

  it("gives up after its deadline so the client requests the data", async () => {
    jest.useFakeTimers();
    try {
      mockPayload.mockReturnValue(new Promise(() => {}));
      const pending = loadDashboardSeed();
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});
