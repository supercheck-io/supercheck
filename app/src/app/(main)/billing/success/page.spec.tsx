import { act, fireEvent, render, screen } from "@testing-library/react";
const mockPush = jest.fn();
const mockRefresh = jest.fn();
let mockOrganizationId: string | null = "org-oldest";
let mockNext: string | null = null;
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, refresh: mockRefresh }),
  useSearchParams: () => ({ get: (key: string) => key === "organization_id" ? mockOrganizationId : key === "next" ? mockNext : null }),
}));
import BillingSuccessPage from "./page";

describe("single organization checkout return", () => {
  const originalFetch = global.fetch;
  const mockFetch = jest.fn();
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockOrganizationId = "org-oldest";
    mockNext = null;
    mockFetch.mockReset().mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: true, plan: "plus" }) });
    global.fetch = mockFetch;
  });
  afterEach(() => { jest.useRealTimers(); global.fetch = originalFetch; });
  async function verify() {
    render(<BillingSuccessPage />);
    await act(async () => { await jest.advanceTimersByTimeAsync(1); });
  }
  it.each(["plus", "pro"])("opens the dashboard for verified %s without switching organizations", async plan => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: true, plan }) });
    await verify();
    fireEvent.click(screen.getByRole("button", { name: /Continue to Supercheck/ }));
    await act(async () => {});
    expect(mockPush).toHaveBeenCalledWith("/");
    expect(mockRefresh).toHaveBeenCalled();
    expect(new Set(mockFetch.mock.calls.map(([url]) => url))).toEqual(new Set(["/api/subscription/status", "/api/billing/current"]));
  });
  it("names the monitors that stay paused and waits for the owner instead of leaving", async () => {
    mockFetch.mockImplementation(async (url: string) => ({ ok: true, json: async () => url === "/api/billing/current"
      ? { organizationId: "org-oldest", pausedMonitors: { count: 6, names: ["Shop", "Blog", "API", "Docs", "Login"] } }
      : { organizationId: "org-oldest", isActive: true, plan: "plus" } }));
    await verify();
    expect(screen.getByText(/6 monitors are still paused: Shop, Blog, API, Docs, Login and 1 more\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open monitors" })).toHaveAttribute("href", "/monitors");
    await act(async () => { await jest.advanceTimersByTimeAsync(10_000); });
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Continue to Supercheck/ }));
    await act(async () => {});
    expect(mockPush).toHaveBeenCalledWith("/");
  });
  it("does not name another organization's monitors when the active one changed in between", async () => {
    mockFetch.mockImplementation(async (url: string) => ({ ok: true, json: async () => url === "/api/billing/current"
      ? { organizationId: "org-other", pausedMonitors: { count: 1, names: ["Secret"] } }
      : { organizationId: "org-oldest", isActive: true, plan: "plus" } }));
    await verify();
    expect(screen.getByText("Your subscription is active")).toBeInTheDocument();
    expect(screen.queryByText(/Secret/)).not.toBeInTheDocument();
  });
  it("still leaves by itself when the paused monitors cannot be read", async () => {
    mockFetch.mockImplementation(async (url: string) => url === "/api/billing/current" ? Promise.reject(new Error("offline"))
      : { ok: true, json: async () => ({ organizationId: "org-oldest", isActive: true, plan: "plus" }) });
    await verify();
    for (let second = 0; second < 5; second++) await act(async () => { await jest.advanceTimersByTimeAsync(1_000); });
    expect(mockPush).toHaveBeenCalledWith("/");
  });
  it("rejects an old checkout for a different organization", async () => {
    mockOrganizationId = "org-newer";
    await verify();
    expect(screen.getByRole("alert")).toHaveTextContent("different organization");
    expect(screen.getByRole("button", { name: /Retry verification/ })).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent("project selector");
    expect(screen.getByText("Subscription not confirmed yet")).toBeInTheDocument();
    await act(async () => { await jest.advanceTimersByTimeAsync(90000); });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockPush).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Back to projects/ }));
    expect(mockPush).toHaveBeenCalledWith("/");
  });
  it.each([
    { isActive: false, plan: "plus" },
    { isActive: false, plan: null },
    { isActive: true, plan: "unlimited" },
  ])("waits for actual paid access: %j", async status => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", ...status }) });
    await verify();
    expect(screen.getByRole("button", { name: /Confirming/ })).toBeDisabled();
    expect(mockPush).not.toHaveBeenCalled();
  });
  it("rechecks subscription access before navigation", async () => {
    await verify();
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: "plus" }) });
    fireEvent.click(screen.getByRole("button", { name: /Continue to Supercheck/ }));
    await act(async () => {});
    expect(screen.getByRole("alert")).toHaveTextContent("still being confirmed");
    expect(mockPush).not.toHaveBeenCalled();
  });
  it("handles a provider/webhook delay and recovers through polling", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false });
    await verify();
    expect(mockPush).not.toHaveBeenCalled();
    await act(async () => { await jest.advanceTimersByTimeAsync(1000); });
    expect(screen.getByRole("button", { name: /Continue to Supercheck/ })).toBeEnabled();
  });
  it("bounds automatic polling and lets a delayed webhook recover by retry", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: null }) });
    await verify();
    await act(async () => { await jest.advanceTimersByTimeAsync(90000); });
    expect(mockFetch).toHaveBeenCalledTimes(30);
    expect(screen.queryByText("Your subscription is active")).not.toBeInTheDocument();
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: true, plan: "plus" }) });
    fireEvent.click(screen.getByRole("button", { name: /Retry verification/ }));
    await act(async () => {});
    expect(screen.getByText("Your subscription is active")).toBeInTheDocument();
    // The retry asks the provider for this organization first, then checks the status again.
    expect(mockFetch.mock.calls[30]).toEqual(["/api/subscription/reconcile", expect.objectContaining({ method: "POST", body: JSON.stringify({ organizationId: "org-oldest" }) })]);
    expect(mockFetch.mock.calls[31][0]).toBe("/api/subscription/status");
  });
  it("does not resume polling after leaving the page during a retry", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: null }) });
    const { unmount } = render(<BillingSuccessPage />);
    await act(async () => { await jest.advanceTimersByTimeAsync(90000); });
    let release: (value: unknown) => void = () => {};
    mockFetch.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: /Retry verification/ }));
    const calls = mockFetch.mock.calls.length;
    unmount();
    await act(async () => { release({ ok: true }); await jest.advanceTimersByTimeAsync(5000); });
    expect(mockFetch.mock.calls.length).toBe(calls);
  });
  it("still checks the status when the provider repair request fails", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: null }) });
    await verify();
    await act(async () => { await jest.advanceTimersByTimeAsync(90000); });
    mockFetch.mockImplementation(async (url: string) => url === "/api/subscription/reconcile"
      ? Promise.reject(new Error("offline")) : { ok: true, json: async () => ({ organizationId: "org-oldest", isActive: true, plan: "pro" }) });
    fireEvent.click(screen.getByRole("button", { name: /Retry verification/ }));
    await act(async () => {});
    expect(screen.getByText("Your subscription is active")).toBeInTheDocument();
  });
  it("shows the support message and stops polling when the billing account was removed", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: null }) });
    await verify();
    await act(async () => { await jest.advanceTimersByTimeAsync(90000); });
    mockFetch.mockImplementation(async (url: string) => url === "/api/subscription/reconcile"
      ? { ok: false, status: 409, json: async () => ({ code: "billing_customer_removed", error: "This organization's billing account was removed. Contact support at hello@supercheck.io to set up billing again." }) }
      : { ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: null }) });
    fireEvent.click(screen.getByRole("button", { name: /Retry verification/ }));
    await act(async () => {});
    const calls = mockFetch.mock.calls.length;
    expect(screen.getByRole("alert")).toHaveTextContent("hello@supercheck.io");
    await act(async () => { await jest.advanceTimersByTimeAsync(10000); });
    expect(mockFetch.mock.calls.length).toBe(calls);
  });
  it("does not restart polling when the page closes while a 409 body is still loading", async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: null }) });
    const { unmount } = render(<BillingSuccessPage />);
    await act(async () => { await jest.advanceTimersByTimeAsync(90000); });
    let releaseBody!: (value: unknown) => void;
    mockFetch.mockImplementation(async (url: string) => url === "/api/subscription/reconcile"
      ? { ok: false, status: 409, json: () => new Promise((resolve) => { releaseBody = resolve; }) }
      : { ok: true, json: async () => ({ organizationId: "org-oldest", isActive: false, plan: null }) });
    fireEvent.click(screen.getByRole("button", { name: /Retry verification/ }));
    await act(async () => {});
    const calls = mockFetch.mock.calls.length;
    unmount();
    await act(async () => { releaseBody({ code: "organization_changed", error: "x" }); await jest.advanceTimersByTimeAsync(10000); });
    expect(mockFetch.mock.calls.length).toBe(calls);
  });
});
