import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import StatusPagesList from "./status-pages-list";
import { AccessPausedProvider } from "@/components/subscription-guard";

const useStatusPagesMock = jest.fn();
jest.mock("@/hooks/use-status-pages", () => ({ useStatusPages: () => useStatusPagesMock(), getStatusPagesListQueryKey: () => ["statusPages"] }));
let mockRole = "org_owner";
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ currentProject: { userRole: mockRole } }) }));
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ setQueryData: jest.fn(), invalidateQueries: jest.fn() }) }));
jest.mock("@/actions/delete-status-page", () => ({ deleteStatusPage: jest.fn() }));
const routerReplace = jest.fn();
const routerPush = jest.fn();
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, replace: routerReplace }),
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("./create-status-page-form", () => ({
  CreateStatusPageForm: ({ domain, onSuccess }: { domain?: string; onSuccess: (page: object) => void }) => (
    <button onClick={() => onSuccess({ id: "s1", createdAt: null, updatedAt: null })}>Create on {domain}</button>
  ),
}));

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

it("turns creating off after the trial ended, also from ?create=true", async () => {
  useStatusPagesMock.mockReturnValue(base);
  mockSearch = "create=true";
  render(<AccessPausedProvider value="trial"><StatusPagesList /></AccessPausedProvider>);
  // The deep link opens the dialog from a queued microtask; let it run before looking for the dialog.
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Create status page" })).toBeDisabled();
  expect(screen.queryByRole("dialog")).toBeNull();
  mockSearch = "";
});

it("opens a new page on its components", async () => {
  useStatusPagesMock.mockReturnValue(base);
  mockSearch = "create=true";
  render(<StatusPagesList />);
  fireEvent.click(await screen.findByRole("button", { name: "Create on x.test" }));
  expect(routerPush).toHaveBeenCalledWith("/status-pages/s1?tab=components");
});
