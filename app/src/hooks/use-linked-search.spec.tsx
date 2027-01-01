import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import type { SreServiceListItem } from "@/actions/sre-services";
import Jobs from "@/components/jobs";
import MonitorsList from "@/components/monitors/monitors-list";
import Requirements from "@/components/requirements";
import { SreIncidentsPageClient } from "@/components/sre/incidents/sre-incidents-page-client";
import { ServiceCatalog } from "@/components/sre/services/service-catalog";
import Tests from "@/components/tests";
import { useLinkedSearch } from "./use-linked-search";

let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(mockSearch),
}));
const mockRows = ["Checkout page", "Login page"].map((name, index) => ({
  id: `id-${index}`, name, title: name, status: "active", severity: "sev2", incidentNumber: index, acknowledgedAt: null, resolvedAt: null,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", tags: [], alertCount: 1, tests: [],
}));
const mockLoaded = { isLoading: false, isRestoring: false, error: null, refetch: jest.fn(), invalidate: jest.fn() };
jest.mock("@/hooks/use-monitors", () => ({
  useMonitors: () => ({ ...mockLoaded, monitors: mockRows }),
  useMonitorsLast24h: () => ({ byId: new Map(), failed: false }),
}));
jest.mock("@/hooks/use-tests", () => ({ useTests: () => ({ ...mockLoaded, tests: mockRows }) }));
jest.mock("@/hooks/use-jobs", () => ({
  useJobs: () => ({ ...mockLoaded, jobs: mockRows }),
  useJob: () => ({}),
  useJobMutations: () => ({}),
}));
jest.mock("@/hooks/use-requirements", () => ({
  useRequirements: () => ({ ...mockLoaded, requirements: mockRows }),
  useRequirement: () => ({}),
  useRequirementMutations: () => ({}),
  REQUIREMENT_LINKED_TESTS_QUERY_KEY: ["linked"],
}));
jest.mock("@/hooks/use-requirements-stats", () => ({ useRequirementsStats: () => ({}) }));
const mockTags: never[] = [];
jest.mock("@/hooks/use-tags", () => ({ useTags: () => ({ tags: mockTags }) }));
jest.mock("@/actions/requirements", () => ({ getLinkedTests: jest.fn(async () => []) }));
jest.mock("@/components/requirements/upload-document-dialog", () => ({ UploadDocumentDialog: () => null }));
jest.mock("@/components/requirements/documents-list", () => ({ DocumentsList: () => <p>documents</p> }));
jest.mock("@/hooks/use-sre", () => ({
  useSreIncidents: () => ({ data: { success: true, incidents: mockRows, currentUserId: "u1", truncated: false, hasIncidents: true } }),
}));
jest.mock("@/components/sre/incidents/new-incident-action", () => ({ NewIncidentAction: () => null }));
jest.mock("@/actions/sre-services", () => ({ archiveSreService: jest.fn() }));
jest.mock("@/components/sre/services/service-form-dialog", () => ({ ServiceFormDialog: () => null }));
jest.mock("@/components/sre/services/service-map", () => ({ ServiceMap: () => null }));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@/components/jobs/job-context", () => ({ useJobContext: () => ({}) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: null }) }));
jest.mock("@/hooks/use-rbac-permissions", () => ({
  useTestPermissions: () => ({}), useJobPermissions: () => ({}), useRequirementPermissions: () => ({}),
}));
let deleted: (() => void) | undefined;
const mockDeleted = (callback: () => void) => { deleted = callback; };
function mockText(key: string) {
  return [{ accessorKey: key, cell: ({ getValue }: { getValue: () => unknown }) => String(getValue()) }];
}
jest.mock("@/components/monitors/columns", () => ({
  columns: [{
    accessorKey: "name",
    cell: ({ getValue, table }: { getValue: () => unknown; table: { options: { meta: { onDeleteMonitor: () => void } } } }) => {
      mockDeleted(table.options.meta.onDeleteMonitor);
      return String(getValue());
    },
  }],
}));
jest.mock("@/components/tests/columns", () => ({ columns: mockText("title") }));
jest.mock("@/components/jobs/columns", () => ({ columns: mockText("name") }));
jest.mock("@/components/monitors/data-table-toolbar", () => ({ DataTableToolbar: () => null }));
jest.mock("@/components/tests/data-table-toolbar", () => ({ DataTableToolbar: () => null }));
jest.mock("@/components/jobs/data-table-toolbar", () => ({ DataTableToolbar: () => null }));

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});

const services = mockRows.map((row, index) => ({ ...row, status: index === 0 ? "deprecated" : "active" })) as unknown as SreServiceListItem[];
const shown = (name: string) => screen.queryAllByText(name).length > 0;
const page = (element: ReactElement) => <QueryClientProvider client={new QueryClient()}>{element}</QueryClientProvider>;

describe.each<[string, () => ReactElement]>([
  ["monitors", () => <MonitorsList />],
  ["tests", () => <Tests />],
  ["jobs", () => <Jobs />],
  ["requirements", () => <Requirements />],
  ["services", () => <ServiceCatalog initialServices={services} loadError={null} />],
  ["incidents", () => <SreIncidentsPageClient />],
])("the %s list", (_name, List) => {
  it("starts filtered from a search link, and follows the next one while it is open", async () => {
    mockSearch = "q=checkout";
    const view = render(page(List()));
    await waitFor(() => expect(shown("Checkout page")).toBe(true));
    expect(shown("Login page")).toBe(false);

    mockSearch = "q=login";
    view.rerender(page(List()));
    await waitFor(() => expect(shown("Login page")).toBe(true));
    expect(shown("Checkout page")).toBe(false);

    // A row that opens its sheet puts its own address in place of ?q=.
    mockSearch = "";
    view.rerender(page(List()));
    await act(async () => {});
    expect(shown("Login page")).toBe(true);
    expect(shown("Checkout page")).toBe(false);
  });
});

it("leaves the address once used, keeps the rest of it, and filters again when the same link is followed again", async () => {
  window.history.replaceState(null, "", "/incidents?view=x&q=checkout");
  mockSearch = "q=checkout";
  const view = render(page(<SreIncidentsPageClient />));
  const field = () => screen.getByRole("textbox", { name: "Search incidents" });
  expect(field()).toHaveValue("checkout");
  expect(window.location.search).toBe("?view=x");

  mockSearch = "";
  view.rerender(page(<SreIncidentsPageClient />));
  fireEvent.change(field(), { target: { value: "" } });
  await waitFor(() => expect(shown("Login page")).toBe(true));

  mockSearch = "q=checkout";
  view.rerender(page(<SreIncidentsPageClient />));
  expect(field()).toHaveValue("checkout");
  await waitFor(() => expect(shown("Login page")).toBe(false));
});

it("brings a requirement search back from the Documents tab", async () => {
  mockSearch = "q=checkout";
  const view = render(page(<Requirements />));
  mockSearch = "";
  view.rerender(page(<Requirements />));
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Documents" }), { button: 0 });
  expect(await screen.findByText("documents")).toBeInTheDocument();
  mockSearch = "q=checkout";
  view.rerender(page(<Requirements />));
  await waitFor(() => expect(shown("Checkout page")).toBe(true));
});

it("is used once: a monitor deleted later does not bring the search back", async () => {
  mockSearch = "q=checkout";
  const view = render(page(<MonitorsList />));
  await waitFor(() => expect(shown("Checkout page")).toBe(true));
  mockSearch = "";
  view.rerender(page(<MonitorsList />));
  await act(async () => deleted!());
  await waitFor(() => expect(shown("Login page")).toBe(true));
});

it("does not bring the search back after the Documents tab", async () => {
  mockSearch = "q=checkout";
  const view = render(page(<Requirements />));
  await waitFor(() => expect(shown("Checkout page")).toBe(true));
  mockSearch = "";
  view.rerender(page(<Requirements />));
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Documents" }), { button: 0 });
  await screen.findByText("documents");
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Requirements" }), { button: 0 });
  await waitFor(() => expect(shown("Login page")).toBe(true));
});

it("keeps its key when it is done, so the open list is not reset", () => {
  mockSearch = "q=checkout";
  const { result } = renderHook(() => useLinkedSearch());
  const { key } = result.current;
  act(() => result.current.done());
  expect(result.current).toMatchObject({ text: "", key });
});

it("leaves the filters of the list in the history entry when the link's search leaves the address", () => {
  window.history.replaceState({ listFilters: { search: "x" } }, "", "/monitors?q=checkout");
  mockSearch = "q=checkout";
  const { result } = renderHook(() => useLinkedSearch());
  expect(window.location.search).toBe("");
  expect(window.history.state.listFilters).toEqual({ search: "x" });
  act(() => result.current.done());
  expect(window.history.state.listFilters).toBeUndefined();
});
