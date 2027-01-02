import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react-native";
import { useEffect, type ReactElement, type ReactNode } from "react";
import { AppState, Dimensions, Linking, Platform, StyleSheet } from "react-native";

import IncidentsScreen from "@/app/(tabs)/incidents";
import RunsScreen from "@/app/runs";
import HomeScreen from "@/app/(tabs)/index";
import OnCallScreen from "@/app/(tabs)/on-call";
import ScheduleScreen from "@/app/schedule/[id]";
import IncidentScreen from "@/app/incident/[id]";
import * as WebBrowser from "expo-web-browser";
import SettingsScreen from "@/app/settings";
import { redirectSystemPath } from "@/app/+native-intent";
import AlertsScreen from "@/app/alerts";
import AllowAlertsScreen from "@/app/allow-alerts";
import MonitorsScreen from "@/app/(tabs)/monitors";
import MonitorScreen from "@/app/monitor/[id]";
import OpenLinkScreen from "@/app/open/[kind]/[id]";
import RunScreen from "@/app/run/[id]";
import { ErrorScreen } from "@/components/error-screen";
import { stepTime } from "@/components/quiet-hours-sheet";
import { pagingText } from "@/components/report-incident";
import { IncidentRow } from "@/components/rows";
import { ToastProvider } from "@/components/toast";
import { api } from "@/lib/api";
import { takeLink } from "@/lib/links";
import { alertHealth } from "@/lib/phone";
import { createQueryClient } from "@/lib/query-client";
import { endSession, getPreferences, getSession, setPreferences, startSession } from "@/lib/session";
import { sentence } from "../../../app/src/lib/command-center/format";
import { topLine } from "../../../app/src/lib/command-center/top-line";
import { failedJob, input, LINES, worst } from "@/tests/top-lines";
import { shiftTime } from "@/lib/format";
import type { Home, IncidentDetail, OnCall, Permissions, Paging, Run, ScheduleDetail } from "@/lib/types";

const mockParams: { id: string; projectId?: string; kind?: string; state?: string; tap?: string } = { id: "i1" };
const mockRouter = { push: jest.fn(), replace: jest.fn(), navigate: jest.fn(), dismissTo: jest.fn() };
jest.mock("expo-router", () => ({ useRouter: () => mockRouter, useIsFocused: () => true, useLocalSearchParams: () => mockParams, useFocusEffect: (effect: () => void) => mockUseEffect(effect, [effect]), Stack: { Screen: ({ options }: { options?: { headerRight?: () => ReactNode } }) => ((mockHeaderRight = options?.headerRight), null) } }));
jest.mock("react-native-safe-area-context", () => jest.requireActual("react-native-safe-area-context/jest/mock").default);
const mockUseEffect = useEffect;
const mockPermission = jest.fn();
const mockCategory = jest.fn();
const mockChannel = jest.fn();
jest.mock("expo-notifications", () => ({
  getPermissionsAsync: () => mockPermission(),
  requestPermissionsAsync: () => mockPermission(),
  setNotificationHandler: jest.fn(),
  setNotificationCategoryAsync: (...args: unknown[]) => mockCategory(...args),
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  AndroidImportance: { HIGH: 4 },
  getNotificationChannelAsync: async (id: string) => mockChannel(id),
}));
jest.mock("expo-network", () => ({ addNetworkStateListener: () => ({ remove: jest.fn() }) }));
jest.mock("expo-local-authentication", () => ({ isEnrolledAsync: async () => false, hasHardwareAsync: async () => false, supportedAuthenticationTypesAsync: async () => [] }));
jest.mock("@/lib/notification-actions", () => ({ ACKNOWLEDGE: "acknowledge" }));
jest.mock("expo-web-browser", () => ({ openBrowserAsync: jest.fn(async () => ({})), openAuthSessionAsync: jest.fn() }));
let mockUuids = 0;
jest.mock("expo-crypto", () => ({ randomUUID: () => `uuid-${++mockUuids}` }));
jest.mock("expo-haptics", () => ({ notificationAsync: async () => undefined, NotificationFeedbackType: { Success: "success" } }));

const ALL: Permissions = { createIncidents: true, updateIncidents: true, investigate: true, updateMonitors: true, runJobs: true, cancelRuns: true, postStatus: true };
const NONE: Permissions = { createIncidents: false, updateIncidents: false, investigate: false, updateMonitors: false, runJobs: false, cancelRuns: false, postStatus: false };
const now = new Date().toISOString();
const row = { id: "i1", number: 142, title: "Checkout fails", severity: "sev1", displayStatus: "triggered", acknowledgedAt: null, assigneeUserId: null, assigneeName: null, createdAt: now, resolvedAt: null } as const;
const home = (change: Partial<Home> = {}): Home => ({
  at: now,
  line: LINES.clear,
  monitors: { counts: { down: 0, up: 3, planned: 0, paused: 0, pending: 0 }, down: [] },
  incidents: { open: [], resolved: [] },
  failedJobs: [],
  statusPages: [{ id: "page", name: "Shop status", incident: null }],
  ...change,
});
const incident = (change: Partial<IncidentDetail["incident"]> = {}, status: "up" | "down" = "down"): IncidentDetail => ({
  incident: { ...row, serviceName: null, resolutionSummary: null, rootCause: null, confidence: null, suggestedFix: null, ...change },
  investigation: null,
  trigger: { monitor: { id: "m1", name: "Orders API", type: "http_request", status, since: now, lastCheckAt: now }, failure: { at: now, location: "local", message: "HTTP 503", testTitle: null, screenshotUrl: null }, run: null },
  resources: [], timeline: [], statusPageIncidents: [], people: [{ id: "me", name: "Maya" }, { id: "sam", name: "Sam" }],
});

const fetchMock = globalThis.fetch as unknown as jest.Mock;
let answers: Record<string, unknown>;
let sent: { method: string; path: string; body: unknown }[];
let mockResult: Record<string, unknown>;
let mockHeaderRight: (() => ReactNode) | undefined;

function serve(can: Permissions, rest: Record<string, unknown>) {
  answers = { "/api/mobile/me": { user: { id: "me", name: "Maya", email: "" }, device: { pushEnabled: true, breakThrough: true, quietHours: true, quietStart: 1320, quietEnd: 420, projectLevels: {} }, projects: [{ id: "p1", name: "Storefront", organizationName: "Shop", isDefault: true, can }] }, "/api/mobile/home": home(), "/api/mobile/on-call": { waiting: [], schedules: [] }, "/api/on-call/schedules": { schedules: [] }, ...rest };
}
let client: QueryClient;
function show(children: ReactNode) {
  client = createQueryClient({ queries: { retry: false, gcTime: Infinity, refetchInterval: false }, mutations: { gcTime: 0, networkMode: "always" } });
  return render(<QueryClientProvider client={client}><ToastProvider>{children}</ToastProvider></QueryClientProvider>);
}

/** From now on a change arrives (`arrives` says what it does) but its answer is lost. What is read after it: answers, hangs or fails. */
function loseAnswers(arrives: () => void = () => undefined) {
  const before = fetchMock.getMockImplementation()!;
  const net: { reads: "answer" | "hang" | "fail"; lost: boolean | "gateway" } = { reads: "answer", lost: true };
  let posted = false;
  fetchMock.mockImplementation(async (url: string, options: { method: string; body?: string }) => {
    if (options.method !== "GET") {
      const answer = await before(url, options);
      posted = true;
      arrives();
      if (net.lost === "gateway") return { ok: false, status: 502, text: async () => "<html>Bad gateway</html>" };
      if (net.lost) throw new TypeError("Network request failed");
      return answer;
    }
    if (posted && net.reads === "hang") return new Promise(() => undefined);
    if (posted && net.reads === "fail") throw new TypeError("Network request failed");
    return before(url, options);
  });
  return net;
}

/** The menu button lives in the native header, which the tests do not draw. */
const openMenu = async () => act(async () => (mockHeaderRight!() as ReactElement<{ onPress: () => void }>).props.onPress());

beforeEach(() => {
  jest.clearAllMocks();
  mockPermission.mockResolvedValue({ granted: true, canAskAgain: true });
  mockParams.id = "i1";
  delete mockParams.projectId;
  delete mockParams.state;
  delete mockParams.tap;
  sent = [];
  mockResult = { success: true, runId: "r2", device: { pushEnabled: true, timezone: "UTC" } };
  mockHeaderRight = undefined;
  startSession({ cookie: { name: "a", value: "b" }, deviceId: "d" });
  fetchMock.mockImplementation(async (url: string, options: { method: string; body?: string }) => {
    const path = url.replace("https://app.supercheck.io", "");
    if (options.method !== "GET") {
      sent.push({ method: options.method, path, body: options.body ? JSON.parse(options.body) : undefined });
      return { ok: true, status: 200, text: async () => JSON.stringify(mockResult) };
    }
    const body = answers[path] ?? Object.entries(answers).find(([key]) => key.endsWith("*") && path.startsWith(key.slice(0, -1)))?.[1];
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => JSON.stringify(body ?? { error: "Not found" }) };
  });
});

it.each([IncidentsScreen, RunsScreen])("hides previous project rows while switching in %p", async (Tab) => {
  const projects = ["p1", "p2"].map(id => ({ id, can: ALL }));
  serve(ALL, {
    "/api/mobile/me": { projects, user: { id: "me" } },
    "/api/sre/incidents?status=open": { incidents: [{ ...row, incidentNumber: 142, statusLabel: "Triggered" }], truncated: true },
    "/api/runs?page=1&limit=30": { data: [{ id: "r", jobName: row.title, status: "failed", startedAt: now }], pagination: { hasNextPage: false } },
  });
  setPreferences({ projectId: "p1" });
  await show(<Tab />);
  expect(await screen.findByText(row.title)).toBeTruthy();
  let respond!: () => void;
  const pending = new Promise<void>(resolve => { respond = resolve; });
  fetchMock.mockImplementation(async () => {
    await pending;
    return { ok: true, status: 200, text: async () => JSON.stringify({ incidents: [], data: [], pagination: { hasNextPage: false } }) };
  });
  await act(async () => setPreferences({ projectId: "p2" }));
  expect(screen.queryByText(row.title)).toBeNull();
  await act(async () => respond());
  expect(screen.queryByText(/500 most recently updated/)).toBeNull();
});

// Old rows under a newly chosen filter say something that is not true.
it("shows no rows of the last filter while the next one loads", async () => {
  serve(ALL, {
    "/api/runs?page=1&limit=30": { data: [{ id: "r", jobName: "Nightly", status: "passed", startedAt: now }], pagination: { hasNextPage: false } },
    "/api/runs?page=1&limit=30&status=failed": { data: [], pagination: { hasNextPage: false } },
  });
  await show(<RunsScreen />);
  expect(await screen.findByText("Nightly")).toBeTruthy();
  const answer = fetchMock.getMockImplementation()!;
  let respond!: () => void;
  const pending = new Promise<void>((resolve) => { respond = resolve; });
  fetchMock.mockImplementation(async (...args: unknown[]) => { await pending; return answer(...args); });
  await fireEvent.press(screen.getByRole("radio", { name: "Failed" }));
  expect(screen.queryByText("Nightly")).toBeNull();
  await act(async () => respond());
});

it.each([IncidentsScreen, MonitorsScreen])("does not load forever without a project, or when the projects cannot be read, in %p", async (Tab) => {
  serve(ALL, { "/api/mobile/me": { user: { id: "me" }, projects: [] } });
  const view = await show(<Tab />);
  expect(await screen.findByText("No project yet")).toBeTruthy();
  await view.unmount();
  fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => "{}" });
  await show(<Tab />);
  expect(await screen.findByText("This could not be loaded")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
});

it("lets the age of an open incident move on while the list stays the same", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] });
  try {
    serve(ALL, { "/api/sre/incidents?status=open": { incidents: [{ ...row, createdAt: new Date().toISOString(), incidentNumber: 142, statusLabel: "Triggered" }] } });
    await show(<IncidentsScreen />);
    expect(await screen.findByText(/SEV1, \d+ sec/)).toBeTruthy();
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    await act(async () => { await jest.advanceTimersByTimeAsync(4 * 60_000); });
    expect(screen.getByText(/SEV1, 4 min/)).toBeTruthy();
  } finally {
    jest.useRealTimers();
  }
});

it("explains the incident limit only when truncated", async () => {
  serve(ALL, { "/api/sre/incidents?status=open": { incidents: [{ ...row, incidentNumber: 142, statusLabel: "Triggered" }], truncated: true } });
  await show(<IncidentsScreen />);
  expect(await screen.findByText(/500 most recently updated/)).toBeTruthy();
});

describe("Declare incident", () => {
  const projects = (first: Permissions, second: Permissions) => ({ user: { id: "me", name: "Maya", email: "" }, device: {}, projects: [{ id: "p1", name: "Storefront", organizationName: "Shop", isDefault: true, can: first }, { id: "p2", name: "Billing", organizationName: "Shop", isDefault: false, can: second }] });
  const list = { "/api/sre/incidents?status=open": { incidents: [] } };
  const whoIs = "/api/on-call/who-is-paged?severity=";
  const nobody = { who: { paged: false, reason: "no_policy" } };
  const openForm = async () => fireEvent.press(await screen.findByRole("button", { name: "Declare incident" }));
  /** The one in the sheet; the other opens the sheet. */
  const sendForm = async () => fireEvent.press(screen.getAllByRole("button", { name: "Declare incident" }).at(-1)!);
  const answerPosts = (answer: () => Promise<unknown>) => {
    const others = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: { method: string; headers: Record<string, string>; body?: string }) => {
      if (options.method === "GET") return others(url, options);
      sent.push({ method: options.method, path: options.headers["x-project-id"]!, body: JSON.parse(options.body!) });
      return answer();
    });
  };
  const opened = (id: string, existing?: true) => async () => ({ ok: true, status: 201, text: async () => JSON.stringify({ success: true, incident: { id, incidentNumber: 7 }, existing }) });

  beforeEach(() => setPreferences({ projectId: "p1" }));

  it("is not offered to someone who may only look, nor by a server that does not know it", async () => {
    for (const can of [NONE, { ...ALL, createIncidents: undefined }]) {
      serve(can, list);
      const view = await show(<IncidentsScreen />);
      expect(await screen.findByText("No open incidents")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Declare incident" })).toBeNull();
      await view.unmount();
    }
  });

  it("offers only the projects where the person may, also when the one on screen is not among them", async () => {
    serve(ALL, { ...list, "/api/mobile/me": projects(NONE, ALL), [`${whoIs}*`]: nobody });
    await show(<IncidentsScreen />);
    await openForm();
    // Never picked for them: it is not the project they were looking at.
    expect(await screen.findByText("Choose a project to see who is paged.")).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("Title"), "Cards refused");
    await sendForm();
    expect(sent).toEqual([]);
    await fireEvent.press(screen.getByRole("button", { name: "Project, Choose a project" }));
    expect(screen.queryByRole("button", { name: /^Storefront/ })).toBeNull();
    await fireEvent.press(await screen.findByRole("button", { name: "Billing, Shop" }));
    expect(await screen.findByText("Nobody is paged. No escalation policy covers this.")).toBeTruthy();
  });

  it("says who is paged for the choices, sends them, and opens the incident in its project", async () => {
    serve(ALL, {
      ...list, "/api/mobile/me": projects(ALL, ALL), "/api/sre/services": { services: [{ id: "s1", name: "Checkout" }] },
      [`${whoIs}sev3`]: { who: { paged: false, reason: "severity_not_paged", policy: { name: "Default" } } },
      [`${whoIs}sev1`]: { who: { paged: true, target: "Payments", person: "Sam" } },
      [`${whoIs}sev1&serviceId=s1`]: { who: { paged: true, target: "ops" } },
    });
    answerPosts(opened("i7"));
    await show(<IncidentsScreen />);
    await openForm();
    expect(await screen.findByText("Nobody is paged for SEV3 incidents in this project.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("radio", { name: "Critical" }));
    expect(await screen.findByText("Pages first: Sam, on call for Payments.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: /^Service/ }));
    await fireEvent.press(await screen.findByRole("button", { name: "Checkout" }));
    expect(await screen.findByText("Pages first: ops.")).toBeTruthy();
    // A service belongs to one project, so another project starts without one.
    await fireEvent.press(screen.getByRole("button", { name: /^Project/ }));
    await fireEvent.press(await screen.findByRole("button", { name: "Billing, Shop" }));
    expect(screen.getByRole("button", { name: "Service (optional), None" })).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: /^Service/ }));
    await fireEvent.press(await screen.findByRole("button", { name: "Checkout" }));
    await fireEvent.changeText(screen.getByLabelText("Title"), " Cards refused ");
    await fireEvent.changeText(screen.getByLabelText("Note (optional)"), "Since noon");
    await sendForm();
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith({ pathname: "/incident/[id]", params: { id: "i7" } }));
    expect(sent).toEqual([{ method: "POST", path: "p2", body: { requestId: expect.stringMatching(/^uuid-/), title: "Cards refused", severity: "sev1", primaryServiceId: "s1", summary: "Since noon" } }]);
    expect(getPreferences().projectId).toBe("p2");
    expect(await screen.findByText("Incident #7 opened")).toBeTruthy();
    expect(screen.queryByLabelText("Title")).toBeNull();
  });

  it("keeps the text after a lost connection, also when closed, and tries again with the same id", async () => {
    serve(ALL, { ...list, [`${whoIs}*`]: nobody });
    let answer: () => Promise<unknown> = async () => { throw new TypeError("Network request failed"); };
    answerPosts(() => answer());
    await show(<IncidentsScreen />);
    await openForm();
    expect(await screen.findByText("Nobody is paged. No escalation policy covers this.")).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("Title"), "Cards refused");
    await fireEvent.changeText(screen.getByLabelText("Note (optional)"), "Since noon");
    await sendForm();
    expect(await screen.findByText(/^No connection.*What you wrote is kept.*does not open a second incident\. You can change it once it is sent\.$/)).toBeTruthy();
    await fireEvent.press(screen.getByLabelText("Close", { includeHiddenElements: true }));
    expect(screen.queryByLabelText("Title")).toBeNull();
    await openForm();
    expect(screen.getByLabelText("Title").props.value).toBe("Cards refused");
    expect(screen.getByLabelText("Note (optional)").props.value).toBe("Since noon");
    // A change now would be lost when the first try did arrive.
    expect(screen.getByLabelText("Title").props.editable).toBe(false);
    await fireEvent.press(screen.getByRole("radio", { name: "Critical" }));
    answer = opened("i7", true);
    await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Already reported as #7")).toBeTruthy();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);

    // The next report is a new one.
    await openForm();
    expect(screen.getByLabelText("Title").props.value).toBe("");
    await fireEvent.changeText(screen.getByLabelText("Title"), "Search is slow");
    await sendForm();
    await waitFor(() => expect(sent).toHaveLength(3));
    expect((sent[2]!.body as { requestId: string }).requestId).not.toBe((sent[0]!.body as { requestId: string }).requestId);
  });

  it("stays open while it sends, and shows why the server refused", async () => {
    serve(ALL, { ...list, [`${whoIs}*`]: nobody });
    let respond!: (answer: unknown) => void;
    answerPosts(() => new Promise((resolve) => { respond = resolve; }));
    await show(<IncidentsScreen />);
    await openForm();
    await fireEvent.changeText(screen.getByLabelText("Title"), "Cards refused");
    await sendForm();
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" }).props.accessibilityState).toMatchObject({ disabled: true }));
    await fireEvent.press(screen.getByLabelText("Close", { includeHiddenElements: true }));
    await fireEvent.press(screen.getByRole("radio", { name: "Critical" }));
    await fireEvent.press(screen.getByRole("button", { name: /^Service/ }));
    expect(screen.getByLabelText("Title").props.value).toBe("Cards refused");
    expect(screen.getByRole("radio", { name: "Medium" }).props.accessibilityState).toEqual({ checked: true });
    await act(async () => respond({ ok: false, status: 429, text: async () => JSON.stringify({ error: "Too many incidents declared. Try again shortly." }) }));
    expect(await screen.findByText("Too many incidents declared. Try again shortly.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    await openForm();
    expect(screen.getByLabelText("Title").props.value).toBe("");
    expect(screen.queryByText(/Too many/)).toBeNull();
  });

  it("can be sent when neither the paged person nor the services can be loaded", async () => {
    serve(ALL, list);
    answerPosts(opened("i7"));
    await show(<IncidentsScreen />);
    await openForm();
    expect(await screen.findByText("Could not check who is paged. You can still declare it.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: /^Service/ }));
    expect(await screen.findByText("The services could not be loaded. You can declare it without one.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Back" }));
    await fireEvent.changeText(screen.getByLabelText("Title"), "Cards refused");
    await sendForm();
    await waitFor(() => expect(sent[0]?.body).toMatchObject({ severity: "sev3", primaryServiceId: null, summary: null }));
  });

  it("says when no step reaches anyone, and lets long lists be searched", async () => {
    expect(pagingText({ paged: false, reason: "not_in_plan" }, "sev1")).toBe("Nobody is paged. On-call is not in your plan.");
    expect(pagingText({ paged: false, reason: "nobody_reachable", policy: { name: "Nights" } }, "sev1")).toBe("No step of Nights reaches anyone, so the project admins are told instead.");
    serve(ALL, { ...list, [`${whoIs}*`]: nobody, "/api/sre/services": { services: Array.from({ length: 12 }, (_, n) => ({ id: `s${n}`, name: `Service ${n}` })) } });
    await show(<IncidentsScreen />);
    await openForm();
    await fireEvent.press(await screen.findByRole("button", { name: /^Service \(/ }));
    await fireEvent.changeText(await screen.findByLabelText("Search"), "11");
    expect(screen.getByRole("button", { name: "Service 11" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Service 1" })).toBeNull();
    await fireEvent.changeText(screen.getByLabelText("Search"), "zzz");
    expect(screen.getByText("Nothing found.")).toBeTruthy();
  });
});

describe("Home", () => {
  const show_ = async (change: Partial<Home>, rest: Record<string, unknown> = {}, can = ALL) => {
    serve(can, { "/api/mobile/home": home(change), ...rest });
    return show(<HomeScreen />);
  };

  it("links a post to the incident it was started for, also when another one becomes the first", async () => {
    const other = { ...row, id: "i2", number: 143, title: "Search fails" };
    await show_({ incidents: { open: [row], resolved: [] } }, { "/api/status-pages/page/components": { components: [{ id: "c1", name: "Checkout", status: "operational" }] } });
    await fireEvent.press(await screen.findByRole("button", { name: /^No incident posted/ }));
    expect(await screen.findByDisplayValue("Checkout fails")).toBeTruthy();
    answers["/api/mobile/home"] = home({ incidents: { open: [other, row], resolved: [] } });
    await act(() => client.invalidateQueries());
    expect(await screen.findByText("Search fails")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Post update" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.body).toMatchObject({ name: "Checkout fails", sreIncidentId: "i1" });
  });

  it("follows the step of the public post while its sheet is open", async () => {
    const at = (status: "investigating" | "monitoring") => ({ statusPages: [{ id: "page", name: "Shop status", incident: { id: "p1", name: "Checkout outage", status } }] });
    await show_(at("investigating"));
    await fireEvent.press(await screen.findByRole("button", { name: /^Checkout outage/ }));
    answers["/api/mobile/home"] = home(at("monitoring"));
    await act(() => client.invalidateQueries());
    expect(await screen.findByDisplayValue(/^A fix is in place/)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Post update" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ path: "/api/status-pages/page/incidents/p1/updates?expectedStatus=monitoring", body: { status: "monitoring" } });
  });

  it("still updates the post it was opened for when a newer one takes its place", async () => {
    const at = (id: string, name: string) => ({ statusPages: [{ id: "page", name: "Shop status", incident: { id, name, status: "investigating" as const } }] });
    await show_(at("p1", "Checkout outage"));
    await fireEvent.press(await screen.findByRole("button", { name: /^Checkout outage/ }));
    answers["/api/mobile/home"] = home(at("p2", "Search outage"));
    await act(() => client.invalidateQueries());
    expect(await screen.findByText(/^Search outage/)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Post update" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.path).toBe("/api/status-pages/page/incidents/p1/updates?expectedStatus=investigating");
  });

  it("stops when the server says the post it was opened for moved on and a newer one is in its place", async () => {
    const at = (id: string, name: string) => ({ statusPages: [{ id: "page", name: "Shop status", incident: { id, name, status: "investigating" as const } }] });
    await show_(at("p1", "Checkout outage"));
    await fireEvent.press(await screen.findByRole("button", { name: /^Checkout outage/ }));
    answers["/api/mobile/home"] = home(at("p2", "Search outage"));
    await act(() => client.invalidateQueries());
    const others = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: { method: string }) => {
      const answer = await others(url, options);
      return options.method === "POST" ? { ok: false, status: 409, text: async () => JSON.stringify({ error: "The public incident changed" }) } : answer;
    });
    await fireEvent.press(screen.getByRole("button", { name: "Post update" }));
    expect(await screen.findByText("Someone else resolved or changed this post. Your text was not sent.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Post update" }));
    expect(sent).toHaveLength(1);
  });

  it("looks up the project of a waiting incident that this phone does not know yet", async () => {
    await show_({}, { "/api/mobile/on-call": { waiting: ["p2", "p1"].map((id) => ({ id: `in-${id}`, number: 9, title: `Failing ${id}`, severity: "sev1", project: { id, name: id } })), schedules: [] } });
    await fireEvent.press(await screen.findByRole("button", { name: /Failing p2/ }));
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: "/open/[kind]/[id]", params: { kind: "incident", id: "in-p2", projectId: "p2" } });
    await fireEvent.press(screen.getByRole("button", { name: /Failing p1/ }));
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: "/incident/[id]", params: { id: "in-p1" } });
  });

  it.each(Object.entries(LINES))("says the web's sentence for %s", async (_kind, line) => {
    await show_({ line });
    const words = (text: typeof line.title) => sentence(text, Date.parse(now));
    // With a next step to take as well, the title is what opens the incident.
    const opens = line.actions.length > 1 && line.actions.some(({ type }) => type === "open_incident");
    expect(await screen.findByRole(opens ? "button" : "header", { name: opens ? `Open ${words(line.title)}` : words(line.title) })).toBeTruthy();
    expect(screen.getByText(words(line.state))).toBeTruthy();
    expect(screen.getByText(words(line.text))).toBeTruthy();
  });

  it("shows who was paged and who is next, and acknowledges the opening it showed", async () => {
    const open = [{ ...row, openingAt: "2026-01-01T10:00:00.000Z" }];
    await show_({ line: LINES.incident, incidents: { open, resolved: [] } }, {
      "/api/mobile/on-call": { waiting: [{ id: row.id, runId: "run9", number: row.number, title: row.title, severity: row.severity, project: { id: "p1", name: "Storefront" } }], schedules: [] },
      "/api/sre/incidents/i1/acknowledge?opening=2026-01-01T10%3A00%3A00.000Z": {},
    });
    expect(await screen.findByLabelText("You, Paged just now")).toBeTruthy();
    expect(screen.getByLabelText("Sam, Next, in 1 minute")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Open / })).toBeTruthy();
    expect(screen.queryByText("Also open")).toBeNull();
    expect(screen.queryByText("Waiting for you: Checkout fails")).toBeNull();
    // The answer after it no longer offers the button, and the confirmation still comes.
    answers["/api/mobile/home"] = home({ line: topLine(input(worst({ acknowledgedAt: now, assignee: { id: "me", name: "Maya" } }))), incidents: { open, resolved: [] } });
    await fireEvent.press(screen.getByRole("button", { name: "Acknowledge" }));
    expect(await screen.findByText("Acknowledged. Reminders stop.")).toBeTruthy();
    expect(sent).toContainEqual(expect.objectContaining({ method: "POST", path: "/api/sre/incidents/i1/acknowledge?opening=2026-01-01T10%3A00%3A00.000Z" }));
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
  });

  it("is red and says that customers do not know when a watched incident's monitor is down again", async () => {
    const line = topLine(input(worst({ displayStatus: "monitoring", acknowledgedAt: now }, { monitors: { up: 1, total: 2, down: ["Orders API"], closesItself: false } })));
    expect(line.tone).toBe("failure");
    await show_({ line, monitors: { counts: { down: 1, up: 3, planned: 0, paused: 0, pending: 0 }, down: [] }, incidents: { open: [{ ...row, displayStatus: "monitoring", acknowledgedAt: now }], resolved: [] } });
    expect(await screen.findByRole("header", { name: "Orders API is down again" })).toBeTruthy();
    expect(screen.getByText("Customers do not know about this yet, Shop status")).toBeTruthy();
    expect(screen.queryByText("Watching the fix")).toBeNull();
  });

  it("stays clear while someone is only asked if they are still working on an incident elsewhere", async () => {
    await show_({}, { "/api/mobile/on-call": { waiting: [{ id: "i9", runId: "run9", asked: true, number: 9, title: "Search fails", severity: "sev2", project: { id: "p2", name: "Search" } }], schedules: [] } });
    expect(await screen.findByText("Still working on this? Search fails")).toBeTruthy();
    expect(screen.getByText("All clear")).toBeTruthy();
  });

  it("does not say that acknowledging failed when no answer came", async () => {
    await show_({ line: LINES.incident });
    const button = await screen.findByRole("button", { name: "Acknowledge" });
    fetchMock.mockRejectedValue(new TypeError("Network request failed"));
    await fireEvent.press(button);
    expect(await screen.findByText("We could not confirm that this went through. Check before you try again.")).toBeTruthy();
  });

  // On a network that hangs, reading again takes over a minute: silence would look as if it went through.
  it("says at once that acknowledging is not confirmed, also while nothing else can be read", async () => {
    await show_({ line: LINES.incident });
    const button = await screen.findByRole("button", { name: "Acknowledge" });
    fetchMock.mockImplementation((_url: string, options: { method: string }) => (options.method === "GET" ? new Promise(() => undefined) : Promise.reject(new TypeError("Network request failed"))));
    await fireEvent.press(button);
    expect(await screen.findByText("We could not confirm that this went through. Check before you try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Acknowledge" })).toBeEnabled();
  });

  it("offers a viewer no Acknowledge", async () => {
    await show_({ line: topLine(input({ ...worst(), can: { acknowledge: false, declare: false, createMonitor: false, runJobs: false } })) }, {}, NONE);
    expect(await screen.findByRole("button", { name: /^Open / })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
  });

  it("says 1 thing to look at, not all clear, when only a job failed", async () => {
    expect(LINES.job_failed.tone).toBe("warning");
    await show_({ line: LINES.job_failed, failedJobs: [{ ...failedJob, status: "failed" }] });
    expect(await screen.findByText("1 thing to look at")).toBeTruthy();
    expect(screen.queryByText("All clear")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Open the run" }));
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: "/run/[id]", params: { id: "r1" } });
  });

  it("leaves out what only the web can do", async () => {
    await show_({ line: LINES.down });
    expect(await screen.findByRole("button", { name: "Open the monitor" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Declare/ })).toBeNull();
  });

  it("is not live when the answer is late, and keeps the incident in the list", async () => {
    let back: ((state: "active") => void)[] = [];
    const listen = AppState.addEventListener as jest.Mock;
    const listening = listen.getMockImplementation();
    listen.mockImplementation((_, listener) => {
      back.push(listener as never);
      return { remove: () => undefined } as never;
    });
    await show_({ line: LINES.incident, incidents: { open: [row], resolved: [] } });
    expect(await screen.findByRole("button", { name: "Acknowledge" })).toBeTruthy();
    // Back after five minutes away, before a new answer arrived.
    const clock = jest.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000);
    await act(async () => back.forEach((listener) => listener("active")));
    expect(screen.getByText("Updating")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
    expect(screen.getByText("Open incidents")).toBeTruthy();
    clock.mockRestore();
    listen.mockImplementation(listening!);
  });

  it("is not live and not green when the phone is offline", async () => {
    await show_({});
    expect(await screen.findByText("All clear")).toBeTruthy();
    await act(async () => onlineManager.setOnline(false));
    expect(screen.getByText("Not live")).toBeTruthy();
    expect(screen.getByRole("header", { name: "This page stopped updating just now" })).toBeTruthy();
    expect(screen.queryByText("All clear")).toBeNull();
    await act(async () => onlineManager.setOnline(true));
  });

  it("works with an older server, without a sentence of its own", async () => {
    await show_({ line: undefined, incidents: { open: [row], resolved: [] } });
    expect(await screen.findByText("Open incidents")).toBeTruthy();
    expect(screen.getByText(row.title)).toBeTruthy();
    expect(screen.queryByText("All clear")).toBeNull();
  });

  it("does not crash on a kind, tone or action it does not know", async () => {
    await show_({ line: { ...LINES.clear, kind: "new" as never, tone: "new" as never, actions: [{ type: "new" } as never] } });
    expect(await screen.findByText("All clear")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "new" })).toBeNull();
  });

  it("says so when no alert can reach this phone, and only then", async () => {
    serve(ALL, {});
    const view = await show(<HomeScreen />);
    expect(await screen.findByText("All clear")).toBeTruthy();
    expect(screen.queryByText("This phone does not get alerts")).toBeNull();
    await view.unmount();

    mockPermission.mockResolvedValue({ granted: false, canAskAgain: false });
    await show(<HomeScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /This phone does not get alerts/ }));
    expect(mockRouter.navigate).toHaveBeenCalledWith("/settings");
  });

  it("opens Alerts and Settings from the top right", async () => {
    serve(ALL, {});
    await show(<HomeScreen />);
    for (const [name, path] of [["Alerts", "/alerts"], ["Settings", "/settings"]] as const) {
      await fireEvent.press(await screen.findByRole("button", { name }));
      expect(mockRouter.push).toHaveBeenLastCalledWith(path);
    }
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
    serve(ALL, { "/api/mobile/incidents/i1": incident({ openingAt: now }) });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: `/api/sre/incidents/i1/acknowledge?opening=${encodeURIComponent(now)}`, body: undefined }]));
    expect(await screen.findByText("Acknowledged. Reminders stop.")).toBeTruthy();
  });

  it("says so and shows the new outage when it opened again before the tap", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident({ openingAt: now }) });
    await show(<IncidentScreen />);
    const button = await screen.findByRole("button", { name: "Acknowledge" });
    answers["/api/mobile/incidents/i1"] = incident({ title: "Checkout fails again", openingAt: new Date(Date.now() + 60_000).toISOString() });
    const get = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, options: { method: string }) => options.method === "GET" ? get(url, options) : Promise.resolve({ ok: false, status: 409, text: async () => JSON.stringify({ error: "This incident opened again. Refresh to see it" }) }));
    await fireEvent.press(button);
    expect(await screen.findByText("This incident opened again. Refresh to see it")).toBeTruthy();
    expect(await screen.findByText("Checkout fails again")).toBeTruthy();
    expect(screen.queryByText("Acknowledged. Reminders stop.")).toBeNull();
    expect(screen.getByRole("button", { name: "Acknowledge" })).toBeTruthy();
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
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: "/api/sre/incidents/i1/resolve", body: { resolutionSummary: "This incident is resolved." } }]));
  });

  it("resolves only the outage the form was opened for, also when a newer one shows behind it", async () => {
    const taken = { displayStatus: "acknowledged", acknowledgedAt: now } as const;
    serve(ALL, { "/api/mobile/incidents/i1": incident({ ...taken, openingAt: now }, "up") });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Resolve" }));
    await screen.findByRole("button", { name: "Resolve incident" });
    answers["/api/mobile/incidents/i1"] = incident({ ...taken, title: "Checkout fails again", openingAt: new Date(Date.now() + 60_000).toISOString() }, "up");
    await act(() => client.invalidateQueries());
    expect(await screen.findByText("Checkout fails again")).toBeTruthy();
    const get = fetchMock.getMockImplementation()!;
    const posted: string[] = [];
    fetchMock.mockImplementation((url: string, options: { method: string }) => options.method === "GET" ? get(url, options) : (posted.push(url), Promise.resolve({ ok: false, status: 409, text: async () => JSON.stringify({ error: "This incident opened again. Refresh to see it" }) })));
    await fireEvent.press(screen.getByRole("button", { name: "Resolve incident" }));
    expect(await screen.findByText("This incident opened again. Refresh to see it")).toBeTruthy();
    expect(posted).toEqual([expect.stringMatching(new RegExp(`/api/sre/incidents/i1/resolve\\?opening=${encodeURIComponent(now)}$`))]);
    // The form is over; the next one is about the new outage.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Resolve incident" })).toBeNull());
  });

  it("says that customers read the summary, and when the status page was not updated", async () => {
    const linked = { id: "s1", statusPageId: "page", statusPageName: "Shop status", status: "investigating", deliverNotifications: false };
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident({ displayStatus: "acknowledged", acknowledgedAt: now }, "up"), statusPageIncidents: [linked] } });
    mockResult = { success: true, warning: "The resolution could not be posted to Shop status. Post it from the status page." };
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Resolve" }));
    expect(await screen.findByText("Posts \u201cThis incident is resolved.\u201d on your status page")).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("What fixed it (optional)"), "Rolled back");
    expect(await screen.findByText("Posts the text above on your status page")).toBeTruthy();
    await fireEvent.changeText(screen.getByLabelText("What fixed it (optional)"), " ");
    await fireEvent(screen.getByRole("switch", { name: "Also tell customers it is resolved" }), "valueChange", true);
    await fireEvent.press(await screen.findByRole("button", { name: "Resolve incident" }));
    await waitFor(() => expect(sent[0]?.body).toEqual({ resolutionSummary: "This incident is resolved.", publishToStatusPages: true }));
    expect(await screen.findByText(/could not be posted to Shop status/)).toBeTruthy();
  });

  it("does not claim a public post when the incident was already resolved", async () => {
    const linked = { id: "s1", statusPageId: "page", statusPageName: "Shop status", status: "investigating", deliverNotifications: false };
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident({ displayStatus: "acknowledged", acknowledgedAt: now }, "up"), statusPageIncidents: [linked] } });
    mockResult = { success: true, alreadyResolved: true };
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Resolve" }));
    await fireEvent(await screen.findByRole("switch", { name: "Also tell customers it is resolved" }), "valueChange", true);
    await fireEvent.press(await screen.findByRole("button", { name: "Resolve incident" }));
    expect(await screen.findByText("This was already resolved. Check your status page.")).toBeTruthy();
  });

  it("opens each check's runbook, and only an https one", async () => {
    const runbooks = [{ name: "Orders API", url: "https://wiki.example.com/orders" }, { name: "Checkout", url: "https://wiki.example.com/checkout" }, { name: "Bad", url: "javascript:alert(1)" }];
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident(), runbooks } });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Open runbook: Checkout" }));
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith("https://wiki.example.com/checkout");
    expect(screen.getByRole("button", { name: "Open runbook: Orders API" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Bad/ })).toBeNull();
  });

  it("joins paging lines that belong together, and opens them with a tap", async () => {
    const line = (id: string, title: string, more = {}) => ({ id, at: now, actor: null, title, body: null, ...more });
    const group = { id: "e2", title: "Paged 2 people, 1 message or call could not be sent" };
    const timeline = [line("e4", "Acknowledged", { actor: "Sam", icon: "user-check", tone: "amber", group: null }), line("e3", "Page to Sam could not be sent", { icon: "warning", tone: "amber", group }), line("e2", "Paged Maya", { icon: "bell", tone: "slate", group }), line("e1", "From an older server")];
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident(), timeline } });
    await show(<IncidentScreen />);
    expect(await screen.findByText("Acknowledged")).toBeTruthy();
    expect(screen.getByText("From an older server")).toBeTruthy();
    expect(screen.queryByText("Paged Maya")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: new RegExp(`^${group.title}`) }));
    expect(screen.getByText("Paged Maya")).toBeTruthy();
    expect(screen.getByText("Page to Sam could not be sent")).toBeTruthy();
  });

  it("does not promise an alert to the person who takes the incident", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident(), people: [{ id: "me", name: "Maya" }] } });
    await show(<IncidentScreen />);
    await screen.findByText("Checkout fails");
    await openMenu();
    await fireEvent.press(await screen.findByRole("button", { name: /^Assign/ }));
    expect(await screen.findByRole("button", { name: "Me" })).toBeTruthy();
    expect(screen.queryByText("They are alerted now.")).toBeNull();
  });

  it("does not promise an alert when there is nobody to hand over to", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident({ assigneeUserId: "me", assigneeName: "Maya" }), people: [{ id: "me", name: "Maya" }] } });
    await show(<IncidentScreen />);
    await screen.findByText("Checkout fails");
    await openMenu();
    await fireEvent.press(await screen.findByRole("button", { name: /^Reassign/ }));
    expect(await screen.findByText("Nobody else in this project can handle incidents.")).toBeTruthy();
    expect(screen.queryByText("They are alerted now.")).toBeNull();
  });

  it("offers nothing to someone who may only look", async () => {
    serve(NONE, { "/api/mobile/incidents/i1": incident() });
    await show(<IncidentScreen />);
    expect(await screen.findByText("Checkout fails")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Acknowledge" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Post update" })).toBeNull();
  });

  it.each([["monitoring", "monitoring"], ["identified", "identified"], ["investigating", "investigating"]] as const)("keeps a public post that is %s where it is", async (was, status) => {
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident(), statusPageIncidents: [{ id: "p1", statusPageId: "page", statusPageName: "Shop", status: was, deliverNotifications: true }] } });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
    await fireEvent.press((await screen.findAllByRole("button", { name: "Post update" }))[0]!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ path: `/api/status-pages/page/incidents/p1/updates?expectedStatus=${was}`, body: { status } });
  });

  it("follows a public post that someone else moved on while the sheet was open", async () => {
    const at = (status: string) => ({ ...incident(), statusPageIncidents: [{ id: "p1", statusPageId: "page", statusPageName: "Shop", status, deliverNotifications: true }] });
    serve(ALL, { "/api/mobile/incidents/i1": at("investigating") });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
    expect(await screen.findByDisplayValue(/^We are investigating/)).toBeTruthy();
    answers["/api/mobile/incidents/i1"] = at("monitoring");
    await act(() => client.invalidateQueries());
    expect(await screen.findByDisplayValue(/^A fix is in place/)).toBeTruthy();
    await fireEvent.press(screen.getAllByRole("button", { name: "Post update" })[0]!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ body: { status: "monitoring", message: expect.stringMatching(/^A fix is in place/) } });
  });

  it("does not reopen a public post that someone else moved on after the person chose a step, and keeps the words", async () => {
    const at = (status?: string) => ({ ...incident(), statusPageIncidents: status ? [{ id: "p1", statusPageId: "page", statusPageName: "Shop", status, deliverNotifications: true }] : [] });
    serve(ALL, { "/api/mobile/incidents/i1": at("investigating") });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
    await fireEvent.press(screen.getByRole("radio", { name: "Fix in place" }));
    await fireEvent.changeText(screen.getByLabelText("Message"), "Rolling out the fix");
    const reason = "The public incident changed since it was read; refresh and try again";
    const others = fetchMock.getMockImplementation()!;
    let conflict = true;
    fetchMock.mockImplementation(async (url: string, options: { method: string }) => {
      const answer = await others(url, options);
      return options.method === "POST" && conflict ? { ok: false, status: 409, text: async () => JSON.stringify({ error: reason }) } : answer;
    });
    const post = async () => fireEvent.press(screen.getAllByRole("button", { name: "Post update" })[0]!);
    answers["/api/mobile/incidents/i1"] = at("identified");
    await act(() => client.invalidateQueries());
    await post();
    expect((await screen.findAllByText(reason)).length).toBeGreaterThan(0);
    // What was on screen when they chose, not what the refresh behind the sheet read since.
    expect(sent[0]!.path).toBe("/api/status-pages/page/incidents/p1/updates?expectedStatus=investigating");
    expect(screen.getByDisplayValue("Rolling out the fix")).toBeTruthy();
    expect(screen.getByRole("radio", { name: "Identified" }).props.accessibilityState).toMatchObject({ checked: true });

    // Resolved, so no longer listed: the words do not turn into a new public incident.
    answers["/api/mobile/incidents/i1"] = at();
    await act(() => client.invalidateQueries());
    expect(screen.queryByLabelText("Title")).toBeNull();
    // Not sent either: a server from before the check would open it again.
    conflict = false;
    expect(await screen.findByText("Someone else resolved or changed this post. Your text was not sent.")).toBeTruthy();
    expect(screen.getByDisplayValue("Rolling out the fix")).toBeTruthy();
    await post();
    expect(sent).toHaveLength(1);
  });

  it("does not turn a new public incident into an update of one that someone else posted meanwhile", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/status-pages/page/components": { components: [{ id: "c1", name: "Checkout", status: "operational" }] } });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
    expect(await screen.findByLabelText("Title")).toBeTruthy();
    answers["/api/mobile/incidents/i1"] = { ...incident(), statusPageIncidents: [{ id: "p9", statusPageId: "page", statusPageName: "Shop", status: "identified", deliverNotifications: true }] };
    await act(() => client.invalidateQueries());
    expect(screen.getByLabelText("Title")).toBeTruthy();
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Post update" })[0]).toBeEnabled());
    await fireEvent.press(screen.getAllByRole("button", { name: "Post update" })[0]!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.path).toBe("/api/status-pages/page/incidents");
  });

  it("stays open while a public update is being posted, so it is not posted twice", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident(), statusPageIncidents: [{ id: "p1", statusPageId: "page", statusPageName: "Shop", status: "investigating", deliverNotifications: true }] } });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
    const others = fetchMock.getMockImplementation()!;
    let respond!: () => void;
    const answered = new Promise<void>((resolve) => { respond = resolve; });
    fetchMock.mockImplementation(async (url: string, options: { method: string }) => {
      if (options.method === "POST") await answered;
      return others(url, options);
    });
    await fireEvent.press(screen.getAllByRole("button", { name: "Post update" })[0]!);
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled());
    for (const name of ["Close", "Cancel"]) {
      await fireEvent.press(screen.getByRole("button", { name, includeHiddenElements: true }));
      expect(screen.getByLabelText("Message")).toBeTruthy();
    }
    await act(async () => respond());
    await waitFor(() => expect(screen.queryByLabelText("Message")).toBeNull());
    expect(sent).toHaveLength(1);
  });

  describe("when the answer to a public post is lost", () => {
    const at = (status?: string) => ({ ...incident(), statusPageIncidents: status ? [{ id: "p1", statusPageId: "page", statusPageName: "Shop", status, deliverNotifications: true }] : [] });
    const PATH = "/api/mobile/incidents/i1";
    // The first one is in the sheet, the other in the bar below.
    const inSheet = (name: string) => screen.getAllByRole("button", { name })[0]!;
    const post = async (reads: "answer" | "hang" | "fail", { step, after }: { step?: string; after?: string | null } = {}) => {
      serve(ALL, { [PATH]: at("investigating") });
      const net = loseAnswers(() => { if (after !== undefined) answers[PATH] = at(after ?? undefined); });
      net.reads = reads;
      await show(<IncidentScreen />);
      await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
      if (step) await fireEvent.press(screen.getByRole("radio", { name: step }));
      await fireEvent.press(inSheet("Post update"));
      await waitFor(() => expect(sent).toHaveLength(1));
      return net;
    };

    it("offers no second post while it checks, also when the sheet is opened again", async () => {
      await post("hang");
      expect(await screen.findByRole("button", { name: "Checking" })).toBeDisabled();
      await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
      await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
      expect(await screen.findByRole("button", { name: "Checking" })).toBeDisabled();
      expect(sent).toHaveLength(1);
    });

    it("cannot be sent while another sheet still sends an update to the same post", async () => {
      serve(ALL, { [PATH]: at("investigating") });
      await show(<IncidentScreen />);
      void client.getMutationCache().build(client, { mutationKey: ["post-status", "page", "p1", null], mutationFn: () => new Promise(() => undefined) }).execute({ updateOf: "p1", status: "investigating", expectedStatus: "investigating" });
      await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
      await fireEvent.press(inSheet("Post update"));
      expect(inSheet("Post update")).toBeDisabled();
      expect(sent).toHaveLength(0);
    });

    it("offers a new update once a colleague has moved the post on", async () => {
      await post("answer");
      await screen.findByRole("button", { name: "Post again anyway" });
      await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
      answers[PATH] = at("monitoring");
      await act(() => client.invalidateQueries());
      await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
      await waitFor(() => expect(inSheet("Post update")).toBeEnabled());
      expect(screen.queryByRole("button", { name: "Post again anyway" })).toBeNull();
    });

    it("does not offer it as new when the sheet was opened again before the check was done", async () => {
      const net = await post("hang", { step: "Fix in place", after: "monitoring" });
      await fireEvent.press(await screen.findByRole("button", { name: "Cancel" }));
      await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
      expect(await screen.findByRole("button", { name: "Checking" })).toBeDisabled();
      net.reads = "answer";
      await act(() => client.invalidateQueries());
      expect(await screen.findByText("Your status page has changed since you sent this. Check it before you post anything else.")).toBeTruthy();
      expect(inSheet("Post update")).toBeDisabled();
    });

    it.each([undefined, "Fix in place"])("does not say that it was not sent when a colleague resolved the post meanwhile (%s)", async (step) => {
      await post("answer", { step, after: null });
      expect(await screen.findByText("This post was resolved or changed. We could not confirm that your update was posted.")).toBeTruthy();
      expect(inSheet("Post update")).toBeDisabled();
    });

    it.each(["answer", "fail"] as const)("asks to check the page first when this phone cannot tell, and still allows it (%s)", async (reads) => {
      const net = await post(reads);
      const anyway = await screen.findByRole("button", { name: "Post again anyway" });
      expect(screen.getByText("We could not confirm that this was posted. Check your status page before you post it again.")).toBeTruthy();
      net.lost = false;
      await fireEvent.press(anyway);
      expect(await screen.findByText("Posted to your status page")).toBeTruthy();
      expect(sent).toHaveLength(2);
    });

    it.each([["Fix in place", "monitoring"], ["Resolved", null]])("sees that %s was posted, and allows the next update", async (step, after) => {
      await post("answer", { step, after });
      expect(await screen.findByText("Your status page has changed since you sent this. Check it before you post anything else.")).toBeTruthy();
      expect(screen.queryByText(/Your text was not sent/)).toBeNull();
      expect(inSheet("Post update")).toBeDisabled();
      await fireEvent.press(screen.getAllByRole("button", { name: "Close" }).at(-1)!);
      if (!after) return;
      await fireEvent.press(await screen.findByRole("button", { name: "Post update" }));
      expect(inSheet("Post update")).toBeEnabled();
    });

    it("does not say that it was not sent when a second try is refused because the first one arrived", async () => {
      const net = await post("fail", { step: "Resolved", after: null });
      const anyway = await screen.findByRole("button", { name: "Post again anyway" });
      const lost = fetchMock.getMockImplementation()!;
      net.reads = "answer";
      net.lost = false;
      fetchMock.mockImplementation(async (url: string, options: { method: string }) => {
        const answer = await lost(url, options);
        return options.method === "POST" ? { ok: false, status: 409, text: async () => JSON.stringify({ error: "The public incident changed" }) } : answer;
      });
      await fireEvent.press(anyway);
      expect(await screen.findByText("Your status page has changed since you sent this. Check it before you post anything else.")).toBeTruthy();
      expect(screen.queryByText(/Your text was not sent/)).toBeNull();
    });

    it("offers it as before when the step did not change", async () => {
      await post("answer", { step: "Fix in place" });
      await waitFor(() => expect(inSheet("Post update")).toBeEnabled());
      expect(screen.queryByText(/could not confirm that this was posted\. /)).toBeNull();
    });

    it("sees a new post from Home", async () => {
      const page = { id: "page", name: "Shop status" };
      serve(ALL, { "/api/status-pages/page/components": { components: [{ id: "c1", name: "Checkout", status: "operational" }] }, "/api/mobile/home": home({ incidents: { open: [row], resolved: [] } }) });
      loseAnswers(() => { answers["/api/mobile/home"] = home({ statusPages: [{ ...page, incident: { id: "p1", name: "Checkout fails", status: "investigating" } }], incidents: { open: [row], resolved: [] } }); });
      await show(<HomeScreen />);
      await fireEvent.press(await screen.findByRole("button", { name: /^No incident posted/ }));
      await waitFor(() => expect(screen.getByRole("button", { name: "Post update" })).toBeEnabled());
      await fireEvent.press(screen.getByRole("button", { name: "Post update" }));
      expect(await screen.findByText("Your status page has changed since you sent this. Check it before you post anything else.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Post update" })).toBeDisabled();
    });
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

describe("Investigation", () => {
  const PATH = "/api/mobile/incidents/i1";
  const run = (status: NonNullable<IncidentDetail["investigation"]>["status"], change = {}) => ({ id: "v1", status, partial: false, errorCode: null, ...change });
  const button = (name: string | RegExp = /^Investigate/) => screen.queryByRole("button", { name });
  /** What the server answers to the start, and what the incident looks like from then on. */
  const answerStart = (answer: { status: number; body?: unknown } | "lost", after?: IncidentDetail | "lost") => {
    const before = fetchMock.getMockImplementation()!;
    let started = false;
    fetchMock.mockImplementation(async (url: string, options: { method: string; body?: string }) => {
      if (options.method === "POST") {
        started = true;
        await before(url, options);
        if (after && after !== "lost") answers[PATH] = after;
        if (answer === "lost") throw new TypeError("Network request failed");
        return { ok: answer.status < 400, status: answer.status, text: async () => JSON.stringify(answer.body ?? {}) };
      }
      if (started && after === "lost") throw new TypeError("Network request failed");
      return before(url, options);
    });
  };

  it("starts one, shows that it runs and then what it found", async () => {
    serve(ALL, { [PATH]: incident() });
    answerStart({ status: 202, body: { success: true } }, { ...incident(), investigation: run("running") });
    await show(<IncidentScreen />);

    await fireEvent.press(await screen.findByRole("button", { name: "Investigate" }));

    expect(await screen.findByText(/^Investigating\./)).toBeTruthy();
    expect(sent).toEqual([{ method: "POST", path: "/api/sre/investigate", body: { incidentId: "i1" } }]);
    expect(button()).toBeNull();
  });

  it("reads the incident every few seconds while it runs, also when the app is opened again", async () => {
    serve(ALL, { [PATH]: { ...incident(), investigation: run("running") } });
    await show(<IncidentScreen />);
    expect(await screen.findByText(/^Investigating\./)).toBeTruthy();
    expect(button()).toBeNull();

    answers[PATH] = { ...incident({ rootCause: "The database is full." }), investigation: run("completed") };

    expect(await screen.findByText("The database is full.", {}, { timeout: 8_000 })).toBeTruthy();
    expect(screen.queryByText(/^Investigating\./)).toBeNull();
    expect(button("Investigate again")).toBeTruthy();
  }, 12_000);

  it("is not offered to a viewer, on a resolved incident or by an older server", async () => {
    const { investigation: _, ...older } = incident();
    for (const [can, detail] of [[NONE, incident()], [ALL, incident({ displayStatus: "resolved", resolvedAt: now })], [ALL, older]] as const) {
      serve(can, { [PATH]: detail });
      const view = await show(<IncidentScreen />);
      expect(await screen.findByText("Checkout fails")).toBeTruthy();
      expect(button()).toBeNull();
      await view.unmount();
    }
  });

  it("says that it failed and allows another try", async () => {
    serve(ALL, { [PATH]: { ...incident(), investigation: run("failed", { errorCode: "provider_error" }) } });
    await show(<IncidentScreen />);
    expect(await screen.findByText("The last investigation failed. You can try again.")).toBeTruthy();

    await fireEvent.press(button("Investigate again")!);

    await waitFor(() => expect(sent).toHaveLength(1));
  });

  it.each([[true, /stopped early\. What it found is in the timeline/], [false, /found no clear cause/]])("says so when it ended without a root cause (partial: %s)", async (partial, text) => {
    serve(ALL, { [PATH]: { ...incident(), investigation: run("completed", { partial }) } });
    await show(<IncidentScreen />);
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it.each([
    [429, "daily_ai_limit", "Your organization has used today's AI allowance, which resets at 00:00 UTC."],
    [402, "trial_limit", "Your plan doesn't include this. An owner can change it on the web."],
    [402, "something_new", "Your plan doesn't include this. An owner can change it on the web."],
  ])("explains a refusal without selling anything: %s %s", async (status, code, text) => {
    serve(ALL, { [PATH]: incident() });
    answerStart({ status, body: { error: "Subscribe to continue.", code } });
    await show(<IncidentScreen />);

    await fireEvent.press(await screen.findByRole("button", { name: "Investigate" }));

    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByText(/Subscribe/)).toBeNull();
  });

  it.each([
    ["a colleague was faster", { status: 409, body: { error: "An investigation is already running for this incident" } }],
    ["a colleague used the last one of the allowance", { status: 402, body: { error: "Subscribe", code: "trial_limit" } }],
    ["the answer was lost", "lost"],
  ] as const)("shows the running one without an error when %s", async (_name, answer) => {
    serve(ALL, { [PATH]: incident() });
    answerStart(answer, { ...incident(), investigation: run("running") });
    await show(<IncidentScreen />);

    await fireEvent.press(await screen.findByRole("button", { name: "Investigate" }));

    expect(await screen.findByText(/^Investigating\./)).toBeTruthy();
    expect(screen.queryByText(/already running|plan doesn't include|No connection/)).toBeNull();
  });

  it("shows no error when the answer was lost and the investigation is done already", async () => {
    serve(ALL, { [PATH]: incident() });
    answerStart("lost", { ...incident({ rootCause: "The database is full." }), investigation: run("completed") });
    await show(<IncidentScreen />);

    await fireEvent.press(await screen.findByRole("button", { name: "Investigate" }));

    expect(await screen.findByText("The database is full.")).toBeTruthy();
    expect(screen.queryByText(/No connection|not connect|went wrong/i)).toBeNull();
  });

  it("does not offer a second start when the first one arrived and the incident cannot be read again", async () => {
    serve(ALL, { [PATH]: incident() });
    answerStart({ status: 202, body: { success: true } }, "lost");
    await show(<IncidentScreen />);

    await fireEvent.press(await screen.findByRole("button", { name: "Investigate" }));

    expect(await screen.findByText(/as soon as you are back online/)).toBeTruthy();
    await fireEvent.press(button("Investigate")!);
    expect(sent).toHaveLength(1);
  });

  it("does not offer a second start while it cannot know whether the first one arrived", async () => {
    serve(ALL, { [PATH]: incident() });
    answerStart("lost", "lost");
    await show(<IncidentScreen />);

    await fireEvent.press(await screen.findByRole("button", { name: "Investigate" }));

    expect(await screen.findByText("No connection. The investigation may have started.")).toBeTruthy();
    expect(screen.getByText(/as soon as you are back online/)).toBeTruthy();
    await fireEvent.press(button("Investigate")!);
    expect(sent).toHaveLength(1);
  });
});

it("limits how far text grows, so words do not break in the middle at the largest text size", async () => {
  serve(ALL, { "/api/mobile/incidents/i1": incident() });
  await show(<IncidentScreen />);
  expect((await screen.findByText("Checkout fails")).props.maxFontSizeMultiplier).toBe(2);
});

it.each([[1, false], [2, true]])("shows a row's status once, and below the words only when the text is large (%s)", async (fontScale, below) => {
  const window = Dimensions.get("window");
  Dimensions.set({ window: { ...window, fontScale } });
  try {
    await show(<IncidentRow incident={row} />);

    const words = screen.getByText("Checkout fails").parent!;
    expect(screen.getAllByText("Triggered")).toHaveLength(1);
    expect(within(words).queryAllByText("Triggered")).toHaveLength(below ? 1 : 0);
  } finally {
    await act(async () => Dimensions.set({ window }));
  }
});

describe("Monitor", () => {
  it("gives the buttons after Resume their own layout, so Check now is not squeezed", async () => {
    const monitor = { id: "i1", name: "Orders API", target: "https://example.com", type: "http_request", status: "paused", enabled: false, frequencyMinutes: 1, lastCheckAt: now, lastStatusChangeAt: now };
    serve(ALL, { "/api/monitors/i1": monitor });
    await show(<MonitorScreen />);
    const resume = await screen.findByRole("button", { name: "Resume" });
    answers["/api/monitors/i1"] = { ...monitor, status: "up", enabled: true };
    await fireEvent.press(resume);
    // The same native view would keep the width it had while it was alone in the row.
    expect(await screen.findByRole("button", { name: "Check now" })).not.toBe(resume);
  });

  const down = { id: "i1", name: "Checkout", target: "", type: "synthetic_test", status: "down", enabled: true, frequencyMinutes: 5, lastCheckAt: now, lastStatusChangeAt: now };
  const failedCheck = { id: "c1", checkedAt: now, location: "eu-central", isUp: false, responseTimeMs: 5120, details: { errorMessage: "Test failed" } };
  const openCheck = async () => {
    await show(<MonitorScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /^Failed, .*EU Central$/i }));
  };

  it("opens a check with its error, screenshot and report", async () => {
    serve(ALL, {
      "/api/monitors/i1": down, "/api/monitors/i1/results?page=1&limit=10": { data: [failedCheck] },
      "/api/mobile/monitors/i1/checks/c1": { id: "c1", failure: { message: "Button not found", testTitle: "Place order", screenshotUrl: "/shot.png" }, reportPath: "/report/monitor/i1?report=e1", reportMissing: false },
    });
    await openCheck();
    expect(await screen.findByText("Button not found")).toBeTruthy();
    expect(screen.getByText("Place order")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Open full report" }));
    // No sign-in and no token in the address.
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith("https://app.supercheck.io/report/monitor/i1?report=e1");
  });

  it("shows what the list knows on an older server, and says when a report is gone", async () => {
    serve(ALL, { "/api/monitors/i1": down, "/api/monitors/i1/results?page=1&limit=10": { data: [failedCheck] } });
    await openCheck();
    expect(screen.getAllByText("Test failed").length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByText("Loading the report")).toBeNull());
    expect(screen.queryByRole("button", { name: /report/i })).toBeNull();

    answers["/api/mobile/monitors/i1/checks/c1"] = { id: "c1", failure: { message: "Test failed", testTitle: null, screenshotUrl: null }, reportPath: "/report/monitor/i1?report=e1", reportMissing: true };
    await act(async () => client.refetchQueries());
    expect(await screen.findByText("The report could not be shown here. It may have been deleted.")).toBeTruthy();
    // The web page may still open it.
    expect(screen.getByRole("button", { name: "Open full report" })).toBeTruthy();
  });

  it("offers to try again when the report of a check cannot be loaded", async () => {
    serve(ALL, { "/api/monitors/i1": down, "/api/monitors/i1/results?page=1&limit=10": { data: [failedCheck] } });
    const others = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: { method: string }) => (url.includes("/checks/") ? { ok: false, status: 500, text: async () => "{}" } : others(url, options)));
    await openCheck();
    expect(await screen.findByRole("button", { name: "The report could not be loaded. Try again" })).toBeTruthy();
  });

  it("reads the chart point by point for a screen reader, with the failed ones", async () => {
    const at = Date.now() - 3_600_000;
    const history = (up: number) => ({ data: { bucketMs: 900_000, from: at - 86_400_000, to: at + 900_000, maintenance: [], summary: { avgResponseTimeMs: 182 }, buckets: [{ t: at - 172_800_000, total: 5, up: 5, avgMs: 120 }, { t: at - 1_800_000, total: 5, up: 5, avgMs: 150 }, { t: at - 900_000, total: 0, up: 0, avgMs: null }, { t: at, total: 5, up, avgMs: up ? 214 : null }] } });
    serve(ALL, { "/api/monitors/i1": { ...down, type: "http_request" }, "/api/monitors/i1/history*": history(0) });
    await show(<MonitorScreen />);
    const chart = await screen.findByLabelText("Response time, 182 ms on average, checks failed once");
    expect(screen.getByText("Failed checks")).toBeTruthy();
    const swipe = async (actionName: string) => fireEvent(chart, "accessibilityAction", { nativeEvent: { actionName } });
    await swipe("increment");
    expect(await screen.findByText(/5 checks failed$/)).toBeTruthy();
    // Steps over the time nothing was checked.
    await swipe("decrement");
    expect(await screen.findByText(/, 150 ms$/)).toBeTruthy();
    // A tap reads the point drawn under the finger, also the first one, which can start before the chart does.
    await fireEvent(chart, "layout", { nativeEvent: { layout: { width: 300 } } });
    await fireEvent.press(screen.getByTestId("chart-touch", { includeHiddenElements: true }), { nativeEvent: { locationX: 300 } });
    expect(await screen.findByText(/5 checks failed$/)).toBeTruthy();
    await fireEvent.press(screen.getByTestId("chart-touch", { includeHiddenElements: true }), { nativeEvent: { locationX: 0 } });
    expect(await screen.findByText(/, 120 ms$/)).toBeTruthy();
  });
});

describe("Monitors", () => {
  const monitor = (id: string, name: string) => ({ id, name, target: "", type: "http_request", status: "up", enabled: true, frequencyMinutes: 1, lastCheckAt: now, lastStatusChangeAt: now });
  const list = { "/api/monitors?page=1&limit=100": { data: [monitor("m2", "Shop"), monitor("m1", "API")], pagination: { hasNextPage: false } } };

  it("asks for the bars of all rows at once and says them with the row", async () => {
    serve(ALL, { ...list, "/api/mobile/monitors/day?ids=m1,m2": { monitors: [{ id: "m1", uptime: 99.5, checks: 1440, failed: 7, avgResponseMs: 182, bars: Array(24).fill("up") }] } });
    await show(<MonitorsScreen />);
    expect(await screen.findByRole("button", { name: "API, HTTP, Up, 99.50% up in 24 hours, 7 failed checks, 182 ms on average" })).toBeTruthy();
    // One the answer leaves out keeps its row.
    expect(screen.getByRole("button", { name: "Shop, HTTP, Up" })).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([url]) => (url as string).includes("/day?"))).toHaveLength(1);
  });

  it("applies the number tapped on Home every time, without an old search", async () => {
    serve(ALL, { "/api/monitors?page=1&limit=100": { data: [monitor("m1", "API"), { ...monitor("m2", "Shop"), status: "down" }], pagination: { hasNextPage: false } } });
    Object.assign(mockParams, { state: "down", tap: "1" });
    const view = await show(<MonitorsScreen />);
    expect(await screen.findByRole("button", { name: /^Shop, HTTP, Down/ })).toBeTruthy();
    await fireEvent.press(screen.getByRole("radio", { name: /^All/ }));
    await fireEvent.changeText(screen.getByLabelText(/search/i), "API");
    expect(await screen.findByRole("button", { name: /^API/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Shop/ })).toBeNull();
    mockParams.tap = "2";
    await view.rerender(<QueryClientProvider client={client}><ToastProvider><MonitorsScreen /></ToastProvider></QueryClientProvider>);
    expect(await screen.findByRole("button", { name: /^Shop, HTTP, Down/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^API/ })).toBeNull();
  });

  it("lists the monitors without bars on an older server", async () => {
    serve(ALL, list);
    await show(<MonitorsScreen />);
    expect(await screen.findByRole("button", { name: "API, HTTP, Up" })).toBeTruthy();
  });
});

// The app sets up its alerts once, so this comes before the other tests that do it.
it("asks for alerts through Apple's own question, with nothing else to choose", async () => {
  serve(ALL, {});
  await show(<AllowAlertsScreen />);
  expect(screen.getAllByRole("button")).toHaveLength(1);
  await fireEvent.press(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith("/"));
  // A tap on the alert itself opens the app, so a button for that would only repeat it.
  expect(mockCategory).toHaveBeenCalledWith("incident", [expect.objectContaining({ identifier: "acknowledge" })], { previewPlaceholder: "An incident needs a look" });
});

describe("Settings", () => {
  it("opens the privacy policy and the terms", async () => {
    serve(ALL, {});
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Privacy policy" }));
    expect(WebBrowser.openBrowserAsync).toHaveBeenLastCalledWith("https://supercheck.io/privacy");
    await fireEvent.press(screen.getByRole("button", { name: "Terms of service" }));
    expect(WebBrowser.openBrowserAsync).toHaveBeenLastCalledWith("https://supercheck.io/terms");
  });

  it("says so when the phone has no browser", async () => {
    serve(ALL, {});
    await show(<SettingsScreen />);
    for (const name of ["Privacy policy", "Terms of service"]) {
      jest.mocked(WebBrowser.openBrowserAsync).mockRejectedValueOnce(new Error("No matching browser activity found"));
      await fireEvent.press(await screen.findByRole("button", { name }));
      expect(await screen.findByText("Could not open the page.")).toBeTruthy();
    }
  });

  it("changes the quiet hours in half hours", async () => {
    serve(ALL, {});
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Change quiet hours" }));
    await fireEvent.press(await screen.findByRole("button", { name: "From: 30 minutes later" }));
    await fireEvent.press(screen.getByRole("button", { name: "Until: 30 minutes earlier" }));
    await fireEvent.press(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).toEqual([{ method: "PATCH", path: "/api/mobile/device", body: { quietStart: 1350, quietEnd: 390 } }]));
    expect([stepTime(1410, 1), stepTime(0, -1), stepTime(615, 1), stepTime(615, -1)]).toEqual([0, 1410, 630, 600]);
  });

  // Also when the app believes it is connected: the server may have dropped the phone since.
  it("connects the phone before it asks for a test alert", async () => {
    serve(ALL, {});
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /Send a test alert/ }));
    await waitFor(() => expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual(["PATCH /api/mobile/device", "POST /api/mobile/device/test"]));
    expect(sent.find(({ path }) => path === "/api/mobile/device/test")?.body).toBeUndefined();
  });

  it("offers the on-call alarm test wherever there is on-call, also to someone on no schedule, and sends it with alarm true", async () => {
    serve(ALL, { "/api/mobile/on-call": undefined });
    const plain = await show(<SettingsScreen />);
    await screen.findByRole("button", { name: /Send a test alert/ });
    await waitFor(() => expect(client.getQueryData(["on-call"])).toMatchObject({ off: true }));
    expect(screen.queryByRole("button", { name: /Test the on-call alarm/ })).toBeNull();
    expect(screen.queryByText("Pages always ring")).toBeNull();
    await plain.unmount();

    // A policy can page a person without a schedule.
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [] } });
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /Test the on-call alarm/ }));
    await waitFor(() => expect(sent).toContainEqual({ method: "POST", path: "/api/mobile/device/test", body: { alarm: true } }));
    expect(await screen.findByText("Test alarm sent")).toBeTruthy();
  });

  describe("on Android", () => {
    const held = /Its settings hold On-call pages back/;
    /** The channels that get through Do Not Disturb. */
    const allow = (...ids: string[]) => mockChannel.mockImplementation((id: string) => ({ importance: 5, sound: "default", bypassDnd: ids.includes(id) }));
    const settings = async (breakThrough: boolean) => {
      serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] } });
      (answers["/api/mobile/me"] as { device: { breakThrough: boolean } }).device.breakThrough = breakThrough;
      const view = await show(<SettingsScreen />);
      await screen.findByText(/^Urgent alerts/);
      return view;
    };
    beforeEach(() => void jest.replaceProperty(Platform, "OS", "android"));
    afterEach(() => jest.restoreAllMocks());

    it("always leads to the settings of a muted page channel, whatever the choice for other alerts", async () => {
      const intent = jest.spyOn(Linking, "sendIntent").mockResolvedValue(undefined);
      allow("urgent");
      await settings(false);
      await fireEvent.press(screen.getByRole("button", { name: /^Open the phone's settings, Its settings hold On-call pages back/ }));
      await waitFor(() => expect(intent).toHaveBeenCalledWith("android.settings.CHANNEL_NOTIFICATION_SETTINGS", expect.arrayContaining([expect.objectContaining({ value: "page" })])));
    });

    it("offers the other urgent channel only to someone who wants those alerts loud", async () => {
      allow("page");
      const loud = await settings(true);
      expect(screen.getByRole("button", { name: "Open the phone's settings" })).toBeTruthy();
      expect(screen.queryByText(held)).toBeNull();
      await loud.unmount();
      await settings(false);
      expect(screen.queryByRole("button", { name: /Open the phone's settings/ })).toBeNull();
    });

    it("judges on-call by the page channel alone", async () => {
      serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] } });
      allow("page");
      const ready = await show(<OnCallScreen />);
      expect(await screen.findByText("This phone will wake you")).toBeTruthy();
      await ready.unmount();
      allow("urgent");
      await show(<OnCallScreen />);
      expect(await screen.findByText("This phone may not wake you")).toBeTruthy();
    });
  });

  it("explains what holds alerts back", async () => {
    serve(ALL, {});
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Alerts late or missing?" }));
    expect(await screen.findByText("Focus and Do Not Disturb")).toBeTruthy();
  });
});

it("keeps the answer of the sign-in page away from the screens", () => {
  expect(redirectSystemPath({ path: "supercheck://auth?code=a&state=b", initial: false })).toBeNull();
  expect(redirectSystemPath({ path: "supercheck://auth?code=a&state=b", initial: true })).toBe("/");
  expect(redirectSystemPath({ path: "supercheck://incident/1", initial: false })).toBe("supercheck://incident/1");
});

describe("Web links", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const open = (path: string) => redirectSystemPath({ path, initial: false });

  it.each([
    [`/incidents/${ID}?tab=investigation`, `/open/incident/${ID}`], [`/notification-run/${ID}`, `/open/run/${ID}`], [`/runs/${ID}`, `/open/run/${ID}`],
    [`/notification-monitor/${ID}`, `/open/monitor/${ID}`], [`/monitors/${ID}`, `/open/monitor/${ID}`], ["/on-call", "/on-call"], ["/on-call?tab=log", "/on-call"],
  ])("opens %s in the app", (path, target) => {
    expect(open(`https://app.supercheck.io${path}`)).toBe(target);
    expect(open(path)).toBe(target);
  });

  it.each(["/monitors/create", `/monitors/${ID}/edit`, "/incidents?tab=alerts", "/incidents/analytics", `/report/run/${ID}`, "/on-call/schedules/new"])("has no screen for %s", (path) => {
    expect(open(path)).toBe(path);
  });

  it("keeps a link for after the sign-in, once", async () => {
    await endSession();
    expect(open(`/incidents/${ID}`)).toBe("/");
    expect(takeLink()).toBe(`/open/incident/${ID}`);
    expect(takeLink()).toBeNull();
  });

  const both = { user: { id: "me", name: "Maya", email: "" }, projects: ["p1", "p2"].map((id) => ({ id, name: id, organizationName: "Shop", isDefault: id === "p1", can: ALL })) };

  it("shows the incident in its own project", async () => {
    Object.assign(mockParams, { kind: "incident", id: ID });
    serve(ALL, { "/api/mobile/me": both, [`/api/mobile/open?kind=incident&id=${ID}`]: { projectId: "p2" } });
    await show(<OpenLinkScreen />);
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: "/incident/[id]", params: { id: ID } }));
    expect(getPreferences().projectId).toBe("p2");
  });

  it("says so when it is gone or not for this account", async () => {
    Object.assign(mockParams, { kind: "run", id: ID });
    serve(ALL, {});
    await show(<OpenLinkScreen />);
    expect(await screen.findByText("This link cannot be opened")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Go to Home" }));
    expect(mockRouter.dismissTo).toHaveBeenCalledWith("/");
    expect(mockRouter.replace).not.toHaveBeenCalled();
    // The web may still show it, at an address the app does not claim.
    await fireEvent.press(screen.getByRole("button", { name: "Open in the browser" }));
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith(`https://app.supercheck.io/report/run/${ID}`);
  });

  it("reads the projects again before it opens one that is new to this phone", async () => {
    Object.assign(mockParams, { kind: "incident", id: ID });
    serve(ALL, {});
    await show(<OpenLinkScreen />);
    await screen.findByText("This link cannot be opened");
    const reads = () => fetchMock.mock.calls.filter(([url]) => (url as string).endsWith("/api/mobile/me")).length;
    const before = reads();
    // Still without it: opening the incident would ask in the wrong project.
    answers[`/api/mobile/open?kind=incident&id=${ID}`] = { projectId: "p2" };
    await act(async () => { await client.refetchQueries({ queryKey: ["link"] }); });
    await waitFor(() => expect(reads()).toBe(before + 1));
    expect(await screen.findByText("Could not find the project of this link. Try again.")).toBeTruthy();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    answers["/api/mobile/me"] = both;
    await act(async () => { await client.refetchQueries({ queryKey: ["link"] }); });
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalled());
  });

  it("keeps the on-call link when the session turns out to have expired", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => "{}" });
    const { unmount } = await show(<OnCallScreen />);
    await waitFor(() => expect(getSession()).toBeNull());
    // The guard closes the screen.
    await act(async () => unmount());
    expect(takeLink()).toBe("/on-call");
  });

  it.each([["incident", IncidentScreen], ["run", RunScreen], ["monitor", MonitorScreen]] as const)("keeps an open %s, with its project, when the session turns out to have expired", async (kind, Detail) => {
    mockParams.id = ID;
    setPreferences({ projectId: "p2" });
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => "{}" });
    const { unmount } = await show(<Detail />);
    await waitFor(() => expect(getSession()).toBeNull());
    await act(async () => unmount());
    expect(takeLink()).toEqual({ pathname: "/open/[kind]/[id]", params: { kind, id: ID, projectId: "p2" } });
  });

  it("keeps an open item with the project on screen when the preferred one is gone", async () => {
    mockParams.id = ID;
    setPreferences({ projectId: "removed" });
    const me = { projects: [{ id: "p2", name: "Shop", isDefault: true, can: NONE }] };
    fetchMock.mockImplementation(async (url: string) => (url.endsWith("/api/mobile/me") ? { ok: true, status: 200, text: async () => JSON.stringify(me) } : { ok: false, status: 401, text: async () => "{}" }));
    const { unmount } = await show(<MonitorScreen />);
    await waitFor(() => expect(getSession()).toBeNull());
    await act(async () => unmount());
    expect(takeLink()).toEqual({ pathname: "/open/[kind]/[id]", params: { kind: "monitor", id: ID, projectId: "p2" } });
  });

  it("keeps the link when the session turns out to have expired", async () => {
    Object.assign(mockParams, { kind: "incident", id: ID });
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => "{}" });
    await show(<OpenLinkScreen />);
    let link: unknown;
    await waitFor(() => expect((link = takeLink())).not.toBeNull());
    expect(link).toEqual({ pathname: "/open/[kind]/[id]", params: { kind: "incident", id: ID } });
  });
});

it("offers to try again when a screen fails", async () => {
  const retry = jest.fn(async () => undefined);
  await render(<ErrorScreen error={new Error("boom")} retry={retry} />);
  await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
  expect(retry).toHaveBeenCalled();
  expect(screen.queryByText(/boom/)).toBeNull();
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

  describe("when the answer to Run job again is lost", () => {
    const again = () => screen.queryByRole("button", { name: "Run job again" });
    const start = async (reads: "answer" | "hang" | "fail", arrives?: () => void) => {
      mockParams.id = "r1";
      serve(ALL, { "/api/mobile/runs/r1": run });
      const net = loseAnswers(arrives);
      net.reads = reads;
      const view = await show(<RunScreen />);
      await fireEvent.press(await screen.findByRole("button", { name: "Run job again" }));
      expect(await screen.findByText("We could not confirm that the job started.")).toBeTruthy();
      return { net, view };
    };

    it("offers no second run while it checks, also when the screen is opened again", async () => {
      const { view } = await start("hang");
      expect(screen.getByRole("button", { name: "Checking" })).toBeDisabled();
      expect(again()).toBeNull();
      await view.unmount();
      await render(<QueryClientProvider client={client}><ToastProvider><RunScreen /></ToastProvider></QueryClientProvider>);
      expect(await screen.findByRole("button", { name: "Checking" })).toBeDisabled();
      expect(again()).toBeNull();
    });

    it("leads to the run that did start", async () => {
      await start("answer", () => { answers["/api/mobile/runs/r1"] = { ...run, latestRunId: "r2" }; });
      expect(await screen.findByRole("button", { name: "Open latest run" })).toBeTruthy();
      expect(again()).toBeNull();
    });

    // A slow server may still start it after this read.
    it("says that no new run shows when none started, and leaves the choice", async () => {
      await start("answer");
      expect(await screen.findByText("We could not confirm that the job started. No new run shows so far.")).toBeTruthy();
      expect(again()).toBeNull();
      expect(screen.getByRole("button", { name: "Run again anyway" })).toBeEnabled();
    });

    it("says the same after a gateway's own error", async () => {
      mockParams.id = "r1";
      serve(ALL, { "/api/mobile/runs/r1": run });
      loseAnswers().lost = "gateway";
      await show(<RunScreen />);
      await fireEvent.press(await screen.findByRole("button", { name: "Run job again" }));
      expect(await screen.findByText("We could not confirm that the job started.")).toBeTruthy();
      expect(await screen.findByRole("button", { name: "Run again anyway" })).toBeTruthy();
    });

    it("stays busy when the screen is opened again before the answer", async () => {
      mockParams.id = "r1";
      serve(ALL, { "/api/mobile/runs/r1": run });
      const before = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation((url: string, options: { method: string }) => (options.method === "POST" ? new Promise(() => undefined) : before(url, options)));
      const view = await show(<RunScreen />);
      await fireEvent.press(await screen.findByRole("button", { name: "Run job again" }));
      await view.unmount();
      await render(<QueryClientProvider client={client}><ToastProvider><RunScreen /></ToastProvider></QueryClientProvider>);
      expect(await screen.findByRole("button", { name: "Run job again" })).toBeDisabled();
    });

    it("can be started on purpose when it cannot be checked", async () => {
      const { net } = await start("fail");
      const anyway = await screen.findByRole("button", { name: "Run again anyway" });
      expect(again()).toBeNull();
      // The next read hangs: the choice stays.
      net.reads = "hang";
      await act(async () => void client.invalidateQueries());
      expect(screen.getByRole("button", { name: "Run again anyway" })).toBeEnabled();
      Object.assign(net, { reads: "answer", lost: false });
      await fireEvent.press(anyway);
      await waitFor(() => expect(mockRouter.replace).toHaveBeenCalled());
      expect(sent).toHaveLength(2);
    });
  });

  const test = (title: string, status: "failed" | "flaky" | "passed" | "skipped", more = {}) => ({ title, group: null, status, durationMs: 1200, message: null, screenshotUrl: null, ...more });

  it("lists every test of the report, with the bar counted from the same report", async () => {
    mockParams.id = "r1";
    // The run counts its own 2 tests; the report has 4 cases. Only one of the two is shown.
    const report = { counts: { failed: 1, flaky: 1, passed: 1, skipped: 1 }, tests: [test("Place order", "failed", { message: "Button not found" }), test("Discount", "flaky"), test("Sign in", "passed"), test("Gift card", "skipped"), test("New kind", "interrupted" as never)] };
    serve(ALL, { "/api/mobile/runs/r1": { ...run, report, reportPath: "/report/run/r1" } });
    await show(<RunScreen />);
    expect(await screen.findByText("1 passed, 1 failed, 1 flaky, 1 skipped")).toBeTruthy();
    // The icon alone does not say it to a screen reader.
    expect(screen.getByLabelText(/^Sign in, Passed/)).toBeTruthy();
    expect(screen.queryByText("Why it failed")).toBeNull();
    // The first failure is open, and closes with a tap.
    expect(screen.getByText("Button not found")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Place order, Failed, 1.2 s" }));
    expect(screen.queryByText("Button not found")).toBeNull();
    expect(screen.getByText("Passed on another try, 1.2 s")).toBeTruthy();
    expect(screen.getByText("Skipped")).toBeTruthy();
    // A newer server may name a status this build does not know.
    expect(screen.getByText("New kind")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Open full report" }));
    expect(WebBrowser.openBrowserAsync).toHaveBeenCalledWith("https://app.supercheck.io/report/run/r1");
  });

  it("shortens a long list, but never hides a failed test, and says when the report has more", async () => {
    mockParams.id = "r1";
    const tests = [...Array.from({ length: 14 }, (_, n) => test(`broken ${n}`, "failed")), ...Array.from({ length: 86 }, (_, n) => test(`fine ${n}`, "passed"))];
    serve(ALL, { "/api/mobile/runs/r1": { ...run, report: { counts: { failed: 14, flaky: 0, passed: 200, skipped: 0 }, tests }, reportPath: null } });
    await show(<RunScreen />);
    expect(await screen.findByText("broken 13")).toBeTruthy();
    expect(screen.queryByText("fine 0")).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Show 100 tests" }));
    expect(screen.getByText("fine 85")).toBeTruthy();
    expect(screen.getByText("The first 100 of 214 tests. The full report has them all.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open full report" })).toBeNull();
  });

  it("keeps the reason and counts when the report cannot be read", async () => {
    mockParams.id = "r1";
    serve(ALL, { "/api/mobile/runs/r1": { ...run, failures: [], report: null, reportPath: null } });
    await show(<RunScreen />);
    expect(await screen.findByText("1 failed")).toBeTruthy();
    expect(screen.getByText("1 passed, 1 failed")).toBeTruthy();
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

const HOUR = 3_600_000;
const DAY = 86_400_000;
const iso = (date: Date) => date.toISOString();

function scheduleData(change: Partial<OnCall["schedules"][number]> = {}): OnCall["schedules"][number] {
  const now = Date.now();
  const end = new Date(now);
  end.setDate(end.getDate() + 3);
  end.setHours(15, 0, 0, 0);
  const endsAt = iso(end);
  const startsAt = iso(new Date(now - HOUR));
  return {
    id: "s1",
    name: "Payments",
    timezone: "UTC",
    onCallNow: { person: { id: "me", name: "Maya" }, startsAt, endsAt, cover: false },
    next: null,
    project: { id: "p1", name: "Storefront" },
    canCover: true,
    mine: [{ startsAt, endsAt, then: { id: "sam", name: "Sam" } }],
    ...change,
  };
}

/** Where cover is sent: with the shift as it was on screen, so the server can refuse one that changed since. */
const shownPath = ({ person, startsAt, endsAt, coverId }: { person: string; startsAt: string; endsAt: string; coverId?: string }) =>
  `/api/on-call/schedules/s1/covers?shownUserId=${person}&shownFrom=${encodeURIComponent(startsAt)}&shownTo=${encodeURIComponent(endsAt)}${coverId === undefined ? "" : `&shownCoverId=${coverId}`}`;

function calendarData(person = { id: "me", name: "Maya" }, coverId: string | null = null) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const after = new Date(today);
  after.setDate(after.getDate() + 2);
  const shiftStart = iso(new Date(today.getTime() - HOUR));
  const shiftEnd = iso(new Date(today.getTime() + 4 * DAY));
  const schedule: ScheduleDetail = {
    id: "s1",
    name: "Payments",
    timezone: "UTC",
    canCover: true,
    members: [{ id: "me", name: "Maya" }, { id: "sam", name: "Sam" }],
    covers: coverId ? [{ id: coverId, person, startsAt: shiftStart, endsAt: shiftEnd }] : [],
    onCallNow: { person, startsAt: shiftStart, endsAt: shiftEnd, cover: Boolean(coverId) },
    shifts: [{ person, startsAt: shiftStart, endsAt: shiftEnd, cover: Boolean(coverId) }],
  };
  return {
    schedule,
    calendar: { shifts: [{ person, startsAt: shiftStart, endsAt: shiftEnd, coverId, coveringFor: [] }], handovers: [] },
    tomorrow,
    after,
    shiftEnd,
  };
}

describe("On-call on the phone", () => {
  it("shows the on-call row and a phone warning while on call on Home", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] } });
    await show(<HomeScreen />);
    expect(await screen.findByText(/^On call until /)).toBeTruthy();
    expect(screen.getByText("Payments. Then Sam")).toBeTruthy();
    expect(screen.getByText("You are on call. Fix it in Settings")).toBeTruthy();
  });

  it("says so on Home when on-call could not be loaded", async () => {
    serve(ALL, {});
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: never) => {
      if (url.endsWith("/api/mobile/on-call")) throw new TypeError("Network request failed");
      return answer(url, options);
    });
    await show(<HomeScreen />);
    expect(await screen.findByText("On-call could not be loaded")).toBeTruthy();
    expect(screen.queryByText("All clear")).toBeNull();
    expect(screen.getByText("On-call could not be loaded. We keep trying.")).toBeTruthy();
  });

  it("shows a waiting incident from another project without saying all clear", async () => {
    serve(ALL, {
      "/api/mobile/home": home({ line: topLine(input({ waiting: { data: { here: [], elsewhere: true } } })) }),
      "/api/mobile/on-call": {
        waiting: [{ id: "i9", number: 9, title: "Payments failing", severity: "sev1", project: { id: "p2", name: "Billing" } }],
        schedules: [],
      },
    });
    await show(<HomeScreen />);
    expect(await screen.findByText("Waiting for you: Payments failing")).toBeTruthy();
    expect(screen.getByText("Storefront is working")).toBeTruthy();
    expect(screen.getByText("The incident above is in another project.")).toBeTruthy();
    expect(screen.queryByText("All clear")).toBeNull();
  });

  it("is not green while on-call knows of a page that Home does not yet", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [{ id: "i9", number: 9, title: "Payments failing", severity: "sev1", project: { id: "p1", name: "Storefront" } }], schedules: [] } });
    await show(<HomeScreen />);
    expect(await screen.findByText("Waiting for you: Payments failing")).toBeTruthy();
    expect(screen.getByText("Updating")).toBeTruthy();
    expect(screen.queryByText("All clear")).toBeNull();
  });

  it("does not say this project works while a page of it waits, whatever Home said of another one", async () => {
    const waiting = (id: string, projectId: string) => ({ id, number: 9, title: `Failing ${id}`, severity: "sev1", project: { id: projectId, name: "Billing" } });
    serve(ALL, {
      "/api/mobile/home": home({ line: topLine(input({ waiting: { data: { here: [], elsewhere: true } } })) }),
      "/api/mobile/on-call": { waiting: [waiting("i9", "p2"), waiting("i8", "p1")], schedules: [] },
    });
    await show(<HomeScreen />);
    expect(await screen.findByText("Waiting for you: Failing i8")).toBeTruthy();
    expect(screen.getByText("Updating")).toBeTruthy();
    expect(screen.queryByText("Storefront is working")).toBeNull();
  });

  it("does not let an amber sentence say all works above a page Home does not know yet", async () => {
    serve(ALL, {
      "/api/mobile/home": home({ line: LINES.job_failed }),
      "/api/mobile/on-call": { waiting: [{ id: "i9", number: 9, title: "Payments failing", severity: "sev1", project: { id: "p1", name: "Storefront" } }], schedules: [] },
    });
    await show(<HomeScreen />);
    expect(await screen.findByText("Waiting for you: Payments failing")).toBeTruthy();
    expect(screen.getByText("Updating")).toBeTruthy();
    expect(screen.queryByText(/Everything/)).toBeNull();
  });

  it("keeps a sentence that already knows of the page's incident", async () => {
    serve(ALL, {
      "/api/mobile/home": home({ line: LINES.checks_stopped, incidents: { open: [row], resolved: [] } }),
      "/api/mobile/on-call": { waiting: [{ id: row.id, number: row.number, title: row.title, severity: row.severity, project: { id: "p1", name: "Storefront" } }], schedules: [] },
    });
    await show(<HomeScreen />);
    expect(await screen.findByText("No fresh results")).toBeTruthy();
    expect(screen.queryByText("Updating")).toBeNull();
  });

  it.each([[true, 1], [false, 0]])("suggests telling customers it is fixed only when the server says it works (%s)", async (works, count) => {
    serve(ALL, { "/api/mobile/home": home({ works, line: works ? LINES.open_update : LINES.unchecked, statusPages: [{ id: "page", name: "Shop status", incident: { id: "p", name: "Checkout outage", status: "investigating" } }] }) });
    await show(<HomeScreen />);
    expect(await screen.findByText("Checkout outage")).toBeTruthy();
    expect(screen.queryAllByText(/Tell customers it is fixed/)).toHaveLength(count);
  });

  it("says you were paged for the newest open incident, and does not list it a second time", async () => {
    serve(ALL, {
      "/api/mobile/home": home({ line: topLine(input(worst())), incidents: { open: [row], resolved: [] } }),
      "/api/mobile/on-call": {
        waiting: [{ id: row.id, number: row.number, title: row.title, severity: row.severity, project: { id: "p1", name: "Storefront" } }],
        schedules: [],
      },
    });
    await show(<HomeScreen />);
    expect(await screen.findByText("You were paged. Nobody has acknowledged it yet.")).toBeTruthy();
    expect(screen.queryByText("Waiting for you: Checkout fails")).toBeNull();
  });

  it("says nothing about on-call without a shift", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [] } });
    await show(<HomeScreen />);
    expect(await screen.findByText("All clear")).toBeTruthy();
    expect(screen.queryByText(/On call/)).toBeNull();
    expect(screen.queryByText(/Waiting for you/)).toBeNull();
  });

  it("hands a shift over with the right times", async () => {
    const data = scheduleData();
    serve(ALL, {
      "/api/mobile/on-call": { waiting: [], schedules: [data] },
      "/api/on-call/people": { people: [{ id: "me", name: "Maya", inProject: true }, { id: "sam", name: "Sam", inProject: true }, { id: "out", name: "Out", inProject: false }] },
    });
    await show(<OnCallScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Hand over" }));
    expect(screen.queryByRole("button", { name: "Out" })).toBeNull();
    await fireEvent.press(await screen.findByRole("button", { name: "Sam" }));
    await fireEvent.press(await screen.findByRole("button", { name: "Hand over to Sam" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: shownPath({ person: "me", startsAt: data.onCallNow!.startsAt, endsAt: data.onCallNow!.endsAt }),
      body: { userId: "sam", endsAt: data.onCallNow!.endsAt },
    });
    const body = sent[0]!.body as { startsAt: string };
    expect(Math.abs(Date.parse(body.startsAt) - Date.now())).toBeLessThan(60_000);
  });

  it("acknowledges all the incidents it shows, each in its own project, and names one that was refused", async () => {
    const waiting = [
      { id: "i1", runId: "r1", number: 1, title: "Checkout fails", severity: "sev1", project: { id: "p1", name: "Storefront" } },
      { id: "i2", number: 2, title: "Payments failing", severity: "sev2", project: { id: "p2", name: "Billing" } },
    ];
    serve(ALL, { "/api/mobile/on-call": { waiting, schedules: [] } });
    const answer = fetchMock.getMockImplementation()!;
    const projects: string[] = [];
    fetchMock.mockImplementation(async (url: string, options: { method: string; headers?: Record<string, string> }) => {
      if (options.method === "GET") return answer(url, options);
      projects.push(JSON.stringify(options.headers));
      await answer(url, options);
      return url.includes("i2") ? { ok: false, status: 404, text: async () => JSON.stringify({ error: "Incident not found" }) } : { ok: true, status: 200, text: async () => "{}" };
    });

    await show(<OnCallScreen />);

    await fireEvent.press(await screen.findByRole("button", { name: "Acknowledge all" }));
    expect(await screen.findByText("Not acknowledged: #2. Open it and try again.")).toBeTruthy();
    expect(sent.map(({ path }) => path)).toEqual(["/api/sre/incidents/i1/acknowledge?runId=r1", "/api/sre/incidents/i2/acknowledge"]);
    expect(projects[0]).toContain("p1");
    expect(projects[1]).toContain("p2");
  });

  it("lists an incident they are asked about as a question", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [{ id: "i1", asked: true, number: 1, title: "Checkout fails", severity: "sev1", project: { id: "p1", name: "Storefront" } }], schedules: [] } });
    await show(<OnCallScreen />);
    expect(await screen.findByText("Still working on this? Checkout fails")).toBeTruthy();
  });

  it("acknowledges every incident of a long list", async () => {
    const waiting = Array.from({ length: 51 }, (_, i) => ({ id: `w${i}`, number: i, title: "Down", severity: "sev1", project: { id: "p1", name: "Storefront" } }));
    serve(ALL, { "/api/mobile/on-call": { waiting, schedules: [] } });
    await show(<OnCallScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Acknowledge all" }));
    expect(await screen.findByText("Acknowledged. Reminders stop.")).toBeTruthy();
    expect(sent).toHaveLength(51);
  });

  it.each([["r1", now, `?opening=${encodeURIComponent(now)}`], ["r1", undefined, "?runId=r1"], [undefined, undefined, ""]])("acknowledges the outage the incident shows (%s, %s), whatever paging says", async (runId, openingAt, sentRun) => {
    serve(ALL, { "/api/mobile/incidents/i1": incident({ runId, openingAt }), "/api/sre/incidents/i1/paging": { paging: { runId: "r2", status: "paging", position: 1, pagedNow: { person: { id: "me", name: "Maya" }, channel: null }, next: { at: new Date(Date.now() + 300_000).toISOString(), type: "user", name: "Sam" } } } });
    await show(<IncidentScreen />);
    await screen.findByText(/Alerting you/);
    await fireEvent.press(screen.getByRole("button", { name: "Acknowledge" }));
    await waitFor(() => expect(sent.map(({ path }) => path)).toEqual([`/api/sre/incidents/i1/acknowledge${sentRun}`]));
  });

  it("says who has it when someone else was first", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident({ runId: "r1" }) });
    mockResult = { success: true, alreadyAcknowledged: true, acknowledgedBy: "Sam" };
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Acknowledge" }));
    expect(await screen.findByText("Already acknowledged by Sam.")).toBeTruthy();
  });

  it("names the ones without an answer at once, also while nothing else can be read", async () => {
    const waiting = [1, 2].map((number) => ({ id: `i${number}`, number, title: `Outage ${number}`, severity: "sev1", project: { id: "p1", name: "Storefront" } }));
    serve(ALL, { "/api/mobile/on-call": { waiting, schedules: [] } });
    await show(<OnCallScreen />);
    const button = await screen.findByRole("button", { name: "Acknowledge all" });
    fetchMock.mockImplementation((_url: string, options: { method: string }) => (options.method === "GET" ? new Promise(() => undefined) : Promise.reject(new TypeError("Network request failed"))));
    await fireEvent.press(button);
    expect(await screen.findByText("Could not confirm: #1, #2. If still listed, acknowledge again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Acknowledge all" })).toBeEnabled();
  });

  it("tells incidents with the same number apart, and answers at once after a gateway error", async () => {
    const waiting = [["i1", "Shop"], ["i2", "Bank"]].map(([id, name]) => ({ id, number: 7, title: "Outage", severity: "sev1", project: { id: `p-${id}`, name } }));
    serve(ALL, { "/api/mobile/on-call": { waiting, schedules: [] } });
    await show(<OnCallScreen />);
    const button = await screen.findByRole("button", { name: "Acknowledge all" });
    fetchMock.mockImplementation(async (url: string, options: { method: string }) =>
      options.method === "GET" ? new Promise(() => undefined)
        : url.includes("i1") ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, acknowledgedBy: "Sam" }) }
        : { ok: false, status: 502, text: async () => "<html>Bad gateway</html>" });
    await fireEvent.press(button);
    expect(await screen.findByText("Could not confirm: #7 in Bank. If still listed, acknowledge again. Already acknowledged: #7 in Shop by Sam.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Acknowledge all" })).toBeEnabled();
  });

  it("says who already had one of them", async () => {
    const waiting = [1, 2].map((number) => ({ id: `i${number}`, number, title: `Outage ${number}`, severity: "sev1", project: { id: "p1", name: "Storefront" } }));
    serve(ALL, { "/api/mobile/on-call": { waiting, schedules: [] } });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: { method: string }) =>
      options.method === "POST" && url.includes("i1") ? { ok: true, status: 200, text: async () => JSON.stringify({ success: true, alreadyAcknowledged: true, acknowledgedBy: "Sam" }) } : answer(url, options));
    await show(<OnCallScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Acknowledge all" }));
    expect(await screen.findByText("Already acknowledged: #1 by Sam. The others are acknowledged now.")).toBeTruthy();
  });

  it("does not say that a schedule pages nobody from an old answer, nor of their own schedule", async () => {
    const own = scheduleData();
    const other = { ...own, id: "s2", name: "Primary" };
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [own] }, "/api/on-call/schedules": { schedules: [own, other].map((schedule) => ({ ...schedule, usedBy: [], usedByOthers: false })) } });
    await show(<OnCallScreen />);
    await screen.findByText("Primary");
    expect(screen.getAllByText(/Pages nobody/)).toHaveLength(1);
    delete answers["/api/on-call/schedules"];
    await act(() => client.invalidateQueries());
    expect(await screen.findByText("Schedules could not be loaded")).toBeTruthy();
    expect(screen.queryByText(/Pages nobody/)).toBeNull();
  });

  it("says one end for a colleague's shifts that follow each other", async () => {
    const sam = { id: "sam", name: "Sam" };
    const at = (days: number) => iso(new Date(new Date().setHours(9, 0, 0, 0) + days * DAY));
    const shift = (person: { id: string; name: string }, from: number) => ({ person, startsAt: at(from), endsAt: at(from + 1), cover: false });
    const shifts = [shift(sam, 0), shift(sam, 1), shift({ id: "me", name: "Maya" }, 2)];
    serve(ALL, { "/api/on-call/schedules": { schedules: [{ id: "s2", name: "Primary", onCallNow: shifts[0], usedBy: [{ id: "p1", skipped: [] }], shifts }] } });
    await show(<OnCallScreen />);
    expect(await screen.findByText(`Sam until ${shiftTime(at(2))}`)).toBeTruthy();
  });

  it("shows that it loads to someone without a shift, until the schedules answer", async () => {
    serve(ALL, {});
    const answer = fetchMock.getMockImplementation()!;
    let respond!: () => void;
    const pending = new Promise<void>((resolve) => { respond = resolve; });
    let asked = false;
    fetchMock.mockImplementation(async (url: string, options: never) => {
      if (url.endsWith("/api/on-call/schedules")) { asked = true; await pending; }
      return answer(url, options);
    });
    await show(<OnCallScreen />);
    await waitFor(() => expect(asked).toBe(true));
    expect(screen.getByLabelText("Loading")).toBeTruthy();
    await act(async () => respond());
    expect(await screen.findByText("No on-call schedule yet")).toBeTruthy();
    expect(screen.queryByLabelText("Loading")).toBeNull();
  });

  it("says one end for shifts that follow each other, on the card and in the list", async () => {
    const data = scheduleData();
    const first = new Date(Date.parse(data.mine[0]!.endsAt!) - DAY).toISOString();
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [{ ...data, onCallNow: { ...data.onCallNow!, endsAt: first } }] } });
    await show(<OnCallScreen />);
    expect(await screen.findByText(`On call until ${shiftTime(data.mine[0]!.endsAt)}`)).toBeTruthy();
    expect(screen.getByText(`You until ${shiftTime(data.mine[0]!.endsAt)}`)).toBeTruthy();
  });

  it("says no end for someone who is alone on a schedule", async () => {
    const data = scheduleData();
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [{ ...data, mine: [{ ...data.mine[0]!, endsAt: null, then: null }] }] } });
    await show(<OnCallScreen />);
    expect(await screen.findByText("You are on call")).toBeTruthy();
    expect(screen.getByText("You")).toBeTruthy();
    expect(screen.queryByText(/until/)).toBeNull();
  });

  it("does not load for ever without a connection", async () => {
    serve(ALL, {});
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, staleTime: Infinity, refetchInterval: false } } });
    client.setQueryData(["me"], answers["/api/mobile/me"]);
    const { rerender } = await render(<QueryClientProvider client={client}><ToastProvider><HomeScreen /></ToastProvider></QueryClientProvider>);
    await waitFor(() => expect(client.getQueryCache().getAll().some(({ queryKey, state }) => queryKey[0] === "on-call" && state.data)).toBe(true));
    onlineManager.setOnline(false);
    try {
      await rerender(<QueryClientProvider client={client}><ToastProvider><OnCallScreen /></ToastProvider></QueryClientProvider>);
      expect(await screen.findByText("Schedules could not be loaded")).toBeTruthy();
      expect(screen.queryByLabelText("Loading")).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it.each([["On-call", OnCallScreen], ["Home", HomeScreen], ["Monitors", MonitorsScreen], ["an incident", IncidentScreen]])("says that there is no connection when the app starts without one: %s", async (_name, Tab) => {
    serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/monitors?page=1&limit=100": { data: [], pagination: { hasNextPage: false } } });
    onlineManager.setOnline(false);
    try {
      await show(<Tab />);
      expect(await screen.findByText("No connection. Check your network and try again.")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
      expect(screen.queryByLabelText("Loading")).toBeNull();
    } finally {
      await act(async () => onlineManager.setOnline(true));
    }
    // It goes on by itself.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
  });

  // The system does not always say that there is no connection.
  it("offers to try again when the account could not be loaded, which everything of a project waits for", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident() });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockRejectedValue(new TypeError("Network request failed"));
    await show(<IncidentScreen />);
    const again = await screen.findByRole("button", { name: "Try again" });
    fetchMock.mockImplementation(answer);
    await fireEvent.press(again);
    expect(await screen.findByText("Checkout fails")).toBeTruthy();
  });

  it("warns that a schedule no policy uses pages nobody, unless a project out of sight may use it", async () => {
    const { onCallNow } = scheduleData();
    const list = (usedByOthers?: boolean) => ({ "/api/on-call/schedules": { schedules: [{ id: "s2", name: "Primary", onCallNow, usedBy: [], usedByOthers }] } });
    serve(ALL, list(false));
    const view = await show(<OnCallScreen />);
    // The warning comes last, so on a small phone two lines would cut it off.
    expect((await screen.findByText(/Pages nobody: no escalation policy uses it/)).props.numberOfLines).toBeGreaterThanOrEqual(6);
    await view.unmount();
    for (const others of [true, undefined]) {
      serve(ALL, list(others));
      const next = await show(<OnCallScreen />);
      await screen.findByText("Primary");
      expect(screen.queryByText(/Pages nobody/)).toBeNull();
      await next.unmount();
    }
  });

  it("offers no Acknowledge all for a single incident", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [{ id: "i1", number: 1, title: "Checkout fails", severity: "sev1", project: { id: "p1", name: "Storefront" } }], schedules: [] } });

    await show(<OnCallScreen />);

    expect(await screen.findByText("Waiting for you: Checkout fails")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Acknowledge all" })).toBeNull();
  });

  it("marks who can only be paged by email when handing a shift over", async () => {
    serve(ALL, {
      "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] },
      "/api/on-call/people": {
        people: [
          { id: "me", name: "Maya", inProject: true },
          { id: "sam", name: "Sam", inProject: true, emailOnly: true },
          { id: "priya", name: "Priya", inProject: true },
        ],
      },
    });
    await show(<OnCallScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Hand over" }));
    expect(await screen.findByRole("button", { name: "Sam, Email only, no phone to wake them" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Priya" })).toBeTruthy();
  });

  it("offers to cover only one day of a longer shift in the calendar", async () => {
    const { schedule, calendar, tomorrow, after } = calendarData();
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    serve(ALL, {
      "/api/on-call/schedules/s1": { schedule },
      "/api/on-call/schedules/s1/calendar*": calendar,
      "/api/on-call/people": { people: [{ id: "me", name: "Maya", inProject: true }, { id: "sam", name: "Sam", inProject: true }] },
    });
    await show(<ScheduleScreen />);
    const dayLabel = new RegExp(tomorrow.toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "long" }));
    await fireEvent.press(await screen.findByRole("button", { name: dayLabel }));
    expect(await screen.findByRole("button", { name: "Hand over" })).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Hand over" }));
    expect(await screen.findByText(/^Only /)).toBeTruthy();
    await fireEvent.press(await screen.findByRole("button", { name: "Sam" }));
    await fireEvent.press(await screen.findByRole("button", { name: "Hand over to Sam" }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: shownPath({ ...calendar.shifts[0]!, person: "me", coverId: "" }),
      body: { userId: "sam", startsAt: iso(tomorrow), endsAt: iso(after) },
    });
  });

  it("takes over someone else's shift from the calendar", async () => {
    const sam = { id: "sam", name: "Sam" };
    const { schedule, calendar, shiftEnd } = calendarData(sam);
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    serve(ALL, { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar });
    await show(<ScheduleScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Take over" }));
    expect(await screen.findByText("Take over from Sam")).toBeTruthy();
    const buttons = screen.getAllByRole("button", { name: "Take over" });
    await fireEvent.press(buttons[buttons.length - 1]!);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: shownPath({ ...calendar.shifts[0]!, person: "sam", coverId: "" }),
      body: { userId: "me", endsAt: shiftEnd },
    });
  });

  it("reads the shift again before a refused hand over closes, so it cannot be sent again from the old one", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] }, "/api/on-call/people": { people: [{ id: "sam", name: "Sam", inProject: true }] } });
    await show(<OnCallScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Hand over" }));
    await fireEvent.press(await screen.findByText("Sam"));
    let respond!: () => void;
    const pending = new Promise<void>((resolve) => { respond = resolve; });
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: { method: string }) => {
      if (options.method !== "GET") return { ok: false, status: 409, text: async () => JSON.stringify({ error: "The shift changed" }) };
      await pending;
      return answer(url, options);
    });
    const send = screen.getAllByRole("button", { name: /^Hand over/ }).at(-1)!;
    await fireEvent.press(send);
    expect(screen.queryByText("The shift changed")).toBeNull();
    await act(async () => respond());
    expect(await screen.findByText("The shift changed")).toBeTruthy();
  });

  it("closes hand over when the shift changed meanwhile", async () => {
    const { schedule, calendar } = calendarData({ id: "sam", name: "Sam" });
    Object.assign(mockParams, { id: "s1", projectId: "p1" });
    serve(ALL, { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar });
    await show(<ScheduleScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Take over" }));
    const get = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation((url: string, options: { method: string }) => options.method === "GET" ? get(url, options) : Promise.resolve({ ok: false, status: 409, text: async () => JSON.stringify({ error: "This shift has changed" }) }));
    const buttons = screen.getAllByRole("button", { name: "Take over" });
    await fireEvent.press(buttons[buttons.length - 1]!);
    expect(await screen.findByText("This shift has changed")).toBeTruthy();
    expect(screen.queryByText("Take over from Sam")).toBeNull();
  });

  it("removes cover from the calendar", async () => {
    const { schedule, calendar } = calendarData({ id: "sam", name: "Sam" }, "c1");
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    serve(ALL, { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar });
    await show(<ScheduleScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Remove cover" }));
    expect(await screen.findByText(/The rotation, or other cover, applies again/)).toBeTruthy();
    expect(sent).toEqual([]);
    await fireEvent.press(screen.getAllByRole("button", { name: "Remove cover" }).at(-1)!);
    await waitFor(() => expect(sent).toEqual([{ method: "DELETE", path: "/api/on-call/schedules/s1/covers/c1", body: undefined }]));
  });

  it("keeps cover when Keep it is chosen", async () => {
    const { schedule, calendar } = calendarData({ id: "sam", name: "Sam" }, "c1");
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    serve(ALL, { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar });
    await show(<ScheduleScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Remove cover" }));
    await fireEvent.press(await screen.findByRole("button", { name: "Keep it" }));
    await waitFor(() => expect(screen.queryByText(/The rotation, or other cover, applies again/)).toBeNull());
    expect(sent).toEqual([]);
  });

  it("shows no cover buttons without permission", async () => {
    const { schedule, calendar } = calendarData({ id: "sam", name: "Sam" }, "c1");
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    // The server decides: a role that may update incidents is not enough for a schedule of another project.
    serve(ALL, { "/api/on-call/schedules/s1": { schedule: { ...schedule, canCover: false } }, "/api/on-call/schedules/s1/calendar*": calendar });
    const view = await show(<ScheduleScreen />);
    await screen.findByText("Sam, cover");
    for (const name of ["Hand over", "Take over", "Remove cover"]) expect(screen.queryByRole("button", { name })).toBeNull();
    await view.unmount();

    serve(NONE, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData({ canCover: false })] } });
    await show(<OnCallScreen />);
    expect(await screen.findByText(/^On call until /)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hand over" })).toBeNull();
  });

  it("offers a retry when on-call cannot be loaded", async () => {
    serve(ALL, {});
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: never) => (url.endsWith("/api/mobile/on-call") ? { ok: false, status: 500, text: async () => "{}" } : answer(url, options)));
    await show(<OnCallScreen />);
    expect(await screen.findByText("This could not be loaded")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says what on-call is and who sets it up when there is no schedule", async () => {
    serve(ALL, {});
    await show(<OnCallScreen />);
    expect(await screen.findByText("No on-call schedule yet")).toBeTruthy();
    expect(screen.getByText(/An owner or admin sets it up on the web/)).toBeTruthy();
  });

  it("shows who is on call to someone who is on no schedule", async () => {
    const { onCallNow } = scheduleData();
    serve(ALL, { "/api/on-call/schedules": { schedules: [{ id: "s2", name: "Primary", onCallNow: { ...onCallNow!, person: { id: "sam", name: "Sam" } } }] } });
    await show(<OnCallScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /Primary.*Sam until/ }));
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: "/schedule/[id]", params: { id: "s2", projectId: "p1" } });
    expect(screen.queryByText("No on-call schedule yet")).toBeNull();
    expect(screen.queryByText("This phone will wake you")).toBeNull();
  });

  it("lists a schedule once, and keeps one's own when the others cannot be loaded", async () => {
    const data = scheduleData();
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [data] }, "/api/on-call/schedules": { schedules: [{ id: "s1", name: "Payments", onCallNow: data.onCallNow }] } });
    const view = await show(<OnCallScreen />);
    await waitFor(() => expect(screen.getAllByRole("button", { name: /^Payments.*until/ })).toHaveLength(1));
    await view.unmount();

    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [data] }, "/api/on-call/schedules": undefined });
    await show(<OnCallScreen />);
    expect(await screen.findByText("Schedules could not be loaded")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Payments.*until/ })).toBeTruthy();
    expect(screen.queryByText("No on-call schedule yet")).toBeNull();
  });

  it("says when the other schedules, or on-call itself, stopped loading after an answer", async () => {
    const { onCallNow } = scheduleData();
    serve(ALL, { "/api/on-call/schedules": { schedules: [{ id: "s2", name: "Primary", onCallNow }] } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchInterval: false } } });
    await render(<QueryClientProvider client={client}><ToastProvider><OnCallScreen /></ToastProvider></QueryClientProvider>);
    await screen.findByText("Primary");
    delete answers["/api/on-call/schedules"];
    delete answers["/api/mobile/on-call"];
    await act(() => client.invalidateQueries({ queryKey: ["on-call"] }));
    expect(await screen.findByText(/Who is on call may be out of date/)).toBeTruthy();
    expect(screen.getByText(/Could not update/)).toBeTruthy();
    expect(screen.queryByText("On-call is not available")).toBeNull();
  });

  it("is not blank when the account cannot be loaded", async () => {
    serve(ALL, { "/api/mobile/me": undefined });
    await show(<OnCallScreen />);
    expect(await screen.findByText("This could not be loaded")).toBeTruthy();
  });

  it("never shows a schedule as another project answered it", async () => {
    const { schedule, calendar } = calendarData({ id: "sam", name: "Sam" }, "c1");
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    serve(ALL, { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchInterval: false } } });
    const open = () => render(<QueryClientProvider client={client}><ToastProvider><ScheduleScreen /></ToastProvider></QueryClientProvider>);
    const first = await open();
    await screen.findByRole("button", { name: "Remove cover" });
    await first.unmount();

    mockParams.projectId = "p2";
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    await open();
    expect(screen.queryByRole("button", { name: "Remove cover" })).toBeNull();
    expect(screen.queryByText("Sam, cover")).toBeNull();
  });

  it("changes no cover while what is on screen could not be read again", async () => {
    const { schedule, calendar } = calendarData();
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] }, "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar });
    const view = await show(<ScheduleScreen />);
    await screen.findByRole("button", { name: "Hand over" });
    expect(screen.queryByText(/so cover cannot be changed/)).toBeNull();
    delete answers["/api/on-call/schedules/s1/calendar*"];
    await act(() => client.invalidateQueries({ queryKey: ["on-call"] }));
    expect(await screen.findByText(/so cover cannot be changed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Hand over" })).toBeNull();
    await view.unmount();

    await show(<OnCallScreen />);
    expect((await screen.findByRole("button", { name: "Hand over" })).props.accessibilityState.disabled).toBeFalsy();
    delete answers["/api/mobile/on-call"];
    await act(() => client.invalidateQueries({ queryKey: ["on-call"] }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Hand over" }).props.accessibilityState.disabled).toBe(true));
  });

  it("shows on a picked day only the hours of that day", async () => {
    const { schedule, calendar, after } = calendarData();
    const change = new Date(after.getTime() + 9 * HOUR);
    const [first] = calendar.shifts;
    mockParams.id = "s1";
    mockParams.projectId = "p1";
    serve(ALL, { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": { ...calendar, shifts: [{ ...first!, endsAt: iso(change) }, { ...first!, person: { id: "sam", name: "Sam" }, startsAt: iso(change) }] } });
    await show(<ScheduleScreen />);
    expect(await screen.findByText("All day")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: new RegExp(after.toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "long" })) }));
    expect(screen.getByText(/^Until /)).toBeTruthy();
    expect(screen.getByText(/^From /)).toBeTruthy();
  });

  it("shows how much of the shift is left, the steps of the project and the recent pages", async () => {
    const page = (change: object) => ({ id: "d1", at: now, step: 1, person: { id: "me", name: "Maya" }, channel: null, incident: { id: "i1", number: 142, title: "Checkout fails" }, methods: ["push", "email"], acknowledged: true, ...change });
    serve(ALL, {
      "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] },
      "/api/on-call/schedules": { schedules: [{ ...scheduleData(), usedBy: [{ id: "p1", name: "Shop", skipped: [] }] }] },
      "/api/on-call/policies": { policies: [
        { id: "e3", name: "Unused", repeatCount: 0, wholeProject: false, services: [], steps: [{ targetType: "channel", targetId: "c", waitMinutes: 5, targetName: "Slack" }] },
        { id: "e2", name: "Search only", repeatCount: 0, wholeProject: false, services: [{ id: "v", name: "Search" }], steps: [{ targetType: "channel", targetId: "c", waitMinutes: 5, targetName: "Slack" }] },
        { id: "e1", name: "Production", repeatCount: 1, wholeProject: true, services: [], steps: [{ targetType: "schedule", targetId: "s1", waitMinutes: 5, targetName: "Payments" }, { targetType: "user", targetId: "sam", waitMinutes: 10, targetName: "Sam" }] },
      ] },
      "/api/mobile/on-call/pages": { pages: [page({}), page({ id: "d2", person: { id: "sam", name: "Sam" }, methods: [], acknowledged: false }), page({ id: "d3", person: null, channel: { id: "c", name: "Slack" }, methods: ["chat"], acknowledged: null })] },
    });
    await show(<OnCallScreen />);
    expect(await screen.findByText(/^(2|3) days left$/)).toBeTruthy();
    expect(await screen.findByLabelText("Step 1, Payments, You are on call now, At once")).toBeTruthy();
    expect(screen.getByLabelText("Step 2, Sam, 5 min later")).toBeTruthy();
    expect(screen.getByLabelText("Repeat once, 10 min later")).toBeTruthy();
    expect(screen.getAllByText("Project admins")).toHaveLength(2);
    // The whole project's policy comes first.
    expect(screen.getAllByText(/^(Production|Search only)\. For /).map((node) => node.props.children)).toEqual(["Production. For the whole project", "Search only. For Search"]);
    expect(await screen.findByRole("button", { name: /^You, #142 Checkout fails, Phone, Email, .*Acknowledged$/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Sam, #142 Checkout fails, Not sent, .*Not acknowledged$/ })).toBeTruthy();
    const channel = screen.getByRole("button", { name: /^Slack, #142 Checkout fails, Channel, / });
    expect(channel.props.accessibilityLabel).not.toMatch(/cknowledged/);
    await fireEvent.press(channel);
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname: "/incident/[id]", params: { id: "i1" } });
  });

  it("does not name who is on call as paged in a project they cannot respond in", async () => {
    const schedule = scheduleData();
    serve(ALL, {
      "/api/mobile/on-call": { waiting: [], schedules: [schedule] },
      "/api/on-call/schedules": { schedules: [{ ...schedule, usedBy: [{ id: "p1", name: "Shop", skipped: [schedule.onCallNow!.person] }] }] },
      "/api/on-call/policies": { policies: [{ id: "e1", name: "Production", repeatCount: 0, wholeProject: true, services: [], steps: [{ targetType: "schedule", targetId: "s1", waitMinutes: 5, targetName: "Payments" }] }] },
    });
    await show(<OnCallScreen />);
    expect(await screen.findByLabelText("Step 1, Payments, At once")).toBeTruthy();
  });

  it("leaves the steps and recent pages out on a server that does not know them", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] } });
    await show(<OnCallScreen />);
    await screen.findByText("Who is on call");
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/api/mobile/on-call/pages"))).toBe(true));
    expect(screen.queryByText("Recent pages")).toBeNull();
    expect(screen.queryByText("Who is paged")).toBeNull();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
  });

  it("asks for on-call once when pulled down", async () => {
    serve(ALL, {});
    await show(<OnCallScreen />);
    await screen.findByText("No on-call schedule yet");
    fetchMock.mockClear();
    const [list] = screen.container.queryAll((node) => Boolean(node.props.refreshControl));
    await act(async () => list!.props.refreshControl.props.onRefresh());
    const asked = fetchMock.mock.calls.map(([url]) => String(url).replace("https://app.supercheck.io", ""));
    expect(asked.filter((path) => path === "/api/mobile/on-call")).toHaveLength(1);
    expect(asked).toEqual(expect.arrayContaining(["/api/on-call/schedules", "/api/on-call/policies", "/api/mobile/on-call/pages"]));
  });

  it("says there is no project instead of loading runs for ever", async () => {
    serve(ALL, { "/api/mobile/me": { user: { id: "me" }, device: {}, projects: [] } });
    await show(<RunsScreen />);
    expect(await screen.findByText("No project yet")).toBeTruthy();
    expect(screen.queryByLabelText("Loading")).toBeNull();
  });

  it("warns nobody about on-call on a server that has none", async () => {
    serve(ALL, { "/api/mobile/on-call": undefined });
    const onCall = await show(<OnCallScreen />);
    expect(await screen.findByText("On-call is not available")).toBeTruthy();
    expect(screen.queryByText("No on-call schedule yet")).toBeNull();
    await onCall.unmount();

    await show(<HomeScreen />);
    expect(await screen.findByText("All clear")).toBeTruthy();
    expect(screen.queryByText("On-call could not be loaded")).toBeNull();
  });

  it("shows who is being paged, passes to the next person and to someone else, and hides once acknowledged", async () => {
    const nextAt = iso(new Date(Date.now() + 180_000));
    const paging: { paging: Paging } = {
      paging: { status: "paging", position: 1, pagedNow: { person: { id: "me", name: "Maya" }, channel: null }, next: { at: nextAt, type: "schedule", name: "Sam" } },
    };
    const people = { people: [{ id: "me", name: "Maya", inProject: true }, { id: "sam", name: "Sam", inProject: true }, { id: "out", name: "Out", inProject: false }] };
    serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/sre/incidents/i1/paging": paging, "/api/on-call/people": people });
    const view = await show(<IncidentScreen />);
    expect(await screen.findByText(/Alerting you\. Sam is next in \d+ min\./)).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Pass to Sam" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: "/api/sre/incidents/i1/paging", body: { action: "escalate", position: 1 } }]));
    await view.unmount();

    sent = [];
    serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/sre/incidents/i1/paging": paging, "/api/on-call/people": people });
    const second = await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Someone else" }));
    expect(screen.queryByRole("button", { name: "Out" })).toBeNull();
    await fireEvent.press(await screen.findByRole("button", { name: "Sam" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path: "/api/sre/incidents/i1/paging", body: { action: "pass", userId: "sam" } }]));
    await second.unmount();

    sent = [];
    serve(ALL, {
      "/api/mobile/incidents/i1": incident({ displayStatus: "acknowledged", acknowledgedAt: now }),
      "/api/sre/incidents/i1/paging": paging,
    });
    await show(<IncidentScreen />);
    expect(await screen.findByText("Checkout fails")).toBeTruthy();
    expect(screen.queryByText(/Alerting you/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Pass to Sam" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Someone else" })).toBeNull();
  });

  it("passes on only the step that was on screen when the list was opened", async () => {
    const at = (position: number, name: string): { paging: Paging } => ({ paging: { status: "paging", runId: "r1", position, pagedNow: { person: { id: "me", name: "Maya" }, channel: null }, next: { at: iso(new Date(Date.now() + 180_000)), type: "schedule", name } } });
    const path = "/api/sre/incidents/i1/paging";
    serve(ALL, { "/api/mobile/incidents/i1": incident(), [path]: at(1, "Priya"), "/api/on-call/people": { people: [{ id: "sam", name: "Sam", inProject: true }] } });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Pass to Priya" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path, body: { action: "escalate", runId: "r1", position: 1 } }]));

    sent = [];
    await fireEvent.press(screen.getByRole("button", { name: "Someone else" }));
    await screen.findByRole("button", { name: "Sam" });
    answers[path] = at(2, "Lee");
    await act(() => client.invalidateQueries());
    expect(await screen.findByText(/Lee is next/)).toBeTruthy();
    const get = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: { method: string }) => {
      const answer = await get(url, options);
      return options.method === "GET" ? answer : { ok: false, status: 409, text: async () => JSON.stringify({ error: "The page has already moved on." }) };
    });
    await fireEvent.press(screen.getByRole("button", { name: "Sam" }));
    await waitFor(() => expect(sent).toEqual([{ method: "POST", path, body: { action: "pass", userId: "sam", runId: "r1", position: 1 } }]));
    expect(await screen.findByText("The page has already moved on.")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Pass it to")).toBeNull());
  });

  it("asks whoever acknowledged if they are still on it, and tells others who was asked", async () => {
    const paging = (id: string, name: string): { paging: Paging } => ({
      paging: { status: "acknowledged", position: 1, pagedNow: null, question: { person: { id, name } }, next: { at: iso(new Date(Date.now() + 240_000)), type: "schedule", name: "Priya" } },
    });
    const taken = incident({ displayStatus: "acknowledged", acknowledgedAt: now });
    serve(ALL, { "/api/mobile/incidents/i1": taken, "/api/sre/incidents/i1/paging": paging("me", "Maya") });
    const view = await show(<IncidentScreen />);
    expect(await screen.findByText(/^Still working on this\? Without an answer, Priya is alerted in \d+ min\.$/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Someone else" })).toBeNull();
    await fireEvent.press(screen.getByRole("button", { name: "Still on it" }));
    await waitFor(() => expect(sent.map(({ path }) => path)).toEqual(["/api/sre/incidents/i1/acknowledge"]));
    await view.unmount();

    serve(ALL, { "/api/mobile/incidents/i1": taken, "/api/sre/incidents/i1/paging": paging("sam", "Sam") });
    await show(<IncidentScreen />);
    expect(await screen.findByText(/^Sam was asked if they are still working on this\. Without an answer, Priya is alerted in \d+ min\.$/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Still on it" })).toBeNull();
  });

  it.each([
    [{ reason: "no_policy" }, "Nobody was paged. No escalation policy covers this incident."],
    [{ reason: "not_in_plan" }, "Nobody was paged. On-call is not in your plan."],
    [{ reason: "severity_not_paged", severity: "sev3" }, "Nobody was paged. SEV3 incidents don't page anyone in this project."],
    [{ reason: "opened_before_policy", policy: { name: "Production" } }, "Nobody was paged. It opened before the policy Production covered it."],
    [{ reason: "severity_lowered" }, "Nobody was paged before its severity was lowered."],
    [{ reason: "resolved", reopened: true }, "After it was reopened, nobody was paged before the incident was resolved."],
    [{ reason: "too_old" }, "Nobody was paged. Paging doesn't start for an incident that has been open for more than 2 days."],
  ])("says why nobody was paged: %j", async (notPaged, text) => {
    serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/sre/incidents/i1/paging": { paging: null, notPaged } });
    await show(<IncidentScreen />);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Someone else" })).toBeNull();
  });

  it("does not reopen the list of people by itself when a handled incident is reopened", async () => {
    const paging: Paging = { status: "paging", position: 1, pagedNow: { person: { id: "me", name: "Maya" }, channel: null }, next: { at: iso(new Date(Date.now() + 180_000)), type: "schedule", name: "Sam" } };
    const reload = async (data: ReturnType<typeof incident>) => {
      serve(ALL, { "/api/mobile/incidents/i1": data, "/api/sre/incidents/i1/paging": { paging }, "/api/on-call/people": { people: [] } });
      await act(() => client.invalidateQueries());
    };
    serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/sre/incidents/i1/paging": { paging }, "/api/on-call/people": { people: [] } });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Someone else" }));
    expect(await screen.findByText("Pass it to")).toBeTruthy();
    await reload(incident({ displayStatus: "resolved", resolvedAt: now }));
    await waitFor(() => expect(screen.queryByText("Pass it to")).toBeNull());
    await reload(incident());
    expect(await screen.findByText(/Alerting you/)).toBeTruthy();
    expect(screen.queryByText("Pass it to")).toBeNull();
  });

  it("says why nobody was paged once the incident is acknowledged or resolved too", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident({ displayStatus: "acknowledged", acknowledgedAt: now }), "/api/sre/incidents/i1/paging": { paging: null, notPaged: { reason: "acknowledged" } } });
    const view = await show(<IncidentScreen />);
    expect(await screen.findByText("Nobody was paged before the incident was acknowledged.")).toBeTruthy();
    await view.unmount();
    serve(ALL, { "/api/mobile/incidents/i1": incident({ displayStatus: "resolved", resolvedAt: now }), "/api/sre/incidents/i1/paging": { paging: null, notPaged: { reason: "resolved" } } });
    await show(<IncidentScreen />);
    expect(await screen.findByText("Nobody was paged before the incident was resolved.")).toBeTruthy();
  });

  it("says why the first page waits or reached nobody, and nothing for a reason it does not know", async () => {
    const held: Paging = { status: "paging", position: 0, pagedNow: null, next: { at: iso(new Date(Date.now() + 60_000)), type: "user", name: "Sam" } };
    const see = async (paging: Paging | null, notPaged: object | undefined) => {
      serve(ALL, { "/api/mobile/incidents/i1": incident(), "/api/sre/incidents/i1/paging": { paging, notPaged }, "/api/on-call/people": { people: [] } });
      return show(<IncidentScreen />);
    };
    let view = await see(held, { reason: "maintenance" });
    expect(await screen.findByText("Nobody has been paged yet. Paging waits until the maintenance ends.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Someone else" })).toBeTruthy();
    await view.unmount();
    view = await see(held, { reason: "checks_off" });
    expect(await screen.findByText("Nobody has been paged yet. Paging waits while every check behind this incident is paused or deleted.")).toBeTruthy();
    await view.unmount();
    view = await see({ ...held, status: "exhausted", next: null }, { reason: "nobody_reachable", policy: { name: "Production" } });
    expect(await screen.findByText("No step of Production reached anyone.")).toBeTruthy();
    await view.unmount();
    view = await see(held, { reason: "from_the_future" });
    expect(await screen.findByText("Alerting the person on call now.")).toBeTruthy();
    await view.unmount();
    await see(null, { reason: "from_the_future" });
    expect(await screen.findByText("Checkout fails")).toBeTruthy();
    expect(screen.queryByText(/paged/)).toBeNull();
  });

  it("names the schedule and time when signing out while on call", async () => {
    const data = scheduleData();
    const endsAt = data.mine[0]!.endsAt!;
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [data] } });
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /^Sign out/ }));
    expect(await screen.findByText("Sign out while on call?")).toBeTruthy();
    expect(screen.getByText(`You are on call for Payments until ${shiftTime(endsAt)}. This phone will not ring until you sign in again.`)).toBeTruthy();
  });

  it("asks you to stay signed in first while on call, and closes the sheet without a request", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] } });
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /^Sign out/ }));
    await screen.findByText("Sign out while on call?");
    const buttons = screen.getAllByRole("button", { name: /^(Stay signed in|Sign out)$/ });
    expect(buttons.map((button) => button.props.accessibilityLabel)).toEqual(["Stay signed in", "Sign out"]);
    await fireEvent.press(buttons[0]!);
    await waitFor(() => expect(screen.queryByText("Sign out while on call?")).toBeNull());
    expect(sent).toEqual([]);
  });

  it("still signs out from the sheet while on call", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [scheduleData()] } });
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /^Sign out/ }));
    await screen.findByText("Sign out while on call?");
    await fireEvent.press(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(sent).toEqual([{ method: "DELETE", path: "/api/mobile/device", body: undefined }]));
  });

  it("puts Sign out first when not on call", async () => {
    serve(ALL, { "/api/mobile/on-call": { waiting: [], schedules: [] } });
    await show(<SettingsScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: /^Sign out/ }));
    await screen.findByText("Sign out?");
    const buttons = screen.getAllByRole("button", { name: /^(Stay signed in|Sign out)$/ });
    expect(buttons.map((button) => button.props.accessibilityLabel)).toEqual(["Sign out", "Stay signed in"]);
  });

  it("marks who can only be paged by email when passing to someone else", async () => {
    const nextAt = iso(new Date(Date.now() + 180_000));
    const paging: { paging: Paging } = {
      paging: { status: "paging", position: 1, pagedNow: { person: { id: "me", name: "Maya" }, channel: null }, next: { at: nextAt, type: "schedule", name: "Priya" } },
    };
    serve(ALL, {
      "/api/mobile/incidents/i1": incident(),
      "/api/sre/incidents/i1/paging": paging,
      "/api/on-call/people": {
        people: [
          { id: "me", name: "Maya", inProject: true },
          { id: "sam", name: "Sam", inProject: true, emailOnly: true },
          { id: "priya", name: "Priya", inProject: true },
        ],
      },
    });
    await show(<IncidentScreen />);
    await fireEvent.press(await screen.findByRole("button", { name: "Someone else" }));
    expect(await screen.findByRole("button", { name: "Sam, Email only, no phone to wake them" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Priya" })).toBeTruthy();
  });
});

it("Alerts opens what an alert is about, and nothing for a kind this version does not know", async () => {
  const alert = { event: "created", projectId: "p1", projectName: "Storefront", body: "", severity: "sev1", createdAt: now };
  serve(ALL, {
    "/api/mobile/alerts": { alerts: [
      { ...alert, id: "a1", kind: "incident", targetId: "i1", title: "Checkout fails" },
      { ...alert, id: "a2", kind: "job", targetId: "r1", title: "Nightly tests" },
      { ...alert, id: "a3", kind: "monitor", targetId: "m1", title: "Orders API" },
      { ...alert, id: "a4", kind: "shift", targetId: "s1", title: "Your shift starts" },
    ] },
  });
  await show(<AlertsScreen />);
  expect(await screen.findByText(/last 7 days, up to 100 alerts/i)).toBeTruthy();
  for (const [name, pathname, id] of [[/Checkout fails/, "/incident/[id]", "i1"], [/Nightly tests/, "/run/[id]", "r1"], [/Orders API/, "/monitor/[id]", "m1"]] as const) {
    await fireEvent.press(await screen.findByRole("button", { name }));
    expect(mockRouter.push).toHaveBeenLastCalledWith({ pathname, params: { id } });
  }
  expect(screen.getByText("Your shift starts")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Your shift starts/ })).toBeNull();
});

it("Settings reports urgent alert readiness without promising to wake someone", () => {
  const device = { pushEnabled: true, breakThrough: true };
  expect(alertHealth({ permission: "granted", urgent: true }, device).title).not.toContain("will wake");
  expect(alertHealth({ permission: "granted", urgent: true }, device).ok).toBe(true);
  expect(alertHealth({ permission: "granted", urgent: false }, device).ok).toBe(false);
  expect(alertHealth({ permission: "blocked", urgent: true }, device).ok).toBe(false);
  expect(alertHealth({ permission: "granted", urgent: true }, { ...device, pushEnabled: false }).ok).toBe(false);
  expect(alertHealth({ permission: "granted", urgent: true }, { ...device, breakThrough: false }).ok).toBe(false);
});

// "Lost": the server did it, but its answer never arrived.
describe("A change without an answer", () => {
  const UNSURE = "We could not confirm that this went through. Check before you try again.";
  const get = (path: string) => fetchMock.mock.calls.filter(([url, options]) => (options as { method: string }).method === "GET" && String(url).endsWith(path)).length;
  const monitor = { id: "i1", name: "Orders API", target: "https://example.com", type: "http_request", status: "up", enabled: true, frequencyMinutes: 1, lastCheckAt: now, lastStatusChangeAt: now };
  const paged = { paging: { status: "paging", position: 1, pagedNow: { person: { id: "me", name: "Maya" }, channel: null }, next: { at: new Date(Date.now() + 180_000).toISOString(), type: "schedule", name: "Sam" } } };
  const taken = { displayStatus: "acknowledged", acknowledgedAt: now } as const;
  const people = { people: [{ id: "me", name: "Maya", inProject: true }, { id: "sam", name: "Sam", inProject: true }] };
  const calendarOf = (person: { id: string; name: string }, coverId?: string) => {
    const { schedule, calendar } = calendarData(person, coverId);
    return { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar, "/api/on-call/people": people };
  };
  const [maya, sam] = [{ id: "me", name: "Maya" }, { id: "sam", name: "Sam" }];

  it.each<[string, () => ReactElement, () => Record<string, unknown>, string, string[]]>([
    ["acknowledge", () => <IncidentScreen />, () => ({ "/api/mobile/incidents/i1": incident() }), "/api/mobile/incidents/i1", ["Acknowledge"]],
    ["resolve", () => <IncidentScreen />, () => ({ "/api/mobile/incidents/i1": incident(taken, "up") }), "/api/mobile/incidents/i1", ["Resolve", "Resolve incident"]],
    ["escalate", () => <IncidentScreen />, () => ({ "/api/mobile/incidents/i1": incident(), "/api/sre/incidents/i1/paging": paged }), "/api/sre/incidents/i1/paging", ["Pass to Sam"]],
    ["pass", () => <IncidentScreen />, () => ({ "/api/mobile/incidents/i1": incident(), "/api/sre/incidents/i1/paging": paged, "/api/on-call/people": people }), "/api/sre/incidents/i1/paging", ["Someone else", "Sam"]],
    ["check now", () => <MonitorScreen />, () => ({ "/api/monitors/i1": monitor }), "/api/monitors/i1", ["Check now"]],
    ["pause", () => <MonitorScreen />, () => ({ "/api/monitors/i1": monitor }), "/api/monitors/i1", ["Pause", "Pause monitor"]],
    ["resume", () => <MonitorScreen />, () => ({ "/api/monitors/i1": { ...monitor, status: "paused", enabled: false } }), "/api/monitors/i1", ["Resume"]],
    ["take over", () => <ScheduleScreen />, () => calendarOf(sam), "/api/on-call/schedules/s1", ["Take over", "Take over"]],
    ["hand over", () => <ScheduleScreen />, () => calendarOf(maya), "/api/on-call/schedules/s1", ["Hand over", "Sam", "Hand over to Sam"]],
    ["remove cover", () => <ScheduleScreen />, () => calendarOf(sam, "c1"), "/api/on-call/schedules/s1", ["Remove cover", "Remove cover"]],
  ])("does not say that it failed, and reads again: %s", async (name, screenOf, data, path, presses) => {
    if (screenOf().type === ScheduleScreen) Object.assign(mockParams, { id: "s1", projectId: "p1" });
    serve(ALL, data());
    await show(screenOf());
    for (const press of presses.slice(0, -1)) await fireEvent.press(await screen.findByRole("button", { name: press }));
    await screen.findAllByRole("button", { name: presses.at(-1) });
    loseAnswers();
    const before = get(path);
    await fireEvent.press(screen.getAllByRole("button", { name: presses.at(-1) }).at(-1)!);
    expect(await screen.findAllByText(UNSURE)).not.toHaveLength(0);
    expect(sent).toHaveLength(1);
    await waitFor(() => expect(get(path)).toBeGreaterThan(before));
  });

  it("assigns the same person when the same row is tapped again", async () => {
    const three = [...incident().people, { id: "zoe", name: "Zoe" }];
    serve(ALL, { "/api/mobile/incidents/i1": { ...incident(), people: three } });
    await show(<IncidentScreen />);
    await screen.findByText("Checkout fails");
    await openMenu();
    await fireEvent.press(await screen.findByRole("button", { name: /^Assign/ }));
    const rows = () => screen.getAllByRole("button", { name: /^(Me|Sam|Zoe)$/ });
    await screen.findByRole("button", { name: "Zoe" });
    loseAnswers(() => { answers["/api/mobile/incidents/i1"] = { ...incident({ assigneeUserId: "sam", assigneeName: "Sam" }), people: three }; });
    await fireEvent.press(rows()[1]!);
    expect(await screen.findAllByText(UNSURE)).not.toHaveLength(0);
    expect(await screen.findByText("Assigned to Sam.")).toBeTruthy();
    await fireEvent.press(rows()[1]!);
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map(({ body }) => body)).toEqual([{ assigneeUserId: "sam" }, { assigneeUserId: "sam" }]);
  });

  it("sends the same note again under the same id, and keeps its text", async () => {
    serve(ALL, { "/api/mobile/incidents/i1": incident() });
    await show(<IncidentScreen />);
    await screen.findByText("Checkout fails");
    await openMenu();
    await fireEvent.press(await screen.findByRole("button", { name: /^Add a note/ }));
    await fireEvent.changeText(await screen.findByLabelText("Note"), " Rolling back ");
    const net = loseAnswers();
    await fireEvent.press(screen.getByRole("button", { name: "Add note" }));
    expect(await screen.findByText(/^We could not confirm that this was added\./)).toBeTruthy();
    // A change now would be lost when the first try did arrive.
    expect(screen.getByLabelText("Note").props).toMatchObject({ value: " Rolling back ", editable: false });
    net.lost = false;
    await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Note added")).toBeTruthy();
    expect(sent.map(({ body }) => body)).toEqual([sent[0]!.body, { requestId: expect.stringMatching(/^uuid-/), text: "Rolling back" }]);
  });

  it("shows what the server has after a setting got no answer", async () => {
    serve(ALL, {});
    await show(<SettingsScreen />);
    const toggle = () => screen.getByRole("switch", { name: "Break through silent mode" });
    expect((await screen.findByRole("switch", { name: "Break through silent mode" })).props.value).toBe(true);
    const me = answers["/api/mobile/me"] as { device: object };
    loseAnswers(() => { answers["/api/mobile/me"] = { ...me, device: { ...me.device, breakThrough: false } }; });
    await fireEvent(toggle(), "valueChange", false);
    expect(await screen.findAllByText(UNSURE)).not.toHaveLength(0);
    await waitFor(() => expect(toggle().props.value).toBe(false));
  });

  // The server keeps the whole list of levels it gets, as the real one does.
  it.each(["after", "before"])("keeps every project's level when the third is chosen %s the second was saved", async (when) => {
    const names = ["Storefront", "Warehouse", "Billing"];
    serve(ALL, {});
    const me = answers["/api/mobile/me"] as { device: { projectLevels: Record<string, string> }; projects: object[] };
    me.projects = names.map((name, index) => ({ ...me.projects[0], id: `p${index + 1}`, name }));
    let stored = me.device;
    const waiting: (() => void)[] = [];
    const read = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, options: { method: string; body?: string }) => {
      if (options.method !== "PATCH") return read(url, options);
      stored = { ...stored, ...JSON.parse(options.body!) };
      const saved = JSON.stringify({ device: stored });
      await new Promise<void>((resolve) => waiting.push(resolve));
      return { ok: true, status: 200, text: async () => saved };
    });
    const answerNext = async () => {
      await waitFor(() => expect(waiting).not.toHaveLength(0));
      await act(async () => waiting.shift()!());
    };
    const turnOff = async (name: string) => {
      await fireEvent.press(await screen.findByRole("button", { name: new RegExp(`^${name}, (All incidents|Off)$`) }));
      await fireEvent.press(await screen.findByRole("button", { name: /^Off/ }));
    };
    await show(<SettingsScreen />);
    await turnOff("Storefront");
    await turnOff("Warehouse");
    await answerNext();
    if (when === "after") await answerNext();
    await turnOff("Billing");
    if (when === "before") await answerNext();
    await answerNext();
    expect(stored.projectLevels).toEqual({ p1: "off", p2: "off", p3: "off" });
  });

  it("moves back only the switch that failed while a newer change waits", async () => {
    serve(ALL, {});
    const me = answers["/api/mobile/me"] as { device: object };
    const toggle = (name: string) => screen.getByRole("switch", { name });
    const read = fetchMock.getMockImplementation()!;
    const waiting: ((answer: object) => void)[] = [];
    fetchMock.mockImplementation((url: string, options: { method: string }) => (options.method === "PATCH" ? new Promise((resolve) => waiting.push(resolve)) : read(url, options)));
    const answerNext = async (status: number, body: object) => {
      await waitFor(() => expect(waiting).not.toHaveLength(0));
      await act(async () => waiting.shift()!({ ok: status === 200, status, text: async () => JSON.stringify(body) }));
    };
    await show(<SettingsScreen />);
    await screen.findByRole("switch", { name: "Break through silent mode" });
    await fireEvent(toggle("Break through silent mode"), "valueChange", false);
    await fireEvent(toggle("When a job fails"), "valueChange", true);
    await answerNext(500, { error: "Could not save your settings" });
    await waitFor(() => expect(toggle("Break through silent mode").props.value).toBe(true));
    expect(toggle("When a job fails").props.value).toBe(true);
    await answerNext(200, { device: { ...me.device, jobFailures: true } });
    expect([toggle("Break through silent mode").props.value, toggle("When a job fails").props.value]).toEqual([true, true]);
  });

  it("says that the first of two quick changes failed", async () => {
    serve(ALL, {});
    const me = answers["/api/mobile/me"] as { device: object };
    const read = fetchMock.getMockImplementation()!;
    let saves = 0;
    fetchMock.mockImplementation(async (url: string, options: { method: string }) => {
      if (options.method !== "PATCH") return read(url, options);
      saves += 1;
      return saves === 1 ? { ok: false, status: 500, text: async () => JSON.stringify({ error: "Could not save your settings" }) } : { ok: true, status: 200, text: async () => JSON.stringify({ device: { ...me.device, jobFailures: true } }) };
    });
    await show(<SettingsScreen />);
    await screen.findByRole("switch", { name: "Break through silent mode" });
    await act(async () => {
      void fireEvent(screen.getByRole("switch", { name: "Break through silent mode" }), "valueChange", false);
      void fireEvent(screen.getByRole("switch", { name: "When a job fails" }), "valueChange", true);
    });
    expect(await screen.findAllByText(UNSURE)).not.toHaveLength(0);
    expect(saves).toBe(2);
  });

  it("keeps a project's level that is still being saved when the account is read meanwhile", async () => {
    serve(ALL, {});
    const me = answers["/api/mobile/me"] as { projects: object[] };
    me.projects = ["Storefront", "Warehouse"].map((name, index) => ({ ...me.projects[0], id: `p${index + 1}`, name }));
    const read = fetchMock.getMockImplementation()!;
    const bodies: object[] = [];
    fetchMock.mockImplementation((url: string, options: { method: string; body?: string }) => {
      if (options.method !== "PATCH") return read(url, options);
      bodies.push(JSON.parse(options.body!));
      return new Promise((resolve) => (bodies.length === 1 ? (answerFirst = () => resolve({ ok: true, status: 200, text: async () => JSON.stringify({ device: { ...(answers["/api/mobile/me"] as { device: object }).device, ...bodies[0] } }) })) : undefined));
    });
    let answerFirst = () => undefined as void;
    const turnOff = async (name: string) => {
      await fireEvent.press(await screen.findByRole("button", { name: new RegExp(`^${name}, (All incidents|Off)$`) }));
      await fireEvent.press(await screen.findByRole("button", { name: /^Off/ }));
    };
    await show(<SettingsScreen />);
    await turnOff("Storefront");
    await waitFor(() => expect(bodies).toHaveLength(1));
    // An alert arrives, and the account is read before the change is saved.
    await act(async () => client.refetchQueries({ queryKey: ["me"] }));
    await turnOff("Warehouse");
    await act(async () => answerFirst());
    await waitFor(() => expect(bodies).toHaveLength(2));
    expect(bodies[1]).toEqual({ projectLevels: { p1: "off", p2: "off" } });
  });

  it("does not read the settings again while a newer change waits", async () => {
    serve(ALL, {});
    await show(<SettingsScreen />);
    await screen.findByRole("switch", { name: "Break through silent mode" });
    const before = get("/api/mobile/me");
    const net = loseAnswers(() => { if (sent.length === 2) net.lost = false; });
    mockResult = { device: { breakThrough: false, jobFailures: true } };
    await act(async () => {
      void fireEvent(screen.getByRole("switch", { name: "Break through silent mode" }), "valueChange", false);
      void fireEvent(screen.getByRole("switch", { name: "When a job fails" }), "valueChange", true);
    });
    await waitFor(() => expect(sent).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole("switch", { name: "When a job fails" }).props.value).toBe(true));
    expect(screen.getByRole("switch", { name: "Break through silent mode" }).props.value).toBe(false);
    expect(get("/api/mobile/me")).toBe(before);
  });
});

it.each([["/api/mobile/home", HomeScreen], ["/api/sre/incidents?status=open", IncidentsScreen], ["/api/monitors?page=1&limit=100", MonitorsScreen]])("asks for the account once, not without end, when %s stays refused", async (path, Tab) => {
  serve(ALL, {});
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string, options: object) => (url.endsWith(path) ? { ok: false, status: 403, text: async () => JSON.stringify({ error: "Access denied" }) } : answer(url, options)));
  const asked = (address: string) => fetchMock.mock.calls.filter(([url]) => String(url).endsWith(address)).length;
  await show(<Tab />);
  await waitFor(() => expect(asked("/api/mobile/me")).toBe(2));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
  expect([asked("/api/mobile/me"), asked(path)]).toEqual([2, 1]);
});

it("reads the account again when a change is refused, as the role may be lower now", async () => {
  serve(ALL, {});
  await show(<SettingsScreen />);
  await screen.findByRole("switch", { name: "Break through silent mode" });
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string, options: { method: string }) => (options.method === "GET" ? answer(url, options) : { ok: false, status: 403, text: async () => JSON.stringify({ error: "Access denied" }) }));
  const asked = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/mobile/me")).length;
  const before = asked();
  // Any change does; this one is not about the account.
  await act(async () => { await client.getMutationCache().build(client, { mutationFn: () => api("/api/sre/incidents/i1/acknowledge", { method: "POST" }) }).execute(undefined).catch(() => undefined); });
  await waitFor(() => expect(asked()).toBe(before + 1));
});

it("Home leaves a project the person was removed from when it is pulled down", async () => {
  serve(ALL, {});
  const me = answers["/api/mobile/me"] as { projects: object[] };
  const [left] = me.projects;
  const other = { ...left, id: "p2", name: "Warehouse", isDefault: false };
  me.projects = [left!, other];
  await show(<HomeScreen />);
  expect(await screen.findByRole("button", { name: "Project Storefront. Switch project" })).toBeTruthy();
  await screen.findByText(sentence(LINES.clear.title, Date.now()));
  // Removed on the web: the account no longer lists it, and the server refuses it.
  answers["/api/mobile/me"] = { ...me, projects: [other] };
  const answer = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (url: string, options: { method: string; headers: Record<string, string> }) =>
    url.endsWith("/api/mobile/home") && options.headers["x-project-id"] === "p1" ? { ok: false, status: 403, text: async () => JSON.stringify({ error: "Access denied: You do not have access to the requested project." }) } : answer(url, options));
  const [list] = screen.container.queryAll((node) => Boolean(node.props.refreshControl));
  await act(async () => list!.props.refreshControl.props.onRefresh());
  await waitFor(() => expect(screen.getByRole("button", { name: /^Project / }).props.accessibilityLabel).toBe("Project Warehouse. Switch project"));
});

it("Home comes back by itself after the server was down when the app opened", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] });
  try {
    serve(ALL, {});
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async () => ({ ok: false, status: 503, text: async () => "" }));
    await show(<HomeScreen />);
    expect(await screen.findByText("This could not be loaded")).toBeTruthy();
    fetchMock.mockClear();
    await act(async () => { focusManager.setFocused(false); await jest.advanceTimersByTimeAsync(60_000); });
    // Behind another app it asks nothing.
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/mobile/me"))).toHaveLength(0);
    // Coming back to it reads once by itself, while the server is still down.
    await act(async () => { focusManager.setFocused(true); await jest.advanceTimersByTimeAsync(1_000); });
    expect(await screen.findByText("This could not be loaded")).toBeTruthy();
    fetchMock.mockImplementation(answer);
    await act(async () => { await jest.advanceTimersByTimeAsync(16_000); });
    expect(await screen.findByText(sentence(LINES.clear.title, Date.now()))).toBeTruthy();
    fetchMock.mockClear();
    await act(async () => { await jest.advanceTimersByTimeAsync(60_000); });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/api/mobile/me"))).toHaveLength(0);
  } finally {
    focusManager.setFocused(undefined);
    jest.useRealTimers();
  }
});

describe("Who has an incident", () => {
  const sam = { assigneeUserId: "sam", assigneeName: "Sam" };
  const me = { assigneeUserId: "me", assigneeName: "Maya" };
  const taken = { displayStatus: "acknowledged", acknowledgedAt: now } as const;
  const by = (id: string, name: string) => ({ acknowledgedByUserId: id, acknowledgedByName: name });
  it.each<[string, Partial<IncidentDetail["incident"]>]>([
    ["Assigned to Sam.", sam],
    ["Assigned to you.", me],
    ["Not acknowledged yet.", {}],
    ["Priya acknowledged it. It is assigned to Sam. Reminders have stopped.", { ...taken, ...sam, ...by("priya", "Priya") }],
    ["You acknowledged it. It is assigned to Sam. Reminders have stopped.", { ...taken, ...sam, ...by("me", "Maya") }],
    ["Priya acknowledged it. It is assigned to nobody. Reminders have stopped.", { ...taken, ...by("priya", "Priya") }],
    ["Handled by Sam. Reminders have stopped.", { ...taken, ...sam, ...by("sam", "Sam") }],
    // An older server does not say who acknowledged.
    ["Handled by you. Reminders have stopped.", { ...taken, ...me }],
    ["Acknowledged, but nobody is assigned.", taken],
    ["Priya acknowledged it. It was assigned to Sam.", { ...taken, ...sam, ...by("priya", "Priya"), displayStatus: "resolved", resolvedAt: now }],
    ["Assigned to Sam.", { ...sam, displayStatus: "resolved", resolvedAt: now }],
  ])("%s", async (text, change) => {
    serve(ALL, { "/api/mobile/incidents/i1": incident(change) });
    await show(<IncidentScreen />);
    expect(await screen.findByText(text)).toBeTruthy();
  });

  it.each([["This incident is resolved.", false], ["Rolled back", true]])("shows what fixed it only when someone wrote it: %s", async (resolutionSummary, shown) => {
    serve(ALL, { "/api/mobile/incidents/i1": incident({ displayStatus: "resolved", resolvedAt: now, resolutionSummary }) });
    await show(<IncidentScreen />);
    await screen.findByText("Checkout fails");
    expect(screen.queryAllByText("What fixed it")).toHaveLength(shown ? 1 : 0);
  });
});

it.each([[1, undefined], [2, "100%"]])("puts the cover button on its own line only when the text is large (%s)", async (fontScale, basis) => {
  const window = Dimensions.get("window");
  Dimensions.set({ window: { ...window, fontScale } });
  try {
    const { schedule, calendar } = calendarData({ id: "sam", name: "Sam" }, "c1");
    Object.assign(mockParams, { id: "s1", projectId: "p1" });
    serve(ALL, { "/api/on-call/schedules/s1": { schedule }, "/api/on-call/schedules/s1/calendar*": calendar });
    await show(<ScheduleScreen />);
    expect(StyleSheet.flatten((await screen.findByRole("button", { name: "Remove cover" })).props.style).flexBasis).toBe(basis);
  } finally {
    await act(async () => Dimensions.set({ window }));
  }
});
