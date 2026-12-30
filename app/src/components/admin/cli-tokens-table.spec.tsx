import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { CliTokensTable } from "./cli-tokens-table";

jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p-opened" }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn() } }));

const token = {
  id: "token-1",
  name: "CI",
  start: "sck_...",
  enabled: true,
  isOwner: true,
  expiresAt: null,
  createdAt: new Date().toISOString(),
  lastRequest: null,
  createdByName: "Ada",
};

beforeAll(() => {
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = jest.fn();
});

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, tokens: [token] }),
  }) as unknown as typeof fetch;
});

it("says a name is needed instead of leaving Create disabled with no reason", async () => {
  render(<CliTokensTable />);
  const [openDialog] = await screen.findAllByRole("button", { name: /create token/i });
  fireEvent.click(openDialog!);
  const buttons = await screen.findAllByRole("button", { name: /create token/i });
  fireEvent.click(buttons[buttons.length - 1]!);
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Please enter a name for the token"));
  expect((global.fetch as jest.Mock).mock.calls).toHaveLength(1);
});

it("creates the token in the project the page was opened with", async () => {
  render(<CliTokensTable />);
  const [openDialog] = await screen.findAllByRole("button", { name: /create token/i });
  fireEvent.click(openDialog!);
  fireEvent.change(await screen.findByLabelText(/name/i), { target: { value: "CI" } });
  const buttons = await screen.findAllByRole("button", { name: /create token/i });
  fireEvent.click(buttons[buttons.length - 1]!);
  await waitFor(() => expect(global.fetch).toHaveBeenCalledWith("/api/cli-tokens", expect.objectContaining({
    method: "POST", headers: expect.objectContaining({ "x-supercheck-project-id": "p-opened" }),
  })));
});
