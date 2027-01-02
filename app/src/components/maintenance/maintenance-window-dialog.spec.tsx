import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MaintenanceWindowDialog } from "./maintenance-window-dialog";

beforeAll(() => {
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  Element.prototype.scrollIntoView = jest.fn();
});
jest.mock("@/actions/sre-services", () => ({ getSreServices: jest.fn() }));
const mockRefetch = jest.fn();
const servicesRead = { data: { services: [{ id: "s-1", name: "Checkout", status: "active" }] }, error: null };
let mockServices: { data?: unknown; error: Error | null; refetch?: () => void } = servicesRead;
const pageRead = { components: [{ id: "c-1", name: "API" }], isLoading: false };
let mockPageDetail: Record<string, unknown> = pageRead;
const mockInvalidate = jest.fn();
jest.mock("@tanstack/react-query", () => ({
  useQuery: () => mockServices,
  useQueryClient: () => ({ invalidateQueries: mockInvalidate }),
}));
jest.mock("@/hooks/use-project-context", () => ({ useProjectContext: () => ({ projectId: "p-1", currentProject: { userRole: "project_editor" } }), useOpenedProjectId: () => "p-1" }));
type MonitorsMock = { data?: Array<{ id: string; name: string }>; isLoading: boolean; error: null };
const mockUseAllMonitors = jest.fn((): MonitorsMock => ({ data: [{ id: "m-1", name: "API" }], isLoading: false, error: null }));
jest.mock("@/hooks/use-all-monitors", () => ({
  useAllMonitors: () => mockUseAllMonitors(),
}));
jest.mock("@/hooks/use-status-pages", () => ({
  useStatusPages: () => ({ statusPages: [{ id: "sp-1", name: "Public" }], loading: false }),
  useStatusPageDetail: () => mockPageDetail,
}));
const mockToast = { success: jest.fn(), error: jest.fn(), warning: jest.fn() };
jest.mock("sonner", () => ({ toast: { success: (...a: unknown[]) => mockToast.success(...a), error: (...a: unknown[]) => mockToast.error(...a), warning: (...a: unknown[]) => mockToast.warning(...a) } }));

const fetchMock = jest.fn();
beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock as never;
  mockServices = servicesRead;
  mockPageDetail = pageRead;
});

describe("MaintenanceWindowDialog", () => {
  it("posts a one-off window for the prefilled monitor", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-1" } }) });
    const onOpenChange = jest.fn();
    render(<MaintenanceWindowDialog open onOpenChange={onOpenChange} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "DB upgrade" } });
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2099-11-20" } });
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "02:00" } });
    fireEvent.change(screen.getByLabelText("Duration (minutes)"), { target: { value: "90" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Time zone" }));
    fireEvent.click(screen.getByRole("option", { name: "Europe/Berlin" }));
    expect(screen.getByTestId("mw-preview-time")).toHaveTextContent(/20.*2099.*2:00.*3:30.*\(Europe\/Berlin\), 1 h 30 min/i);
    expect(screen.getByTestId("mw-mute-preview")).toHaveTextContent("API");
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/maintenance-windows");
    // Pinned, so a project switch in another tab cannot mute the other project's monitors.
    expect(init).toMatchObject({ headers: { "x-supercheck-project-id": "p-1" } });
    expect(JSON.parse((init as { body: string }).body)).toMatchObject({
      title: "DB upgrade", scope: "monitors", targets: { serviceIds: [], monitorIds: ["m-1"] }, recurrence: "once",
      timezone: "Europe/Berlin", localStartTime: "02:00", durationMinutes: 90, startsOn: "2099-11-20", statusPages: [], notifySubscribers: false,
    });
    expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ["monitors"] });
  });

  it("warns which existing windows a saved window overlaps", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-1" }, overlapsWith: [{ id: "w-2", title: "Deploy" }, { id: "w-3", title: "Rotate keys" }] }) });
    const onOpenChange = jest.fn();
    render(<MaintenanceWindowDialog open onOpenChange={onOpenChange} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "DB upgrade" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mockToast.warning).toHaveBeenCalledWith("Overlaps existing maintenance: Deploy, Rotate keys");
  });

  it("notes a DST change inside the previewed window", () => {
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2027-03-14" } });
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "01:30" } });
    fireEvent.change(screen.getByLabelText("Duration (minutes)"), { target: { value: "90" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Time zone" }));
    fireEvent.click(screen.getByRole("option", { name: "America/New_York" }));
    const note = screen.getByTestId("mw-dst-note");
    expect(note).toHaveAttribute("role", "status");
    expect(note).toHaveTextContent(/go forward 1 h/);
    // The region stays mounted while the preview is hidden by an incomplete field, so the note is announced when it returns.
    fireEvent.change(screen.getByLabelText("Duration (minutes)"), { target: { value: "1" } });
    expect(screen.getByTestId("mw-dst-note")).toBe(note);
    expect(note).toBeEmptyDOMElement();
    fireEvent.change(screen.getByLabelText("Duration (minutes)"), { target: { value: "90" } });
    expect(screen.getByTestId("mw-dst-note")).toBe(note);
    expect(note).toHaveTextContent(/go forward 1 h/);
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2027-03-20" } });
    expect(note).toBeEmptyDOMElement();
  });

  it("shows server field errors next to the fields and stays open", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: "Choose a valid time zone", fieldErrors: { timezone: "Choose a valid time zone", durationMinutes: "Duration must be between 5 minutes and 7 days" } }) });
    const onOpenChange = jest.fn();
    render(<MaintenanceWindowDialog open onOpenChange={onOpenChange} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    expect(await screen.findByText("Duration must be between 5 minutes and 7 days")).toBeInTheDocument();
    expect(screen.getByLabelText("Time zone")).toHaveAttribute("aria-describedby", "mw-timezone-error");
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
  });

  it("refuses a start in the past before calling the API", async () => {
    const onOpenChange = jest.fn();
    render(<MaintenanceWindowDialog open onOpenChange={onOpenChange} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "DB upgrade" } });
    fireEvent.change(screen.getByLabelText("Date"), { target: { value: "2020-01-01" } });
    fireEvent.change(screen.getByLabelText("Start time"), { target: { value: "01:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    expect(await screen.findByText("The start must be in the future.")).toBeInTheDocument();
    expect(screen.getByLabelText("Date")).toHaveAttribute("aria-describedby", "mw-startsOn-error");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Title")).toHaveValue("DB upgrade");
  });

  it("shows the server's message and keeps the dialog and selection when the API rejects the window", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: "This schedule has no occurrence in the future" }) });
    const onOpenChange = jest.fn();
    render(<MaintenanceWindowDialog open onOpenChange={onOpenChange} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "DB upgrade" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("This schedule has no occurrence in the future"));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole("combobox", { name: "Monitors" })).toHaveTextContent("1 selected");
  });

  it("caps the title at the API limit so a long title is not rejected", () => {
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    expect(screen.getByLabelText("Title")).toHaveAttribute("maxlength", "200");
  });

  it("keeps the draft when the server cannot be reached", async () => {
    fetchMock.mockRejectedValue(new Error("network"));
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ serviceId: "s-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith(expect.stringMatching(/draft is kept/)));
    expect(screen.getByLabelText("Title")).toHaveValue("x");
  });

  it("requires weekdays for a weekly window", () => {
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Repeats" }));
    fireEvent.click(screen.getByRole("option", { name: "Weekly" }));
    expect(screen.getByRole("button", { name: "Schedule maintenance" })).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "Mon" }));
    expect(screen.getByRole("button", { name: "Schedule maintenance" })).toBeEnabled();
  });

  it("keeps a recurring window blocked until its status page is chosen", () => {
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("switch", { name: "Show on a status page" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Repeats" }));
    fireEvent.click(screen.getByRole("option", { name: "Daily" }));
    expect(screen.getByRole("switch", { name: "Show on a status page" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Schedule maintenance" })).toBeDisabled();
  });

  it("posts a daily window to a status page with reminders for subscribers", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-2" } }) });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Nightly deploy" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Repeats" }));
    fireEvent.click(screen.getByRole("option", { name: "Daily" }));
    fireEvent.click(screen.getByRole("switch", { name: "Show on a status page" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Status page" }));
    fireEvent.click(screen.getByRole("option", { name: "Public" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "API" }));
    fireEvent.click(screen.getByRole("switch", { name: /Notify subscribers.*reminders before each start/ }));
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)).toMatchObject({
      recurrence: "daily", statusPages: [{ statusPageId: "sp-1", componentIds: ["c-1"] }], notifySubscribers: true,
    });
  });

  it("says why the button is disabled", () => {
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Schedule maintenance" })).toHaveAccessibleDescription("Add a title.");
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x" } });
    expect(screen.getByText("Choose at least one monitor.")).toBeInTheDocument();
  });

  it("previews every project monitor for a whole-project window", () => {
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} />);
    fireEvent.click(screen.getByRole("combobox", { name: "Covers" }));
    fireEvent.click(screen.getByRole("option", { name: "Every monitor in this project" }));
    expect(screen.getByTestId("mw-mute-preview")).toHaveTextContent("All 1 monitor in this project");
  });

  const stored = {
    id: "w-9", title: "DB upgrade", description: null, state: "scheduled" as const, scope: "monitors" as const, recurrence: "once" as const,
    timezone: "UTC", localStartTime: "22:00:00", durationMinutes: 240, startsOn: "2099-11-20", endsOn: null, weekdays: null, monthDay: null,
    occurrenceStartsAt: "2099-11-20T22:00:00Z", occurrenceEndsAt: "2099-11-21T02:00:00Z", targets: [{ type: "monitor" as const, id: "m-1" }], statusPageIncidentIds: [], published: false,
  };

  it("edits a scheduled window with a PATCH and no status page fields", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-9" } }) });
    const onOpenChange = jest.fn();
    render(<MaintenanceWindowDialog open onOpenChange={onOpenChange} window={stored} />);
    expect(screen.getByLabelText("Title")).toHaveValue("DB upgrade");
    expect(screen.queryByRole("switch", { name: "Show on a status page" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Duration (minutes)"), { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/maintenance-windows/w-9");
    expect((init as { method: string }).method).toBe("PATCH");
    const body = JSON.parse((init as { body: string }).body);
    expect(body).toMatchObject({ title: "DB upgrade", recurrence: "once", localStartTime: "22:00", durationMinutes: 300, startsOn: "2099-11-20" });
    expect(body).not.toHaveProperty("targets");
    expect(body).not.toHaveProperty("statusPages");
    expect(body).not.toHaveProperty("notifySubscribers");
  });

  it("locks the schedule of a one-off window in progress and sends no schedule keys", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-9" } }) });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} window={{ ...stored, state: "active" }} />);
    expect(screen.getByLabelText("Duration (minutes)")).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Time zone" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "DB upgrade, phase 2" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body);
    expect(body.title).toBe("DB upgrade, phase 2");
    for (const key of ["recurrence", "timezone", "localStartTime", "durationMinutes", "startsOn", "endsOn", "weekdays", "monthDay"]) expect(body).not.toHaveProperty(key);
  });

  it("saves a title edit when the window started while the dialog was open, sending no schedule keys", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-9" } }) });
    const startsAt = Date.now() + 60_000;
    const iso = new Date(startsAt).toISOString();
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} window={{ ...stored, occurrenceStartsAt: iso, startsOn: iso.slice(0, 10), localStartTime: `${iso.slice(11, 16)}:00` }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Renamed" } });
    // The start passes without a re-render, then Save is clicked.
    const now = jest.spyOn(Date, "now").mockReturnValue(startsAt + 60_000);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    now.mockRestore();
    expect(screen.queryByText("The start must be in the future.")).not.toBeInTheDocument();
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body);
    expect(body.title).toBe("Renamed");
    expect(body).not.toHaveProperty("startsOn");
  });

  it("does not resend unchanged targets, so a deleted monitor never blocks a title edit", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-9" } }) });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} window={{ ...stored, targets: [{ type: "monitor" as const, id: "m-1" }, { type: "monitor" as const, id: "m-deleted" }] }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body);
    expect(body).not.toHaveProperty("targets");
    expect(body).not.toHaveProperty("scope");
  });

  it("keeps the repeat setting of a status page window but still sends its other schedule fields", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-9" } }) });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} window={{ ...stored, statusPageIncidentIds: ["i-1"], published: true }} />);
    expect(screen.getByRole("combobox", { name: "Repeats" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body);
    expect(body).not.toHaveProperty("recurrence");
    expect(body).toMatchObject({ durationMinutes: 240, weekdays: null, monthDay: null });
  });

  it("locks the repeat setting of a published series that has no post open between occurrences", () => {
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} window={{ ...stored, recurrence: "daily", statusPageIncidentIds: [], published: true }} />);
    expect(screen.getByRole("combobox", { name: "Repeats" })).toBeDisabled();
  });

  it("locks the schedule of a one-off that started while the dialog was open", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ success: true, window: { id: "w-9" } }) });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} window={{ ...stored, state: "scheduled", occurrenceStartsAt: new Date(Date.now() - 60_000).toISOString() }} />);
    expect(screen.getByLabelText("Duration (minutes)")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse((fetchMock.mock.calls[0]![1] as { body: string }).body)).not.toHaveProperty("durationMinutes");
  });

  it("shows the server's title-limit message when the API rejects a long title", async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: "Too big: expected string to have <=200 characters" }) });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    fireEvent.change(screen.getByLabelText("Title"), { target: { value: "x".repeat(300) } });
    fireEvent.click(screen.getByRole("button", { name: "Schedule maintenance" }));
    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith("Too big: expected string to have <=200 characters"));
  });

  it("shows a placeholder, never Unknown, while the monitor name is still loading", () => {
    mockUseAllMonitors.mockReturnValueOnce({ data: undefined, isLoading: true, error: null });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    const loading = screen.getByTestId("mw-mute-loading");
    expect(loading).toHaveAttribute("role", "status");
    expect(loading).toHaveTextContent("Loading monitor names");
    expect(screen.getByTestId("mw-mute-preview")).not.toHaveTextContent("Unknown");
  });

  it("says Unknown only after loading finished without the target", () => {
    mockUseAllMonitors.mockReturnValueOnce({ data: [], isLoading: false, error: null });
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    expect(screen.queryByTestId("mw-mute-loading")).toBeNull();
    expect(screen.getByTestId("mw-mute-preview")).toHaveTextContent("Unknown.");
  });

  it("says that services could not be read, with Retry", () => {
    mockServices = { error: new Error("Failed to fetch services"), refetch: mockRefetch };
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ serviceId: "s-1" }} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Services could not be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });

  it("does not say that a status page has no components when they could not be read", () => {
    mockPageDetail = { components: [], isLoading: false, error: new Error("500"), refetch: mockRefetch };
    render(<MaintenanceWindowDialog open onOpenChange={jest.fn()} defaults={{ monitorId: "m-1" }} />);
    fireEvent.click(screen.getByRole("switch", { name: "Show on a status page" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Status page" }));
    fireEvent.click(screen.getByRole("option", { name: "Public" }));
    expect(screen.queryByText("This status page has no components.")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Components could not be loaded.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mockRefetch).toHaveBeenCalledTimes(1);
  });
});
