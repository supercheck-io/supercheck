import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { createManualSreIncident } from "@/actions/sre-incidents";
import { DeclareIncidentDialog } from "./declare-incident-dialog";

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.scrollIntoView = jest.fn();
});

const mockPush = jest.fn();
const mockInvalidate = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/actions/sre-incidents", () => ({ createManualSreIncident: jest.fn() }));
jest.mock("@/actions/sre-services", () => ({ getSreServices: jest.fn() }));
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => mockServices,
  useQueryClient: () => ({ invalidateQueries: mockInvalidate }),
}));
const mockRefetch = jest.fn();
const servicesRead = { data: { services: [{ id: "svc-1", name: "Checkout API", status: "active" }] }, error: null };
let mockServices: { data?: unknown; error: Error | null; refetch?: () => void } = servicesRead;
let mockRole = "project_editor";
jest.mock("@/hooks/use-project-context", () => ({
  useOpenedProjectId: () => "p-opened",
  useProjectContext: () => ({ projectId: "p-1", currentProject: { userRole: mockRole } }),
}));
jest.mock("@/hooks/use-all-monitors", () => ({ useAllMonitors: () => ({ data: [{ id: "m-1", name: "Checkout monitor" }], isLoading: false, error: null }) }));
jest.mock("@/hooks/use-sre", () => ({ useSreIncidentAssignees: () => ({ data: { assignees: [{ id: "u-2", name: "Priya", image: null }] } }) }));
let mockComponents: Array<{ id: string; name: string }> = [{ id: "c-1", name: "API" }];
let mockDetailError: Error | null = null;
let mockPages: { statusPages: Array<{ id: string; name: string }>; loading: boolean; error: Error | null };
beforeEach(() => {
  mockComponents = [{ id: "c-1", name: "API" }];
  mockDetailError = null;
  mockPages = { statusPages: [{ id: "sp-1", name: "Public" }], loading: false, error: null };
});
jest.mock("@/hooks/use-status-pages", () => ({
  useStatusPages: () => mockPages,
  useStatusPageDetail: () => ({ components: mockComponents, isLoading: false, error: mockDetailError }),
}));
const mockToast = { success: jest.fn(), error: jest.fn(), warning: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a), warning: (...a: unknown[]) => mockToast.warning(...a) } }));

beforeEach(() => {
  jest.clearAllMocks();
  mockRole = "project_editor";
  mockServices = servicesRead;
});

describe("DeclareIncidentDialog", () => {
  it("submits the title, severity and the prefilled monitor, then opens the incident", async () => {
    jest.mocked(createManualSreIncident).mockResolvedValue({ success: true, incident: { id: "i-1", incidentNumber: 5, title: "Down" }, message: "Incident #5 created" });
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    expect(screen.getByRole("combobox", { name: /affected monitors/i })).toHaveTextContent("Checkout monitor");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "  Down  " } });
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/incidents/i-1"));
    expect(createManualSreIncident).toHaveBeenCalledWith(expect.objectContaining({
      title: "Down", severity: "sev3", primaryServiceId: null, affected: { monitorIds: ["m-1"] }, commanderUserId: null, statusPage: null,
    }), "p-opened");
    expect(mockToast.success).toHaveBeenCalledWith("Incident #5 created");
    expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ["dashboard", "open-incidents", "p-1"] });
  });

  it("requires a page and a component before posting publicly", async () => {
    jest.mocked(createManualSreIncident).mockResolvedValue({ success: true, incident: { id: "i-2", incidentNumber: 6, title: "Down" }, message: "Incident #6 created", warning: "status_page_failed" });
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
    fireEvent.click(screen.getByRole("switch", { name: /post to a status page/i }));
    const declare = screen.getByRole("button", { name: "Declare incident" });
    expect(screen.getByText("Visitors see the incident title and the public message. Initial notes stay private.")).toBeInTheDocument();
    expect(declare).toBeDisabled();
    expect(declare).toHaveAccessibleDescription("Choose a status page, or turn off Post to a status page.");
    fireEvent.click(screen.getByRole("combobox", { name: /status page/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Public" }));
    expect(declare).toHaveAccessibleDescription("Choose at least one affected component.");
    fireEvent.click(screen.getByRole("checkbox"));
    expect(declare).toBeEnabled();
    expect(declare).not.toHaveAccessibleDescription();
    expect(createManualSreIncident).not.toHaveBeenCalled();
  });

  it("says the components failed to load instead of asking for a selection", async () => {
    mockComponents = [];
    mockDetailError = new Error("boom");
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
    fireEvent.click(screen.getByRole("switch", { name: /post to a status page/i }));
    fireEvent.click(screen.getByRole("combobox", { name: /status page/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Public" }));
    const declare = screen.getByRole("button", { name: "Declare incident" });
    expect(declare).toBeDisabled();
    expect(declare).toHaveAccessibleDescription("Components could not be loaded. Try again, or turn off Post to a status page.");
  });

  it.each([
    [new Error("boom"), "Status pages could not be loaded.", "This project has no status pages."],
    [null, "This project has no status pages.", "Status pages could not be loaded."],
  ])("tells a failed status page load from an empty project (%s)", (error, shown, hidden) => {
    mockPages = { statusPages: [], loading: false, error };
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.click(screen.getByRole("switch", { name: /post to a status page/i }));
    expect(screen.getByText(shown)).toBeInTheDocument();
    expect(screen.queryByText(hidden)).not.toBeInTheDocument();
  });

  it("says why it cannot declare when the chosen status page has no components", async () => {
    mockComponents = [];
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
    fireEvent.click(screen.getByRole("switch", { name: /post to a status page/i }));
    fireEvent.click(screen.getByRole("combobox", { name: /status page/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Public" }));
    const declare = screen.getByRole("button", { name: "Declare incident" });
    expect(declare).toBeDisabled();
    expect(declare).toHaveAccessibleDescription("This status page has no components. Add one, or turn off Post to a status page.");
    // Turning the public post off clears the blocker.
    fireEvent.click(screen.getByRole("switch", { name: /post to a status page/i }));
    expect(declare).toBeEnabled();
  });

  it("says the title is required instead of leaving Declare disabled", () => {
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    expect(screen.getByText("Enter a title for the incident.")).toBeInTheDocument();
    expect(screen.getByLabelText("Title")).toHaveAttribute("aria-invalid", "true");
    expect(createManualSreIncident).not.toHaveBeenCalled();
  });

  it("shows the server's error and stays open", async () => {
    jest.mocked(createManualSreIncident).mockResolvedValue({ success: false, error: "Too many incidents declared. Try again shortly." });
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Too many incidents declared. Try again shortly."));
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("hides the status page section from roles that cannot post publicly", () => {
    mockRole = "project_viewer";
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    expect(screen.queryByRole("switch", { name: /post to a status page/i })).not.toBeInTheDocument();
  });

  it("posts publicly with the picked page, component, impact, message and notify, then warns if the post failed", async () => {
    jest.mocked(createManualSreIncident).mockResolvedValue({ success: true, incident: { id: "i-3", incidentNumber: 7, title: "Down" }, message: "Incident #7 created", warning: "status_page_failed" });
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
    fireEvent.change(screen.getByLabelText("Initial notes"), { target: { value: "Users report 500s" } });
    fireEvent.click(screen.getByRole("switch", { name: /post to a status page/i }));
    fireEvent.click(screen.getByRole("combobox", { name: /status page/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Public" }));
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.change(screen.getByLabelText("Public message"), { target: { value: "Investigating" } });
    fireEvent.click(screen.getByRole("switch", { name: /notify subscribers/i }));
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/incidents/i-3"));
    expect(createManualSreIncident).toHaveBeenCalledWith(expect.objectContaining({
      summary: "Users report 500s",
      statusPage: { statusPageId: "sp-1", componentIds: ["c-1"], impact: "minor", message: "Investigating", notifySubscribers: true },
    }), "p-opened");
    // The dialog opens the incident, whose Properties hold the retry.
    expect(mockToast.warning).toHaveBeenCalledWith(expect.stringContaining("status page post failed"), { description: "Post it again with Post to status page on the incident, or from the status page's Status updates tab." });
  });

  it("toggles monitors in the picker and sends the chosen service and commander", async () => {
    jest.mocked(createManualSreIncident).mockResolvedValue({ success: true, incident: { id: "i-4", incidentNumber: 8, title: "Down" }, message: "Incident #8 created" });
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} defaults={{ serviceId: "svc-1", monitorId: "m-1" }} />);
    fireEvent.click(screen.getByRole("combobox", { name: /affected monitors/i }));
    fireEvent.click(await screen.findByRole("option", { name: /Checkout monitor/ }));
    expect(screen.getByRole("combobox", { name: /affected monitors/i })).toHaveTextContent("None");
    fireEvent.click(screen.getByRole("combobox", { name: /commander/i }));
    fireEvent.click(await screen.findByRole("option", { name: "Priya" }));
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    await waitFor(() => expect(createManualSreIncident).toHaveBeenCalled());
    expect(createManualSreIncident).toHaveBeenCalledWith(expect.objectContaining({ primaryServiceId: "svc-1", commanderUserId: "u-2" }), "p-opened");
    expect(jest.mocked(createManualSreIncident).mock.calls[0]![0]).not.toHaveProperty("affected.monitorIds");
  });

  it("keeps the draft and says so when the request cannot reach the server", async () => {
    jest.mocked(createManualSreIncident).mockRejectedValue(new Error("network"));
    const onOpenChange = jest.fn();
    render(<DeclareIncidentDialog open onOpenChange={onOpenChange} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(expect.stringMatching(/draft is kept/)));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByLabelText("Title")).toHaveValue("Down");
  });

  it("sends the same request id again after a lost answer, and a new one for the next incident", async () => {
    jest.mocked(createManualSreIncident).mockRejectedValueOnce(new Error("network")).mockResolvedValue({ success: true, incident: { id: "i-1", incidentNumber: 5, title: "Down" }, message: "Incident #5 created" });
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    const declare = async (sends: number) => {
      fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Down" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Declare incident" })).toBeEnabled());
      fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
      await waitFor(() => expect(createManualSreIncident).toHaveBeenCalledTimes(sends));
    };
    await declare(1);
    await waitFor(() => expect(mockToast.error).toHaveBeenCalled());
    await declare(2);
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    await declare(3);
    const [first, again, next] = jest.mocked(createManualSreIncident).mock.calls.map(([input]) => input.requestId);
    expect(first).toEqual(expect.any(String));
    expect(again).toBe(first);
    expect(next).not.toBe(first);
  });

  it("sends a new request id when the draft changed after a lost answer", async () => {
    jest.mocked(createManualSreIncident).mockRejectedValueOnce(new Error("network")).mockResolvedValue({ success: true, incident: { id: "i-1", incidentNumber: 5, title: "Database down" }, message: "Incident #5 created" });
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Checkout down" } });
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Database down" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Declare incident" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Declare incident" }));
    await waitFor(() => expect(createManualSreIncident).toHaveBeenCalledTimes(2));
    const [first, second] = jest.mocked(createManualSreIncident).mock.calls.map(([input]) => input.requestId);
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
  });

  it("says that services could not be read, with Retry", () => {
    mockServices = { error: new Error("Failed to fetch services"), refetch: mockRefetch };
    render(<DeclareIncidentDialog open onOpenChange={jest.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Services could not be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });
});
