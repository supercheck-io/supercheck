import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockRefresh = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mockRefresh }) }));

import { WorkspaceSetup } from "./workspace-setup";

const originalFetch = global.fetch;
const mockFetch = jest.fn();
const answer = (status: number, body: unknown) =>
  mockFetch.mockResolvedValue({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = mockFetch as unknown as typeof fetch;
});
afterAll(() => {
  global.fetch = originalFetch;
});

const start = () => {
  render(<WorkspaceSetup />);
  fireEvent.click(screen.getByRole("button", { name: "Create my workspace" }));
};

describe("WorkspaceSetup", () => {
  it("creates the workspace and re-reads the page", async () => {
    answer(200, { success: true });
    start();
    expect(screen.getByRole("button", { name: "Setting up…" })).toBeDisabled();
    await waitFor(() => expect(mockRefresh).toHaveBeenCalledTimes(1));
    expect(mockFetch).toHaveBeenCalledWith("/api/auth/setup-defaults", { method: "POST" });
  });

  it.each([
    ["an unverified email", 403, { success: false }, /verify your email address first/i],
    ["a pending invitation", 200, { success: true, pendingInvitationId: "i1" }, /pending invitation/i],
    ["a server failure", 500, { success: false }, /could not set up your workspace/i],
  ])("explains %s and allows another try", async (_name, status, body, message) => {
    answer(status, body);
    start();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create my workspace" })).toBeEnabled();
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("explains a network failure", async () => {
    mockFetch.mockRejectedValue(new Error("offline"));
    start();
    expect(await screen.findByText(/network error/i)).toBeInTheDocument();
    expect(mockRefresh).not.toHaveBeenCalled();
  });
});
