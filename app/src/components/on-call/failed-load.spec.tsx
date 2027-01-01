import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Policy } from "@/hooks/use-on-call";
import { getSreServices } from "@/actions/sre-services";
import { IncidentPagingCard } from "./incident-paging-card";
import { PolicyForm } from "./policy-form";

const mockProject = { projectId: "p-1", currentProject: { id: "p-1", userRole: "org_admin" } };
const mockProviders: never[] = [];
jest.mock("@/actions/sre-incident-lifecycle", () => ({ acknowledgeSreIncident: jest.fn() }));
jest.mock("@/actions/sre-services", () => ({ getSreServices: jest.fn() }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => ({ data: { user: { id: "me" } } }) }));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => mockProject, useOpenedProjectId: () => "p-1" }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ providers: mockProviders, isLoading: false, error: null }) }));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }), usePathname: () => "/on-call", useSearchParams: () => new URLSearchParams() }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const policy: Policy = {
  id: "pol-1", name: "Production", repeatCount: 1, askAgainMinutes: null, callUnanswered: false, wholeProject: true, services: [],
  steps: [{ targetType: "schedule", targetId: "sch-1", waitMinutes: 5, targetName: "Primary" }],
};
let failing: string | null;
let answers: Record<string, unknown>;

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as never;
  Element.prototype.scrollIntoView = jest.fn();
  Element.prototype.hasPointerCapture = jest.fn();
});
beforeEach(() => {
  failing = null;
  answers = {
    "/api/on-call/schedules": { schedules: [{ id: "sch-1", name: "Primary", members: [], covers: [], unavailable: [], noPhone: [], quietPhone: [], usedBy: [] }] },
    "/api/on-call/people": { people: [] },
  };
  jest.mocked(getSreServices).mockResolvedValue({ success: true, services: [{ id: "s-1", name: "Checkout", status: "active" }] } as never);
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    return url === failing ? { ok: false, status: 500, json: async () => ({ error: "Internal server error" }) } : { ok: true, status: 200, json: async () => answers[url] ?? {} };
  }) as unknown as typeof fetch;
});

async function show(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  await act(async () => {});
  return view;
}

describe("paging on the incident page", () => {
  const card = <IncidentPagingCard incidentId="i-1" number={12} open needsSomeone canUpdate />;

  it("control: says why nobody was paged", async () => {
    answers["/api/sre/incidents/i-1/paging"] = { paging: null, notPaged: { reason: "no_policy" } };
    await show(card);
    expect(screen.getByText(/No escalation policy covers this incident/)).toBeInTheDocument();
  });

  it("says that paging could not be read while the incident waits for someone", async () => {
    failing = "/api/sre/incidents/i-1/paging";
    const { container } = await show(card);
    expect(global.fetch).toHaveBeenCalledWith(failing, undefined);
    expect(container).not.toBeEmptyDOMElement();
  });
});

describe("escalation policy form", () => {
  const openStep = async () => {
    await show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    fireEvent.keyDown(screen.getByRole("combobox", { name: /step 1/i }), { key: "Enter" });
    await screen.findByRole("option", { name: /Primary/ });
  };

  it("control: a schedule that exists is not marked as gone", async () => {
    await openStep();
    expect(screen.queryByText("Not available any more")).not.toBeInTheDocument();
  });

  it("does not call a working schedule gone when the schedules could not be read", async () => {
    failing = "/api/on-call/schedules";
    await openStep();
    expect(screen.queryByText("Not available any more")).not.toBeInTheDocument();
  });

  const openUsedFor = async () => {
    await show(<PolicyForm policy={policy} policies={[policy]} onClose={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /used for/i }));
    await screen.findAllByText("Whole project");
  };

  it("control: lists the services a policy can cover", async () => {
    await openUsedFor();
    expect(screen.getByText("Checkout")).toBeInTheDocument();
  });

  it("says that services could not be read instead of listing none", async () => {
    jest.mocked(getSreServices).mockResolvedValue({ success: false, error: "Failed to fetch services", services: [] } as never);
    await openUsedFor();
    // Any message will do; today the list holds only "Whole project", exactly as in a project without services.
    expect(document.querySelector("[data-radix-popper-content-wrapper]")?.textContent).not.toBe("Whole project");
  });
});
