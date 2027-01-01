import React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { MonitorCreationWizard } from "./monitor-creation-wizard";

type Channel = { id: string; name: string; type: string; config: object; isEnabled: boolean };
const EMAIL: Channel = { id: "c1", name: "Team mail", type: "email", config: {}, isEnabled: true };
const OFF: Channel = { id: "c2", name: "Old chat", type: "slack", config: {}, isEnabled: false };
const PAGED = { paged: true, target: "Shop on-call", person: "Priya Nair", policy: { id: "p", name: "Default" } };

let mockType = "website";
let mockFrom = "";
let mockSsl = false;
let mockInvalid = false;
let mockSslSaved = true;
let mockMayAdd = true;
let mockSession: { data: unknown; isPending?: boolean };
let mockLocations = [{ code: "eu" }];
let mockChannels: { providers: Channel[]; isLoading: boolean; error: Error | null; isFetching?: boolean; isFetchedAfterMount?: boolean };
let mockWho: { data?: { who: object }; isError?: boolean };
const mockAsked = jest.fn();
const mockPush = jest.fn();
let apiFails = false;

// Stand-in for the fields only: the buttons call what the real form calls.
jest.mock("./monitor-form", () => ({
  MonitorForm: ({ onSave, onCreate, onChangeAlerts, whenItFails, createDisabled, monitorType, aiEndpoint }: Record<string, never> & {
    onSave: (data: object) => void; onCreate: (data: object) => void; onChangeAlerts: (data: object) => void; whenItFails: (change: React.ReactNode) => React.ReactNode; createDisabled: boolean; monitorType: string; aiEndpoint: boolean;
  }) => {
    const formData = { type: monitorType, name: "Shop", websiteConfig_enableSslCheck: mockSsl, ...(aiEndpoint && { preset: "ai_endpoint" }) };
    const data = { formData, apiData: { type: monitorType, name: "Shop", config: monitorType === "website" ? { enableSslCheck: mockSsl && mockSslSaved } : {} } };
    return (
      <div>
        {whenItFails(<button type="button" onClick={() => onChangeAlerts(mockInvalid ? { formData } : data)}>Change</button>)}
        <button type="button" onClick={() => onSave(data)}>Next</button>
        <button type="button" disabled={createDisabled} onClick={() => onCreate(data)}>Create now</button>
      </div>
    );
  },
}));
jest.mock("./location-config-section", () => ({ LocationConfigSection: () => <p>Locations</p> }));
jest.mock("next/navigation", () => {
  const router = { push: (...args: unknown[]) => mockPush(...args), replace: jest.fn() };
  return { useRouter: () => router, useSearchParams: () => new URLSearchParams(`type=${mockType}${mockFrom}`) };
});
jest.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({ invalidateQueries: jest.fn() }) }));
jest.mock("@/hooks/use-tags", () => ({ useSaveMonitorTags: () => ({ mutateAsync: jest.fn() }) }));
jest.mock("@/hooks/use-on-call", () => ({ useWhoIsPaged: (severity: unknown) => { mockAsked(severity); return severity ? mockWho : {}; } }));
jest.mock("@/hooks/use-alerts", () => ({ useNotificationProviders: () => ({ ...mockChannels, invalidate: jest.fn() }) }));
jest.mock("@/hooks/use-project-context", () => ({ useOpenedProjectId: () => "p1", useProjectContext: () => ({ currentProject: { id: "p1", userRole: "project_editor" } }) }));
jest.mock("@/hooks/use-app-config", () => ({ useAppConfig: () => ({ maxMonitorNotificationChannels: 5, maxJobNotificationChannels: 5 }) }));
jest.mock("@/hooks/use-locations", () => ({ useAvailableLocations: () => ({ locations: mockLocations, isLoading: false }) }));
jest.mock("@/utils/auth-client", () => ({ useSession: () => mockSession }));
jest.mock("@/components/alerts/notification-provider-form", () => ({ NotificationProviderForm: () => null }));
jest.mock("@/lib/rbac/client-permissions", () => ({ ...jest.requireActual("@/lib/rbac/client-permissions"), canCreateNotifications: () => mockMayAdd }));
jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));
import { toast } from "sonner";

const fetchMock = jest.fn(async (url: string, init?: RequestInit) => {
  if (url === "/api/monitors") return { ok: !apiFails, json: async () => (apiFails ? { error: "No" } : { id: "m1" }) };
  return { ok: true, status: 200, json: async () => (init?.method === "POST" ? { id: "made" } : mockChannels.providers) };
});
const posts = (url: string) => fetchMock.mock.calls.filter(([to, init]) => to === url && init?.method === "POST").map(([, init]) => JSON.parse(init!.body as string));
const line = () => screen.findByRole("region", { name: "When it fails" });
const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }));
const createNow = async () => { await press("Create now"); await waitFor(() => expect(posts("/api/monitors")).toHaveLength(1)); return posts("/api/monitors")[0]; };

beforeEach(() => {
  jest.clearAllMocks();
  sessionStorage.clear();
  mockFrom = ""; mockType = "website"; mockSsl = false; mockInvalid = false; mockSslSaved = true; mockMayAdd = true; mockSession = { data: { user: { email: "me@example.com" } } }; apiFails = false;
  mockLocations = [{ code: "eu" }];
  mockChannels = { providers: [EMAIL, OFF], isLoading: false, error: null };
  mockWho = { data: { who: PAGED } };
  global.fetch = fetchMock as unknown as typeof fetch;
});

const TYPES = ["website", "http_request", "ping_host", "port_check", "synthetic_test", "ai_endpoint", "mcp_server", "heartbeat"];

describe.each([[1], [2]])("with %i location(s)", (count) => {
  it.each(TYPES)("a %s monitor made on the first step tells someone, opens an incident, and equals one made step by step", async (type) => {
    mockType = type;
    mockSsl = type === "website";
    mockLocations = [{ code: "eu" }, { code: "us" }].slice(0, count);
    const first = render(<MonitorCreationWizard />);
    const now = await createNow();
    expect(now.alertConfig).toMatchObject({ enabled: true, notificationProviders: ["c1"], alertOnFailure: true, alertOnRecovery: true, alertOnSslExpiration: type === "website" });
    expect(now.alertConfig.incidentEnabled).not.toBe(false);
    first.unmount();
    sessionStorage.clear();
    fetchMock.mockClear();

    render(<MonitorCreationWizard />);
    await press("Next");
    if (count === 2 && type !== "heartbeat") await press("Next: Alert Settings");
    await screen.findByText("Team mail");
    await press(type === "mcp_server" ? "Save and test" : "Create monitor");
    await waitFor(() => expect(posts("/api/monitors")).toHaveLength(1));
    expect(posts("/api/monitors")[0]).toEqual(now);
  });
});

it("makes an HTTP monitor from a link without ?type=, whatever is listed first", async () => {
  mockType = "";
  render(<MonitorCreationWizard />);
  expect((await createNow()).type).toBe("http_request");
});

it("says who is told, which incident opens and who is paged", async () => {
  render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("TellsTeam mailOpensSEV2 incidentPagesPriya Nair (Shop on-call)");
});

it("follows the alert step, and saves alerts that were switched off on purpose", async () => {
  render(<MonitorCreationWizard />);
  await press("Change");
  fireEvent.click(await screen.findByRole("switch", { name: "Enable Alerts" }));
  await press("Back");
  expect(await line()).toHaveTextContent("Nobody is told");
  expect(within(await line()).queryByText(/incident/)).toBeNull();
  expect((await createNow()).alertConfig).toMatchObject({ enabled: false });
  expect(posts("/api/monitors")[0].alertConfig.incidentEnabled).not.toBe(true);
});

it("still names the incident of a heartbeat whose alerts are off", async () => {
  mockType = "heartbeat";
  render(<MonitorCreationWizard />);
  await press("Change");
  fireEvent.click(await screen.findByRole("switch", { name: "Enable Alerts" }));
  await press("Back");
  expect(await line()).toHaveTextContent("No channel: failure alerts are offOpensSEV2 incident");
});

it("opens the alerts from an unfinished form, and creates nothing from it", async () => {
  mockInvalid = true;
  render(<MonitorCreationWizard />);
  await press("Change");
  await screen.findByText("Team mail");
  await press("Create monitor");
  expect(toast.error).toHaveBeenCalledWith("Fill in the monitor details first");
  expect(await line()).toBeInTheDocument();
  expect(posts("/api/monitors")).toEqual([]);
});

describe("a project without a channel", () => {
  beforeEach(() => { mockChannels = { providers: [], isLoading: false, error: null }; });

  it("offers the person's own address and makes the channel only when saving", async () => {
    render(<MonitorCreationWizard />);
    expect(await line()).toHaveTextContent("Tellsme@example.com");
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await createNow()).alertConfig.notificationProviders).toEqual(["made"]);
    expect(posts("/api/notification-providers")).toEqual([expect.objectContaining({ type: "email", config: expect.objectContaining({ emails: "me@example.com" }) })]);
  });

  it("makes none when only the failure alerts are off, as the line does not name it then", async () => {
    sessionStorage.setItem("monitor-draft-alert:p1:website", JSON.stringify({ enabled: true, notificationProviders: [], alertOnFailure: false, alertOnRecovery: true, failureThreshold: 2, recoveryThreshold: 1, edited: true }));
    render(<MonitorCreationWizard />);
    expect(await line()).not.toHaveTextContent("me@example.com");
    await press("Create now");
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(posts("/api/notification-providers")).toEqual([]);
  });

  it("makes none when alerts were switched off", async () => {
    render(<MonitorCreationWizard />);
    await press("Change");
    fireEvent.click(await screen.findByRole("switch", { name: "Enable Alerts" }));
    await press("Back");
    await createNow();
    expect(posts("/api/notification-providers")).toEqual([]);
  });

  it("gives someone who may not add one the incident only, and says so", async () => {
    // No role of today may create a monitor but not a channel; this holds if one comes.
    mockMayAdd = false;
    render(<MonitorCreationWizard />);
    expect(await line()).toHaveTextContent("No channel yet. An admin can add oneOpensSEV2 incident");
    expect((await createNow()).alertConfig).toMatchObject({ enabled: true, notificationProviders: [] });
    expect(posts("/api/notification-providers")).toEqual([]);
  });
});

it("leaves out who is paged when the plan has no on-call", async () => {
  mockWho = { data: { who: { paged: false, reason: "not_in_plan" } } };
  render(<MonitorCreationWizard />);
  expect(within(await line()).queryByText("Pages")).toBeNull();
});

it.each([
  [{}, "PagesChecking..."],
  [{ isError: true }, "PagesCould not check"],
  [{ data: { who: { paged: false, reason: "no_policy" } } }, "PagesNobody: no escalation policy"],
  [{ data: { who: { paged: false, reason: "severity_not_paged" } } }, "PagesNobody for SEV2"],
  [{ data: { who: { paged: false, reason: "nobody_reachable" } } }, "PagesNobody can be reached, so only project admins"],
])("says %j as %s", async (who, text) => {
  mockWho = who;
  render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent(text);
});

it.each([[{ isLoading: true, error: null }, "Checking..."], [{ isLoading: false, error: new Error("x") }, "Could not load your channels"]])("does not save before the channels are known: %j", async (state, text) => {
  mockChannels = { providers: [], ...state };
  render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent(text);
  expect(screen.getByRole("button", { name: "Create now" })).toBeDisabled();
});

it("creates one monitor for two quick clicks, and can try again after a failure", async () => {
  apiFails = true;
  render(<MonitorCreationWizard />);
  const button = await screen.findByRole("button", { name: "Create now" });
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Failed to create monitor", { description: "No" }));
  expect(posts("/api/monitors")).toHaveLength(1);
  apiFails = false;
  fireEvent.click(button);
  await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/monitors/m1"));
});

it("waits for the person's address before it saves without a channel", async () => {
  mockChannels = { providers: [], isLoading: false, error: null };
  mockSession = { data: null, isPending: true };
  render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Checking...");
  expect(screen.getByRole("button", { name: "Create now" })).toBeDisabled();
});

it("does not save without channels from the last step when the list could not be read", async () => {
  mockChannels = { providers: [], isLoading: false, error: new Error("x") };
  render(<MonitorCreationWizard />);
  await press("Next");
  expect(await screen.findByText(/Could not load your channels. Reload/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create monitor" })).toBeDisabled();
  expect(screen.queryByRole("switch", { name: "Enable Alerts" })).toBeNull();
});

it("waits for the running fetch before it names an email for a project without a channel", async () => {
  mockChannels = { providers: [], isLoading: false, error: null, isFetching: true, isFetchedAfterMount: false };
  const view = render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Checking...");
  expect(screen.queryByText("me@example.com")).toBeNull();
  expect(screen.getByRole("button", { name: "Create now" })).toBeDisabled();
  mockChannels = { providers: [EMAIL], isLoading: false, error: null, isFetching: false, isFetchedAfterMount: true };
  view.rerender(<MonitorCreationWizard />);
  expect((await createNow()).alertConfig.notificationProviders).toEqual([EMAIL.id]);
  expect(posts("/api/notification-providers")).toHaveLength(0);
});

it("keeps the alert settings open while the list is read again after a channel was added there", async () => {
  mockChannels = { providers: [], isLoading: false, error: null, isFetching: false, isFetchedAfterMount: true };
  const view = render(<MonitorCreationWizard />);
  await press("Change");
  expect(await screen.findByRole("switch", { name: "Enable Alerts" })).toBeInTheDocument();
  mockChannels = { ...mockChannels, isFetching: true };
  view.rerender(<MonitorCreationWizard />);
  expect(screen.getByRole("switch", { name: "Enable Alerts" })).toBeInTheDocument();
});

it("offers no alert settings to edit before the channels are known", async () => {
  mockChannels = { providers: [], isLoading: true, error: null };
  render(<MonitorCreationWizard />);
  await press("Change");
  expect(await screen.findByText("Loading your channels...")).toBeInTheDocument();
  expect(screen.queryByRole("switch", { name: "Enable Alerts" })).toBeNull();
});

it("starts on although the form before stored its switched-off default, and keeps a choice made since", async () => {
  sessionStorage.setItem("monitor-draft-alert:p1:website", JSON.stringify({ enabled: false, notificationProviders: [], alertOnFailure: true, alertOnRecovery: true, alertOnSslExpiration: false, failureThreshold: 2, recoveryThreshold: 1 }));
  const first = render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Team mail");
  first.unmount();
  sessionStorage.setItem("monitor-draft-alert:p1:website", JSON.stringify({ enabled: false, notificationProviders: [], edited: true }));
  render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Nobody is told");
  expect((await createNow()).alertConfig).not.toHaveProperty("edited");
});

it("sets no certificate alert when the target turned the SSL check off", async () => {
  mockSsl = true; mockSslSaved = false;
  render(<MonitorCreationWizard />);
  // The alert step must agree, or the two undo each other for ever.
  await press("Next");
  await screen.findByText("Team mail");
  await press("Create monitor");
  await waitFor(() => expect(posts("/api/monitors")).toHaveLength(1));
  expect(posts("/api/monitors")[0].alertConfig.alertOnSslExpiration).toBe(false);
});

it.each([{ notificationProviders: ["c1"] }, { notificationProviders: [], runbookUrl: "https://example.com" }, { notificationProviders: [], failureThreshold: 4 }])("keeps an alerts-off draft from before that someone had changed: %j", async (changed) => {
  sessionStorage.setItem("monitor-draft-alert:p1:website", JSON.stringify({ enabled: false, alertOnFailure: true, alertOnRecovery: true, ...changed }));
  render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Nobody is told");
});

it("leaves out a location of the draft that is gone", async () => {
  mockLocations = [{ code: "eu" }, { code: "us" }];
  sessionStorage.setItem("monitor-draft-location:p1", JSON.stringify({ enabled: true, locations: ["gone", "us"], threshold: 50, strategy: "majority" }));
  sessionStorage.setItem("monitor-draft-data:p1", JSON.stringify({ type: "website" }));
  render(<MonitorCreationWizard />);
  // Straight to the alerts, whose button saves too.
  await press("Change");
  await screen.findByText("Team mail");
  await press("Create monitor");
  await waitFor(() => expect(posts("/api/monitors")).toHaveLength(1));
  expect(posts("/api/monitors")[0].config.locationConfig.locations).toEqual(["us"]);
});

it("does not bring the created monitor back as a draft", async () => {
  render(<MonitorCreationWizard />);
  await createNow();
  await waitFor(() => expect(mockPush).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(Object.keys(sessionStorage)).toEqual([]);
});

it("does not give a monitor made from a test the alert choice of a dropped draft", async () => {
  mockType = "synthetic_test";
  mockFrom = "&fromTest=t2";
  sessionStorage.setItem("monitor-draft-data:p1", JSON.stringify({ type: "synthetic_test", fromTest: "t1" }));
  sessionStorage.setItem("monitor-draft-alert:p1:synthetic_test", JSON.stringify({ enabled: false, edited: true }));
  render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Team mail");
});

it("starts over when browser history leads to another handed-over test", async () => {
  mockType = "synthetic_test";
  mockFrom = "&fromTest=t1";
  sessionStorage.setItem("monitor-draft-data:p1", JSON.stringify({ type: "synthetic_test", fromTest: "t1" }));
  sessionStorage.setItem("monitor-draft-alert:p1:synthetic_test", JSON.stringify({ enabled: false, edited: true }));
  const view = render(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Failure alerts are off");
  mockFrom = "&fromTest=t2";
  view.rerender(<MonitorCreationWizard />);
  expect(await line()).toHaveTextContent("Team mail");
});
