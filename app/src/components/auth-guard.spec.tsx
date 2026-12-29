import { act, render, screen } from "@testing-library/react";
import { AuthGuard } from "./auth-guard";

const replace = jest.fn();
let mockSession: { data: unknown; isPending: boolean; error: unknown; refetch?: () => Promise<void> };
jest.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => mockSession }));
jest.mock("@/components/shared/supercheck-loading", () => ({
  SupercheckLoading: ({ message }: { message: string }) => <div>{message}</div>,
}));

const initialSession = { user: { id: "u1", name: "Ada", email: "ada@example.com" } };
const guard = (initial: typeof initialSession | null = initialSession) =>
  <AuthGuard initialSession={initial}><div>protected</div></AuthGuard>;
const renderGuard = (initial?: typeof initialSession | null) => render(guard(initial));

describe("AuthGuard", () => {
  beforeEach(() => replace.mockReset());

  it("keeps the server-validated session when the client check fails, instead of looping to sign-in", () => {
    mockSession = { data: null, isPending: true, error: null };
    const { rerender } = renderGuard();
    mockSession = { data: null, isPending: false, error: { status: 0, message: "Failed to fetch" } };
    rerender(guard());
    expect(screen.getByText("protected")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it("redirects when the check completes without a session (expired)", () => {
    mockSession = { data: null, isPending: true, error: null };
    const { rerender } = renderGuard();
    mockSession = { data: null, isPending: false, error: null };
    rerender(guard());
    expect(screen.queryByText("protected")).toBeNull();
    expect(replace).toHaveBeenCalledWith("/sign-in");
  });

  it.each([
    ["stays on the page when the new check finds the session", initialSession, true],
    ["redirects when the new check finds none either", null, false],
  ])("asks again when the client still says signed out from before the sign-in: %s", async (_name, found, stays) => {
    let answer!: () => void;
    const refetch = jest.fn(() => new Promise<void>((resolve) => { answer = resolve; }));
    mockSession = { data: null, isPending: false, error: null, refetch };
    renderGuard();
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText("protected")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
    mockSession = { data: found, isPending: false, error: null, refetch };
    await act(async () => answer());
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(!!screen.queryByText("protected")).toBe(stays);
    expect(replace).toHaveBeenCalledTimes(stays ? 0 : 1);
  });

  it("redirects when the check fails and the server had no session either", () => {
    mockSession = { data: null, isPending: false, error: { status: 500 } };
    renderGuard(null);
    expect(screen.queryByText("protected")).toBeNull();
    expect(replace).toHaveBeenCalledWith("/sign-in");
  });

  it("carries an allow-listed page (a pre-filled monitor form) into sign-in as next", () => {
    const form = "/monitors/create?type=website&url=https%3A%2F%2Fex.com%2F&name=ex.com";
    window.history.pushState({}, "", form);
    mockSession = { data: null, isPending: false, error: null };
    renderGuard(null);
    expect(replace).toHaveBeenCalledWith(`/sign-in?next=${encodeURIComponent(form)}`);
    window.history.pushState({}, "", "/dashboard");
    replace.mockReset();
    renderGuard(null);
    expect(replace).toHaveBeenCalledWith("/sign-in");
    window.history.pushState({}, "", "/");
  });

  it("renders for a confirmed session", () => {
    mockSession = { data: initialSession, isPending: false, error: null };
    renderGuard(null);
    expect(screen.getByText("protected")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });
});
