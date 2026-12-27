import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import StatusPagesList from "./status-pages-list";
import { AccessPausedProvider } from "@/components/subscription-guard";

const useStatusPagesMock = jest.fn();
jest.mock("@/hooks/use-status-pages", () => ({ useStatusPages: () => useStatusPagesMock() }));
let mockRole = "org_owner";
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { userRole: mockRole } }) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ setQueryData: jest.fn(), invalidateQueries: jest.fn() }) }));
jest.mock("@/actions/delete-status-page", () => ({ deleteStatusPage: jest.fn() }));
const routerReplace = jest.fn();
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: routerReplace }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("./create-status-page-form", () => ({ __esModule: true, default: () => null, CreateStatusPageForm: () => null }));

const base = { statusPages: [], isLoading: false, isRestoring: false, error: null, refetch: jest.fn(), statusPageDomain: "x.test" };
afterEach(() => { mockRole = "org_owner"; });

it("shows an error with Retry instead of the empty state when the load fails", () => {
  const refetch = jest.fn();
  useStatusPagesMock.mockReturnValue({ ...base, error: new Error("boom"), refetch });
  render(<StatusPagesList />);
  expect(screen.getByRole("alert")).toHaveTextContent("boom");
  expect(screen.queryByText("No status pages yet")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(refetch).toHaveBeenCalled();
});

it("tells a viewer who can create instead of offering the button", () => {
  mockRole = "project_viewer";
  useStatusPagesMock.mockReturnValue({ ...base, statusPages: undefined });
  render(<StatusPagesList />);
  expect(screen.getByText(/Ask a project editor or administrator/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Create status page" })).not.toBeInTheDocument();
});

it("opens from ?create=true, drops the param on close, and reopens on the next deep link", async () => {
  useStatusPagesMock.mockReturnValue(base);
  mockSearch = "create=true";
  // Like the real router, replace() removes the param.
  routerReplace.mockImplementation(() => { mockSearch = ""; });
  const { rerender } = render(<StatusPagesList />);
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());

  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(routerReplace).toHaveBeenCalledWith("/status-pages", { scroll: false });

  mockSearch = "create=true";
  rerender(<StatusPagesList />);
  await waitFor(() => expect(screen.getByRole("dialog")).toBeInTheDocument());
});

it.each([["free" as const, true], ["billing" as const, false]])("handles creating a status page from ?create=true on %s: %s", async (paused, allowed) => {
  useStatusPagesMock.mockReturnValue(base);
  mockSearch = "create=true";
  render(<AccessPausedProvider value={paused}><StatusPagesList /></AccessPausedProvider>);
  // The deep link opens the dialog from a queued microtask; let it run before looking for the dialog.
  await act(async () => {});
  const button = screen.getByTestId("create-status-page-button") as HTMLButtonElement;
  if (allowed) {
    expect(button.disabled).toBe(false);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  } else {
    expect(button.disabled).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  }
  mockSearch = "";
});
