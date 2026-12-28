import { act, fireEvent, renderRouter, screen, testRouter, waitFor } from "expo-router/testing-library";

import TabLayout from "@/app/(tabs)/_layout";
import IncidentsScreen from "@/app/(tabs)/incidents";
import HomeScreen from "@/app/(tabs)/index";
import MonitorsScreen from "@/app/(tabs)/monitors";
import OnCallScreen from "@/app/(tabs)/on-call";
import RootLayout, { unstable_settings } from "@/app/_layout";
import OpenLinkScreen from "@/app/open/[kind]/[id]";
import RunsScreen from "@/app/runs";
import SettingsScreen from "@/app/settings";
import { keepLink, takeLink } from "@/lib/links";
import { queryClient } from "@/lib/query-client";
import { endSession, getPreferences, setPreferences, startSession } from "@/lib/session";
import { LINES } from "@/tests/top-lines";

let mockLast: unknown;
let mockTap: (response: unknown) => void;
jest.mock("expo-notifications", () => ({
  getLastNotificationResponse: () => mockLast,
  clearLastNotificationResponse: () => void (mockLast = null),
  getPermissionsAsync: async () => ({ granted: true, canAskAgain: true }),
  addNotificationReceivedListener: () => ({ remove: jest.fn() }),
  addNotificationResponseReceivedListener: (listener: typeof mockTap) => { mockTap = listener; return { remove: jest.fn() }; },
  IosAuthorizationStatus: { PROVISIONAL: 3 },
}));
jest.mock("react-native-safe-area-context", () => jest.requireActual("react-native-safe-area-context/jest/mock").default);
jest.mock("expo-network", () => ({ addNetworkStateListener: () => ({ remove: jest.fn() }) }));
jest.mock("expo-local-authentication", () => ({ isEnrolledAsync: async () => false, hasHardwareAsync: async () => false, supportedAuthenticationTypesAsync: async () => [] }));
jest.mock("@/lib/fonts", () => ({ usePreviewFonts: () => true }));
jest.mock("@/lib/notifications", () => ({ registerDevice: async () => undefined, onNewPushToken: () => ({ remove: jest.fn() }), getAlertPermission: async () => "granted", pageAlertsAllowed: async () => true, urgentAlertsAllowed: async () => true }));
jest.mock("@/lib/notification-actions", () => ({ ...jest.requireActual("@/lib/notification-actions"), acknowledgeFromNotification: jest.fn() }));

const ID = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const can = { updateIncidents: true, updateMonitors: true, runJobs: true, cancelRuns: true, postStatus: true };
const answers: Record<string, unknown> = {
  "/api/mobile/me": { user: { id: "me", name: "Maya", email: "" }, device: { pushEnabled: true, breakThrough: true, quietHours: false, quietStart: 0, quietEnd: 0, projectLevels: {} }, projects: [{ id: PROJECT, name: "Storefront", organizationName: "Shop", isDefault: true, can }] },
  "/api/mobile/home": { at: new Date().toISOString(), line: LINES.job_failed, monitors: { counts: { down: 0, up: 1, planned: 0, paused: 0, pending: 0 }, down: [] }, incidents: { open: [], resolved: [] }, failedJobs: [{ runId: ID, jobName: "Nightly", status: "failed", at: new Date().toISOString() }], statusPages: [] },
  "/api/mobile/on-call": { waiting: [], schedules: [] },
  "/api/on-call/schedules": { schedules: [] },
  "/api/monitors": [],
};
let missing: string[];

const Blank = () => null;
// The real layouts and tab screens. Detail screens are blank: only where they lead back to matters here.
const routes = {
  _layout: { default: RootLayout, unstable_settings },
  "(tabs)/_layout": TabLayout,
  "(tabs)/index": HomeScreen,
  "(tabs)/incidents": IncidentsScreen,
  "(tabs)/on-call": OnCallScreen,
  "(tabs)/monitors": MonitorsScreen,
  runs: RunsScreen,
  settings: SettingsScreen,
  "run/[id]": Blank,
  "incident/[id]": Blank,
  "monitor/[id]": Blank,
  "schedule/[id]": Blank,
  "open/[kind]/[id]": OpenLinkScreen,
  alerts: Blank,
  "allow-alerts": Blank,
  "sign-in": Blank,
};

const response = (data: unknown, id = "a") => ({ actionIdentifier: "open", notification: { date: 1, request: { identifier: id, content: { data } } } });
const tabBar = () => screen.queryAllByRole("button", { name: /(Home|Incidents|On-call|Monitors|Runs), tab, / });
const openTab = (name: string) => fireEvent.press(screen.getByRole("button", { name: new RegExp(`^${name}, tab, `) }));
/** The screens of the root stack: the tabs must be in it once. */
const stack = (view: Awaited<ReturnType<typeof renderRouter>>) => view.getRouterState()!.routes[0]!.state!.routes.map((route) => route.name);
const start = (initialUrl = "/") => renderRouter(routes, { initialUrl });

beforeEach(() => {
  mockLast = null;
  missing = [];
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { retry: false, gcTime: Infinity, refetchInterval: false } });
  startSession({ cookie: { name: "a", value: "b" }, deviceId: "d" });
  setPreferences({ noOnCall: false });
  (globalThis.fetch as unknown as jest.Mock).mockImplementation(async (url: string) => {
    const path = url.replace("https://app.supercheck.io", "");
    const body = missing.includes(path) ? undefined : (answers[path] ?? {});
    return { ok: body !== undefined, status: body === undefined ? 404 : 200, text: async () => JSON.stringify(body ?? { error: "Not found" }) };
  });
});

it("has the four tabs, and each one opens", async () => {
  const view = await start();
  expect(await screen.findByText("1 thing to look at")).toBeTruthy();
  expect(tabBar().map((tab) => tab.props["aria-label"] ?? tab.props.accessibilityLabel)).toEqual([expect.stringMatching(/^Home/), expect.stringMatching(/^Incidents/), expect.stringMatching(/^On-call/), expect.stringMatching(/^Monitors/)]);
  for (const [name, path] of [["Incidents", "/incidents"], ["On-call", "/on-call"], ["Monitors", "/monitors"], ["Home", "/"]] as const) {
    await openTab(name);
    expect(view.getPathname()).toBe(path);
  }
});

it("opens Runs from Monitors, a run from there, and goes back the same way", async () => {
  const view = await start("/monitors");
  await fireEvent.press(await screen.findByRole("button", { name: /^Runs/ }));
  expect(view.getPathname()).toBe("/runs");
  await testRouter.push(`/run/${ID}`);
  await testRouter.back("/runs");
  await testRouter.back("/monitors");
});

it.each([`/run/${ID}`, "/runs"])("has a way back after a link to %s starts the app", async (url) => {
  const view = await start(url);
  expect(view.getPathname()).toBe(url);
  await testRouter.back();
  expect(view.getPathname()).toBe("/");
});

it("keeps a link when another request finds out first that the session expired", async () => {
  (globalThis.fetch as unknown as jest.Mock).mockImplementation((url: string, { signal }: { signal: AbortSignal }) =>
    url.includes("/api/mobile/open")
      ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))))
      : Promise.resolve({ ok: false, status: 401, text: async () => "{}" }));
  const view = await start(`/open/incident/${ID}`);
  await waitFor(() => expect(view.getPathname()).toBe("/sign-in"));
  await waitFor(() => expect(takeLink()).toEqual({ pathname: "/open/[kind]/[id]", params: { kind: "incident", id: ID } }));
});

it("shows a link opened while signed out after the sign-in, with a way back", async () => {
  answers[`/api/mobile/open?kind=incident&id=${ID}`] = { projectId: PROJECT };
  await endSession();
  const view = await start();
  expect(view.getPathname()).toBe("/sign-in");
  keepLink(`/open/incident/${ID}`);
  await act(async () => startSession({ cookie: { name: "a", value: "b" }, deviceId: "d" }));
  await waitFor(() => expect(view.getPathname()).toBe(`/incident/${ID}`));
  await testRouter.back();
  expect(view.getPathname()).toBe("/");
});

it("opens the On-call tab from a link that starts the app", async () => {
  const view = await start("/on-call");
  expect(view.getPathname()).toBe("/on-call");
  expect(stack(view)).toEqual(["(tabs)"]);
});

it("opens On-call for a notification tapped while the app was closed", async () => {
  mockLast = response({ kind: "on_call" });
  const view = await start();
  await waitFor(() => expect(view.getPathname()).toBe("/on-call"));
  expect(stack(view)).toEqual(["(tabs)"]);
});

it("opens a run with a way back for a notification tapped while the app was closed", async () => {
  // Its own id: a tap that was already handled is not opened again.
  mockLast = response({ kind: "job", targetId: ID, projectId: PROJECT }, "d");
  const view = await start();
  await waitFor(() => expect(view.getPathname()).toBe(`/run/${ID}`));
  await testRouter.back();
  expect(view.getPathname()).toBe("/");
});

it("opens what a notification is about after the sign-in when the session had expired", async () => {
  const answer = (globalThis.fetch as unknown as jest.Mock).getMockImplementation()!;
  (globalThis.fetch as unknown as jest.Mock).mockResolvedValue({ ok: false, status: 401, text: async () => "{}" });
  mockLast = response({ kind: "incident", targetId: ID, projectId: PROJECT }, "expired");
  const view = await start();
  await waitFor(() => expect(view.getPathname()).toBe("/sign-in"));
  (globalThis.fetch as unknown as jest.Mock).mockImplementation(answer);
  await act(async () => startSession({ cookie: { name: "a", value: "c" }, deviceId: "d2" }));
  await waitFor(() => expect(view.getPathname()).toBe(`/incident/${ID}`));
  expect(getPreferences().projectId).toBe(PROJECT);
  await testRouter.back("/");
});

it("reads the projects again for a notification about one this phone does not know yet", async () => {
  const added = "33333333-3333-4333-8333-333333333333";
  const me = answers["/api/mobile/me"] as { projects: object[] };
  const view = await start();
  await screen.findByText("1 thing to look at");
  answers["/api/mobile/me"] = { ...me, projects: [...me.projects, { ...me.projects[0], id: added, isDefault: false }] };
  await act(async () => mockTap(response({ kind: "job", targetId: ID, projectId: added }, "added")));
  await waitFor(() => expect(view.getPathname()).toBe(`/run/${ID}`));
  expect(getPreferences().projectId).toBe(added);
  expect(queryClient.getQueryData(["me"])).toMatchObject({ projects: [{ id: PROJECT }, { id: added }] });
  answers["/api/mobile/me"] = me;
});

it("goes to the On-call tab that is already there for a notification tapped with something else open", async () => {
  const view = await start();
  await testRouter.push(`/incident/${ID}`);
  await act(async () => mockTap(response({ kind: "on_call" }, "b")));
  expect(view.getPathname()).toBe("/on-call");
  expect(stack(view)).toEqual(["(tabs)"]);
  await act(async () => mockTap(response({ kind: "job", targetId: ID, projectId: PROJECT }, "c")));
  expect(view.getPathname()).toBe(`/run/${ID}`);
  await testRouter.back("/on-call");
});

it("goes from Settings to the On-call tab without a second set of tabs", async () => {
  answers["/api/mobile/on-call"] = { waiting: [], schedules: [{ id: "s1", name: "Primary", timezone: "UTC", onCallNow: null, next: null, project: { id: PROJECT, name: "Storefront" }, canCover: false, mine: [] }] };
  const view = await start();
  await testRouter.push("/settings");
  await fireEvent.press(await screen.findByRole("button", { name: /Pages always ring/ }));
  expect(view.getPathname()).toBe("/on-call");
  expect(stack(view)).toEqual(["(tabs)"]);
  answers["/api/mobile/on-call"] = { waiting: [], schedules: [] };
});

it("says on the On-call tab who sets it up when there is no schedule", async () => {
  await start();
  await openTab("On-call");
  expect(await screen.findByText("No on-call schedule yet")).toBeTruthy();
});

it("has no On-call tab on a server without on-call, and a link there still explains", async () => {
  missing = ["/api/mobile/on-call"];
  const view = await start();
  await waitFor(() => expect(screen.queryByRole("button", { name: /^On-call, tab, / })).toBeNull());
  expect(tabBar()).toHaveLength(3);
  await testRouter.navigate("/on-call");
  expect(view.getPathname()).toBe("/on-call");
  expect(await screen.findByText("On-call is not available")).toBeTruthy();
});

it("remembers that the server has no on-call, so the next start does not show the tab first", async () => {
  missing = ["/api/mobile/on-call"];
  const first = await start();
  await waitFor(() => expect(getPreferences().noOnCall).toBe(true));
  await first.unmount();

  queryClient.clear();
  (globalThis.fetch as unknown as jest.Mock).mockImplementation(() => new Promise(() => undefined));
  await start();
  expect(await screen.findByRole("button", { name: /^Home, tab, / })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^On-call, tab, / })).toBeNull();
});

it("stops reading the schedules behind another tab", async () => {
  await start("/on-call");
  await screen.findByText("No on-call schedule yet");
  const watching = () => queryClient.getQueryCache().find({ queryKey: ["on-call", "schedules", PROJECT] })!.getObserversCount();
  expect(watching()).toBe(1);
  await openTab("Home");
  expect(watching()).toBe(0);
  await openTab("On-call");
  expect(watching()).toBe(1);
});
