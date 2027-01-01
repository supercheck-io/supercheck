import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import Variables from "./index";

jest.mock("@/hooks/use-project-context", () => ({
  useProjectContext: () => ({ projectId: "p1", loading: false }),
}));
jest.mock("./columns", () => ({ columns: [] }));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));
jest.mock("./data-table", () => ({
  DataTable: ({ data, meta }: { data: { id: string }[]; meta: Record<string, any> }) => (
    <div>
      <span data-testid="count">{data.length}</span>
      <span data-testid="decrypted">{meta.decryptedValues.v1 ?? ""}</span>
      <span data-testid="shown">{String(Boolean(meta.secretVisibility.v1))}</span>
      <button onClick={() => meta.onToggleSecretVisibility("v1")}>reveal</button>
      <button onClick={() => meta.onSuccess()}>saved</button>
    </div>
  ),
}));

const mockReplace = jest.fn();
let mockQuery = "";
jest.mock("next/navigation", () => ({ useRouter: () => mockRouter, useSearchParams: () => mockParams() }));
const mockRouter = { replace: (...a: unknown[]) => mockReplace(...a) };
const mockCache = new Map<string, URLSearchParams>();
const mockParams = () => mockCache.get(mockQuery) ?? mockCache.set(mockQuery, new URLSearchParams(mockQuery)).get(mockQuery);
jest.mock("./variable-dialog", () => ({ VariableDialog: ({ open, defaultType, onOpenChange }: { open: boolean; defaultType?: string; onOpenChange: (open: boolean) => void }) => (open ? <button onClick={() => onOpenChange(false)}>{`form ${defaultType}`}</button> : null) }));

const listOk = {
  ok: true,
  json: async () => ({ success: true, data: [{ id: "v1", key: "K", isSecret: true, type: "secret", createdAt: "2024-01-01", updatedAt: "2024-01-01" }] }),
};

beforeEach(() => {
  global.fetch = jest.fn() as unknown as typeof fetch;
});

it("drops the cached revealed secret after the variable is saved", async () => {
  (global.fetch as jest.Mock).mockImplementation(async (url: string) =>
    url.endsWith("/decrypt") ? { ok: true, json: async () => ({ data: { value: "old" } }) } : listOk
  );
  render(<Variables />);
  await waitFor(() => expect(screen.getByTestId("count")).toHaveTextContent("1"));
  fireEvent.click(screen.getByText("reveal"));
  await waitFor(() => expect(screen.getByTestId("decrypted")).toHaveTextContent("old"));
  await act(async () => {
    fireEvent.click(screen.getByText("saved"));
  });
  await waitFor(() => expect(screen.getByTestId("decrypted")).toBeEmptyDOMElement());
});

it.each([
  ["the server refuses", async () => ({ ok: false, status: 500, json: async () => ({ error: "Internal server error" }) })],
  ["the network fails", async () => { throw new TypeError("Failed to fetch"); }],
])("says so and keeps the secret hidden when it cannot be read because %s", async (_name, decrypt) => {
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.mocked(toast.error).mockClear();
  (global.fetch as jest.Mock).mockImplementation(async (url: string) => (url.endsWith("/decrypt") ? decrypt() : listOk));
  render(<Variables />);
  await waitFor(() => expect(screen.getByTestId("count")).toHaveTextContent("1"));
  await act(async () => {
    fireEvent.click(screen.getByText("reveal"));
  });
  expect(toast.error).toHaveBeenCalledWith("Could not load the secret", expect.anything());
  expect(screen.getByTestId("shown")).toHaveTextContent("false");
});

it("shows an error with Retry on first-load failure, not an empty table", async () => {
  (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, json: async () => ({ success: false, error: "nope" }) });
  render(<Variables />);
  expect(await screen.findByRole("alert")).toHaveTextContent("nope");
  (global.fetch as jest.Mock).mockResolvedValue(listOk);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByTestId("count")).toHaveTextContent("1"));
});

it("keeps the previous rows when a refresh fails", async () => {
  (global.fetch as jest.Mock).mockResolvedValueOnce(listOk);
  render(<Variables />);
  await waitFor(() => expect(screen.getByTestId("count")).toHaveTextContent("1"));
  (global.fetch as jest.Mock).mockRejectedValueOnce(new Error("network"));
  await act(async () => {
    fireEvent.click(screen.getByText("saved"));
  });
  await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2));
  expect(screen.getByTestId("count")).toHaveTextContent("1");
});

it("gives variables help the page help lines first, with one info icon", async () => {
  (global.fetch as jest.Mock).mockResolvedValue(listOk);
  render(<Variables />);
  await waitFor(() => expect(screen.getByTestId("count")).toHaveTextContent("1"));
  fireEvent.click(screen.getByRole("button", { name: "About variables" }));
  expect(screen.getByText("What it is")).toBeInTheDocument();
  expect(screen.getByText("getVariable(key, options?)")).toBeInTheDocument();
});

it("tells a viewer who can add variables instead of offering the button", async () => {
  (global.fetch as jest.Mock).mockResolvedValue({
    ok: true,
    json: async () => ({ success: true, data: [], canManage: false, canCreateEdit: false }),
  });
  render(<Variables />);
  expect(await screen.findByText("No variables yet")).toBeInTheDocument();
  expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add variable" })).not.toBeInTheDocument();
});

it("drops ?create=true as soon as the form opens, so Back after a save does not open it again", async () => {
  (global.fetch as jest.Mock).mockResolvedValue({ ok: true, json: async () => ({ success: true, data: [], canManage: true }) });
  mockQuery = "create=true&type=secret";
  const view = render(<Variables />);
  expect(await screen.findByText("form secret")).toBeInTheDocument();
  expect(mockReplace).toHaveBeenLastCalledWith("/variables?type=secret", { scroll: false });
  mockQuery = "type=secret";
  view.rerender(<Variables />);
  fireEvent.click(screen.getByText("form secret"));
  expect(mockReplace).toHaveBeenLastCalledWith("/variables", { scroll: false });
  mockQuery = "";
  view.rerender(<Variables />);
  await act(async () => {});
  expect(screen.queryByText(/^form/)).not.toBeInTheDocument();
  // The same link opens it again.
  mockQuery = "create=true";
  view.rerender(<Variables />);
  expect(await screen.findByText("form undefined")).toBeInTheDocument();
});
