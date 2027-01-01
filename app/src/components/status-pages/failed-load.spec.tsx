import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { getComponents } from "@/actions/get-components";
import { getIncidents } from "@/actions/get-incidents";
import { ComponentsTab } from "./components-tab";
import { IncidentFormDialog } from "./incident-form-dialog";
import { IncidentsTab } from "./incidents-tab";

const mockProject = { currentProject: { id: "p1", userRole: "project_admin" }, projectId: "p1" };
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }) }));
jest.mock("@/actions/get-incidents", () => ({ getIncidents: jest.fn() }));
jest.mock("@/actions/get-components", () => ({ getComponents: jest.fn() }));
jest.mock("@/actions/delete-incident", () => ({ deleteIncident: jest.fn() }));
jest.mock("@/actions/delete-component", () => ({ deleteComponent: jest.fn() }));
jest.mock("@/actions/create-incident", () => ({ createIncident: jest.fn() }));
jest.mock("@/actions/sre-incidents", () => ({ getSreIncidents: jest.fn(async () => ({ success: true, incidents: [] })) }));
jest.mock("./incident-update-dialog", () => ({ IncidentUpdateDialog: () => null }));
jest.mock("./component-form-dialog", () => ({ ComponentFormDialog: () => null }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => mockProject, useOpenedProjectId: () => "p1" }));

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});
const withClient = (ui: React.ReactElement) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>
);

describe("status updates", () => {
  const tab = () => render(withClient(<IncidentsTab statusPageId="sp1" components={[{ id: "c1", name: "API" }]} />));

  it("control: says so when nothing was posted", async () => {
    jest.mocked(getIncidents).mockResolvedValue({ success: true, incidents: [] } as never);
    tab();
    expect(await screen.findByText("No status updates posted")).toBeInTheDocument();
  });

  it("does not say that nothing was posted when the updates could not be read", async () => {
    jest.mocked(getIncidents).mockResolvedValue({ success: false, message: "Failed to fetch incidents", incidents: [] } as never);
    tab();
    await waitFor(() => expect(getIncidents).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Loading data...")).not.toBeInTheDocument());
    expect(screen.queryByText("No status updates posted")).not.toBeInTheDocument();
  });
});

describe("components", () => {
  const tab = () => render(withClient(<ComponentsTab canUpdate statusPageId="sp1" monitors={[]} />));

  it("control: says so when there are none", async () => {
    jest.mocked(getComponents).mockResolvedValue({ success: true, components: [] } as never);
    tab();
    expect(await screen.findByText("No components yet")).toBeInTheDocument();
  });

  it("does not say that there are none when they could not be read", async () => {
    jest.mocked(getComponents).mockResolvedValue({ success: false, message: "Failed to fetch components", components: [] } as never);
    tab();
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByText("No components yet")).not.toBeInTheDocument();
  });
});

describe("posting from an incident", () => {
  // The real hook runs; only the network is replaced.
  const dialog = async (ok: boolean) => {
    const read = jest.fn();
    global.fetch = jest.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith("/api/status-pages")) {
        read();
        return { ok, status: ok ? 200 : 500, json: async () => (ok ? { data: [], pagination: { total: 0, page: 1, pageSize: 50, totalPages: 0 } } : { error: "Internal server error" }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }) as unknown as typeof fetch;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><IncidentFormDialog open onOpenChange={jest.fn()} onSuccess={jest.fn()} sreIncident={{ id: "sre-1", title: "Checkout errors" }} /></QueryClientProvider>);
    await waitFor(() => expect(read).toHaveBeenCalled());
    await waitFor(() => expect(client.isFetching()).toBe(0));
    await act(async () => {});
  };

  it("control: says so when the project has no status page", async () => {
    await dialog(true);
    expect(screen.getByText("This project has no status pages.")).toBeInTheDocument();
  });

  it("does not say that the project has no status page when the list could not be read", async () => {
    await dialog(false);
    expect(screen.queryByText("This project has no status pages.")).not.toBeInTheDocument();
  });
});
