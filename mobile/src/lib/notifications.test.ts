import * as Notifications from "expo-notifications";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Linking, Platform } from "react-native";

import config from "../../app.config";
import { api } from "@/lib/api";
import { onNewPushToken, openAlertSettings, pageAlertsAllowed, prepareNotifications, registerDevice, urgentAlertsAllowed } from "@/lib/notifications";
import { queryClient } from "@/lib/query-client";
import { startSession } from "@/lib/session";

jest.mock("expo-notifications", () => ({
  AndroidImportance: { MAX: 5, HIGH: 4, LOW: 2 },
  AndroidNotificationVisibility: { PUBLIC: 1 },
  AndroidAudioUsage: { ALARM: 4 },
  AndroidAudioContentType: { SONIFICATION: 4 },
  IosAuthorizationStatus: { PROVISIONAL: 3 },
  getPermissionsAsync: jest.fn(async () => ({ granted: true, canAskAgain: true })),
  getNotificationChannelAsync: jest.fn(),
  setNotificationChannelAsync: jest.fn(async () => null),
  setNotificationCategoryAsync: jest.fn(async () => null),
  setNotificationHandler: jest.fn(),
  addPushTokenListener: jest.fn(),
}));
jest.mock("expo-application", () => ({ applicationId: "io.supercheck.app", nativeApplicationVersion: "1.0.0" }));
jest.mock("expo-device", () => ({ isDevice: false }));
jest.mock("@/lib/notification-actions", () => ({ ACKNOWLEDGE: "acknowledge" }));
jest.mock("@/lib/api", () => ({ ...jest.requireActual("@/lib/api"), api: jest.fn(async () => ({ device: {} })) }));

const channel = Notifications.getNotificationChannelAsync as jest.Mock;
/** The channels the person lets through Do Not Disturb. */
const allow = (...ids: string[]) => channel.mockImplementation(async (id: string) => ({ id, importance: 5, sound: "default", bypassDnd: ids.includes(id) }));
const reported = () => (api as unknown as jest.Mock).mock.calls.at(-1)[1].body.criticalAllowed;

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(Platform, "OS", "android");
  startSession({ cookie: { name: "a", value: "b" }, deviceId: "d" });
});
afterEach(() => jest.restoreAllMocks());

it("creates every channel the server names, because Android hides an alert for any other", async () => {
  const server = readFileSync(join(__dirname, "../../../app/src/lib/mobile/push-client.ts"), "utf8");
  const named = /channelId: ([^;]+);/.exec(server)![1]!.split("|").map((id) => JSON.parse(id) as string);
  await prepareNotifications();
  const created = (Notifications.setNotificationChannelAsync as jest.Mock).mock.calls;
  expect(created.map(([id]) => id).sort()).toEqual(named.sort());

  const alarm = created.find(([id]) => id === "page")![1].sound as string;
  expect(server).toContain(`"${alarm}"`);
  const plugin = (config.plugins as [string, { sounds?: string[] }][]).find(([name]) => name === "expo-notifications")!;
  expect(plugin[1].sounds).toEqual([`./assets/${alarm}`]);
  // iOS plays its short default sound instead of a file longer than 30 seconds. Android only takes this kind of name.
  const wav = readFileSync(join(__dirname, "../../assets", alarm));
  const seconds = wav.readUInt32LE(40) / wav.readUInt32LE(28);
  expect(seconds).toBeGreaterThanOrEqual(25);
  expect(seconds).toBeLessThan(30);
  expect(alarm).toMatch(/^[a-z][a-z0-9_]*\.wav$/);
});

it.each([["android", 0], ["ios", 2]] as const)("offers Acknowledge on a notification only where the phone is unlocked first (%s)", async (os, times) => {
  // The setup runs once per start of the app, so each system needs a fresh copy.
  let run = Promise.resolve();
  let category!: jest.Mock;
  jest.isolateModules(() => {
    jest.replaceProperty(jest.requireActual<typeof import("react-native")>("react-native").Platform, "OS", os);
    category = jest.requireMock("expo-notifications").setNotificationCategoryAsync;
    run = jest.requireActual<typeof import("@/lib/notifications")>("@/lib/notifications").prepareNotifications();
  });
  await run;
  expect(category).toHaveBeenCalledTimes(times);
  if (times) expect(category).toHaveBeenCalledWith("still_working", [
    expect.objectContaining({ identifier: "acknowledge", buttonTitle: "Still on it", options: { opensAppToForeground: false, isAuthenticationRequired: true } }),
    expect.objectContaining({ buttonTitle: "Open incident", options: { opensAppToForeground: true } }),
  ], expect.anything());
});

it("tells the server that an Android phone can wake its owner by the page channel alone", async () => {
  allow("urgent");
  await registerDevice();
  expect(reported()).toBe(false);
  allow("page");
  await registerDevice();
  expect(reported()).toBe(true);
  // The other urgent alerts still need both: an incident escalated to someone rings as a page.
  expect(await urgentAlertsAllowed()).toBe(false);
  allow("urgent", "page");
  expect(await urgentAlertsAllowed()).toBe(true);
  channel.mockResolvedValue(null);
  expect(await pageAlertsAllowed()).toBe(false);
});

it.each([[5, null], [2, "default"]])("rejects a silent or low importance channel (%s, %s)", async (importance, sound) => {
  channel.mockResolvedValue({ bypassDnd: true, importance, sound });
  expect(await urgentAlertsAllowed()).toBe(false);
  expect(await pageAlertsAllowed()).toBe(false);
});

it("still registers an Android phone whose channels cannot be read", async () => {
  channel.mockRejectedValue(new Error("unavailable"));
  await registerDevice();
  expect(api).toHaveBeenCalledWith("/api/mobile/device", expect.objectContaining({ method: "PATCH" }));
  expect(reported()).toBeUndefined();
});

it("keeps a setting changed while the phone was being registered", async () => {
  allow("page");
  queryClient.setQueryData(["me"], { device: { hideDetails: false, pushEnabled: false, timezone: "UTC" } });
  (api as unknown as jest.Mock).mockImplementationOnce(async () => {
    queryClient.setQueryData(["me"], { device: { hideDetails: true, pushEnabled: false, timezone: "UTC" } });
    return { device: { hideDetails: false, pushEnabled: true, timezone: "Asia/Kolkata" } };
  });
  await registerDevice();
  expect(queryClient.getQueryData(["me"])).toEqual({ device: { hideDetails: true, pushEnabled: true, timezone: "Asia/Kolkata" } });
  queryClient.clear();
});

it("still reports Apple's own answer on an iPhone", async () => {
  jest.replaceProperty(Platform, "OS", "ios");
  await registerDevice();
  expect(reported()).toBe(false);
  (Notifications.getPermissionsAsync as jest.Mock).mockResolvedValue({ granted: true, canAskAgain: true, ios: { allowsCriticalAlerts: true } });
  await registerDevice();
  expect(reported()).toBe(true);
});

it("registers again for a new push token only, because Android reports the token on every read", () => {
  let report!: (token: { data: string }) => void;
  let token = "first";
  (Notifications.addPushTokenListener as jest.Mock).mockImplementation((listener) => ((report = listener), { remove: jest.fn() }));
  // Registering reads the token, which reports it once more.
  const register = jest.fn(() => {
    if (register.mock.calls.length < 10) report({ data: token });
  });
  onNewPushToken(register);
  report({ data: token });
  expect(register).toHaveBeenCalledTimes(1);
  token = "second";
  report({ data: token });
  expect(register).toHaveBeenCalledTimes(2);
});

it("opens the settings of the channel that Do Not Disturb still holds back", async () => {
  const intent = jest.spyOn(Linking, "sendIntent").mockResolvedValue(undefined);
  const opened = () => intent.mock.calls.at(-1)![1]!.find(({ key }) => key.endsWith("CHANNEL_ID"))!.value;
  allow("urgent");
  await openAlertSettings("granted");
  expect(opened()).toBe("page");
  allow("page");
  await openAlertSettings("granted");
  expect(opened()).toBe("urgent");
});
