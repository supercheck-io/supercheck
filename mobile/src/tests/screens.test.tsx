import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactNode } from "react";

import HomeScreen, { verdict } from "@/app/(tabs)/index";
import { alertHealth } from "@/app/(tabs)/settings";
import IncidentScreen from "@/app/incident/[id]";
import RunScreen from "@/app/run/[id]";
import { ToastProvider } from "@/components/toast";
import { startSession } from "@/lib/session";
import type { Home, IncidentDetail, Permissions, Run } from "@/lib/types";

const mockParams: { id: string } = { id: "i1" };
const mockRouter = { push: jest.fn(), replace: jest.fn(), navigate: jest.fn() };
jest.mock("expo-router", () => ({ useRouter: () => mockRouter, useLocalSearchParams: () => mockParams, useFocusEffect: jest.fn(), Stack: { Screen: () => null } }));
jest.mock("react-native-safe-area-context", () => jest.requireActual("react-native-safe-area-context/jest/mock").default);
jest.mock("expo-notifications", () => ({}));
jest.mock("expo-task-manager", () => ({ defineTask: jest.fn() }));
jest.mock("@/lib/notification-actions", () => ({ ACKNOWLEDGE: "acknowledge" }));
jest.mock("expo-haptics", () => ({ notificationAsync: async () => undefined, NotificationFeedbackType: { Success: "success" } }));

const ALL: Permissions = { updateIncidents: true, updateMonitors: true, runJobs: true, cancelRuns: true, postStatus: true };
const NONE: Permissions = { updateIncidents: false, updateMonitors: false, runJobs: false, cancelRuns: false, postStatus: false };
const now = new Date().toISOString();
const row = { id: "i1", number: 142, title: "Checkout fails", severity: "sev1", displayStatus: "triggered", acknowledgedAt: null, assigneeUserId: null, assigneeName: null, createdAt: now, resolvedAt: null } as const;
const home = (change: Partial<Home> = {}): Home => ({
  at: now,
  monitors: { counts: { down: 0, up: 3, planned: 0, paused: 0, pending: 0 }, down: [] },
  incidents: { open: [], resolved: [] },
  failedJobs: [],
  statusPages: [{ id: "page", name: "Shop status", incident: null }],
  ...change,
});
const incident = (change: Partial<IncidentDetail["incident"]> = {}, status: "up" | "down" = "down"): IncidentDetail => ({
  incident: { ...row, serviceName: null, resolutionSummary: null, rootCause: null, confidence: null, suggestedFix: null, ...change },
  trigger: { monitor: { id: "m1", name: "Orders API", type: "http_request", status, since: now, lastCheckAt: now }, failure: { at: now, location: "local", message: "HTTP 503", testTitle: null, screenshotUrl: null }, run: null },
  resources: [], timeline: [], statusPageIncidents: [], people: [{ id: "me", name: "Maya" }, { id: "sam", name: "Sam" }],
});

const fetchMock = globalThis.fetch as unknown as jest.Mock;
let answers: Record<string, unknown>;
let sent: { method: string; path: string; body: unknown }[];

function serve(can: Permissions, rest: Record<string, unknown>) {
  answers = { "/api/mobile/me": { user: { id: "me", name: "Maya", email: "" }, device: {}, projects: [{ id: "p1", name: "Storefront", organizationName: "Shop", isDefault: true, can }] }, "/api/mobile/home": home(), ...rest };
}
function show(children: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchInterval: false }, mutations: { gcTime: Infinity } } });
  return render(<QueryClientProvider client={client}><ToastProvider>{children}</ToastProvider></QueryClientProvider>);
}

beforeEach(() => {
  jest.clearAllMocks();
  mockParams.id = "i1";
  sent = [];
  startSession({ cookie: { name: "a", value: "b" }, deviceId: "d" });
  fetchMock.mockImplementation(async (url: string, options: { method: string; body?: string }) => {
    const path = url.replace("https://app.supercheck.io", "");
    if (options.method !== "GET") {
      sent.push({ method: options.method, path, body: options.body ? JSON.parse(options.body) : undefined });
      return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, runId: "r2" }) };
    }
    const body = answers[path];
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => JSON.stringify(body ?? { error: "Not found" }) };
  });
});

describe("Home", () => {
  it("leads with the worst open incident and says who has it", () => {
    expect(verdict(home({ incidents: { open: [row], resolved: [] } }), "me")).toMatchObject({ tone: "warning", title: "Checkout fails", text: "Nobody has acknowledged this yet.", incidentId: "i1" });
    const handled = { ...row, assigneeUserId: "me", assigneeName: "Maya", acknowledgedAt: now };
    expect(verdict(home({ incidents: { open: [handled], resolved: [] } }), "me").text).toBe("You are handling it.");
    expect(verdict(home({ incidents: { open: [handled], resolved: [] } }), "sam").text).toBe("Maya is handling it.");
  });

  it("only says all is well when something is watched and nothing is wrong", () => {
    const counts = { down: 0, up: 0, planned: 0, paused: 2, pending: 0 };
    expect(verdict(home(), "me").state).toBe("All clear");
    expect(verdict(home({ monitors: { counts, down: [] } }), "me").tone).toBe("warning");
    expect(verdict(home({ monitors: { counts: { ...counts, down: 1 }, down: [{ id: "m", name: "API", type: "website", since: now }] } }), "me")).toMatchObject({ tone: "failure", title: "API is down" });
    expect(verdict(home({ monitors: null }), "me").state).not.toBe("All clear");
  });

  it("offers a retry when it cannot be loaded", async () => {
    serve(ALL, {});
    fetchMock.mockRejectedValue(new TypeError("Network request failed"));
    await show(<HomeScreen />);
    expect(await screen.findByText("No connection. Check your network and try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText("All clear")).toBeNull();
  });
});

describe("Incident", () => {
  it("acknowledges first", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident() });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: "/api/sre/incidents/i1/acknowledge", body: undefined }]));
    expect(await screen.findByText("Acknowledged. Reminders stop.")).toBeTruthy();
  });

  it("offers a check while it fails, and to resolve once it passes", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident({ displayStatus: "acknowledged", acknowledgedAt: now }) });
    const view = await show(<IncidentScreen />);
    expect(await screen.findByRole("button", { name: "Check now" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
    await view.unmount();

    serve(ALL, { "/api/mobile/incidents/i1": incident({ displayStatus: "acknowledged", acknowledgedAt: now }, "up") });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Resolve" }));
    await fireEvent.press(await screen.findByRole("button", { name: "Resolve incident" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: "/api/sre/incidents/i1/resolve", body: { resolutionSummary: "Resolved from the mobile app" } }]));
  });

  it("offers nothing to someone who may only look", async () => {
    serve(NONE, { "/api/mobile/incidents/i1": incident() });
    await show(<IncidentScreen />);
    expect(await screen.findByText("Checkout fails")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Post update" })).toBeNull();
  });

  it("posts to the status page without emailing anyone unless asked", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/status-pages/page/components": { components: [{ id: "c1", name: "Checkout", status: "operational" }, { id: "c2", name: "Search", status: "operational" }] } });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
    await fireEvent.press(await screen.findByRole("checkbox", { name: "Checkout" }));
    // The first one is in the sheet, the other in the bar below.
    await fireEvent.press(screen.getAllByRole("button", { name: "Post update" })[0]!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ path: "/api/status-pages/page/incidents", body: { name: "Checkout fails", status: "investigating", impact: "critical", componentIds: ["c1"], notifySubscribers: false, sreIncidentId: "i1" } });
  });
});

describe("Run", () => {
  const run: Run = {
    id: "r1", status: "failed", trigger: "schedule", triggeredByName: null, startedAt: now, completedAt: now, durationMs: 1000, job: { id: "j1", name: "Nightly", testIds: ["t1", "t2"] }, latestRunId: null,
    reason: "1 failed", tests: { total: 2, passed: 1, failed: 1 }, performance: null, failures: [{ title: "pays by card", message: "not visible", screenshotUrl: null }],
  };

  it("shows why it failed and runs the job again with its tests", async () => {
    mockParams.id = "r1";
    serve(ALL, { "/api/mobile/runs/r1": run });
    await show(<RunScreen />);
    expect(await screen.findByText("pays by card")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Run job again" }));
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: "/run/[id]", params: { id: "r2" } }));
    expect(sent).toEqual([{ method: "POST", path: "/api/jobs/run", body: { jobId: "j1", tests: [{ id: "t1" }, { id: "t2" }], trigger: "manual" } }]);
  });

  it("asks before it cancels a running job", async () => {
    mockParams.id = "r1";
    serve(ALL, { "/api/mobile/runs/r1": { ...run, status: "running", failures: [], reason: null } });
    await show(<RunScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Cancel run" }));
    expect(sent).toEqual([]);
    // The first one is in the sheet, the other in the bar below.
    await fireEvent.press(screen.getAllByRole("button", { name: "Cancel run" })[0]!);
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: "/api/runs/r1/cancel", body: undefined }]));
  });
});

it("Settings promises to wake someone only when every part allows it", () => {
  const device = { pushEnabled: true, breakThrough: true };
  expect(alertHealth({ permission: "granted", urgent: true }, device).ok).toBe(true);
  expect(alertHealth({ permission: "granted", urgent: false }, device).ok).toBe(false);
  expect(alertHealth({ permission: "blocked", urgent: true }, device).ok).toBe(false);
  expect(alertHealth({ permission: "granted", urgent: true }, { ...device, pushEnabled: false }).ok).toBe(false);
  expect(alertHealth({ permission: "granted", urgent: true }, { ...device, breakThrough: false }).ok).toBe(false);
});
