import * as Application from "expo-application";
import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { Linking, Platform } from "react-native";

import { api } from "@/lib/api";
import { ACKNOWLEDGE } from "@/lib/notification-actions";
import { queryClient } from "@/lib/query-client";
import { getSession } from "@/lib/session";
import type { DeviceSettings, Me } from "@/lib/types";

/** Set in builds Apple allows to sound through silent mode and Do Not Disturb. */
const CRITICAL_ALERTS = Constants.expoConfig?.extra?.criticalAlerts === true;

/** `blocked`: the system will not ask again, so only its own settings can change it. */
export type AlertPermission = "granted" | "ask" | "blocked";

const toPermission = (status: Notifications.NotificationPermissionsStatus): AlertPermission =>
  status.granted || status.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL ? "granted" : status.canAskAgain ? "ask" : "blocked";

export async function getAlertPermission(): Promise<AlertPermission> {
  return Platform.OS === "web" ? "blocked" : toPermission(await Notifications.getPermissionsAsync());
}

export async function requestAlertPermission(): Promise<AlertPermission> {
  if (Platform.OS === "web") return "blocked";
  // Android 13 and later only asks once a channel exists.
  await prepareNotifications();
  return toPermission(
    await Notifications.requestPermissionsAsync({ ios: { allowAlert: true, allowSound: true, allowBadge: false, ...(CRITICAL_ALERTS ? { allowCriticalAlerts: true } : {}) } }),
  );
}

let prepared: Promise<void> | undefined;

/** The channels and buttons the server's notifications name (app/src/lib/mobile/push-client.ts). Android hides one with an unknown channel. */
export function prepareNotifications(): Promise<void> {
  prepared ??= (async () => {
    if (Platform.OS === "web") return;
    Notifications.setNotificationHandler({
      handleNotification: async () => ({ shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false }),
    });
    if (Platform.OS === "android") {
      const { AndroidImportance, AndroidNotificationVisibility } = Notifications;
      const loud = {
        importance: AndroidImportance.MAX,
        // Android applies this only once the person allows it on the channel's own settings screen.
        bypassDnd: true,
        enableVibrate: true,
        lockscreenVisibility: AndroidNotificationVisibility.PUBLIC,
        // Heard at the alarm volume, which silent mode leaves alone.
        audioAttributes: {
          usage: Notifications.AndroidAudioUsage.ALARM,
          contentType: Notifications.AndroidAudioContentType.SONIFICATION,
          flags: { enforceAudibility: true, requestHardwareAudioVideoSynchronization: false },
        },
      };
      await Promise.all([
        // Android keeps a channel's first sound for as long as the app is installed: a new sound needs a new id.
        Notifications.setNotificationChannelAsync("page", { ...loud, name: "On-call pages", sound: "page_alarm.wav", vibrationPattern: [0, ...Array.from({ length: 20 }, () => [800, 600]).flat()] }),
        Notifications.setNotificationChannelAsync("urgent", { ...loud, name: "Urgent: SEV1 and SEV2", sound: "default", vibrationPattern: [0, 400, 200, 400, 200, 400] }),
        Notifications.setNotificationChannelAsync("alerts", { name: "Alerts", importance: AndroidImportance.HIGH, sound: "default", lockscreenVisibility: AndroidNotificationVisibility.PUBLIC }),
        Notifications.setNotificationChannelAsync("quiet", { name: "Quiet hours", importance: AndroidImportance.LOW, sound: null, enableVibrate: false }),
      ]);
    }
    // Only iOS asks to unlock the phone before the button works. On Android anyone holding a locked phone could tell the
    // team that the incident is in hand, so there a tap opens the incident, which needs the phone unlocked.
    if (Platform.OS !== "ios") return;
    await Notifications.setNotificationCategoryAsync(
      "incident",
      [{ identifier: ACKNOWLEDGE, buttonTitle: "Acknowledge", options: { opensAppToForeground: false, isAuthenticationRequired: true } }],
      // iOS shows this on a lock screen that hides previews.
      { previewPlaceholder: "An incident needs a look" },
    );
    // The same answer: on an acknowledged incident it means "Still on it".
    await Notifications.setNotificationCategoryAsync(
      "still_working",
      [
        { identifier: ACKNOWLEDGE, buttonTitle: "Still on it", options: { opensAppToForeground: false, isAuthenticationRequired: true } },
        { identifier: "open", buttonTitle: "Open incident", options: { opensAppToForeground: true } },
      ],
      { previewPlaceholder: "Still working on this?" },
    );
  })().catch((error: unknown) => {
    prepared = undefined;
    throw error;
  });
  return prepared;
}

/** Tells the server how to reach this phone now. Runs each time the app opens: tokens and permissions change without notice. */
export async function registerDevice(): Promise<void> {
  if (!getSession() || Platform.OS === "web") return;
  await prepareNotifications();
  const permission = await Notifications.getPermissionsAsync();
  let pushToken: string | null | undefined = null;
  if (toPermission(permission) === "granted") {
    const projectId = Constants.easConfig?.projectId ?? (Constants.expoConfig?.extra?.eas as { projectId?: string } | undefined)?.projectId;
    // A simulator, or a build without a push project, has no token. A failed request keeps the token the server has.
    pushToken = Device.isDevice && projectId ? await Notifications.getExpoPushTokenAsync({ projectId }).then((token) => token.data).catch(() => undefined) : null;
  }
  const { device } = await api<{ device: DeviceSettings }>("/api/mobile/device", {
    method: "PATCH",
    body: {
      ...(pushToken === undefined ? {} : { pushToken }),
      // Never a reason to miss the push token: without an answer the server keeps the last one.
      criticalAllowed: await pageAlertsAllowed().catch(() => undefined),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(Application.nativeApplicationVersion ? { appVersion: Application.nativeApplicationVersion.slice(0, 32) } : {}),
    },
  });
  // Only what registering decides: this answer can be older than a setting changed meanwhile.
  const { pushEnabled, timezone } = device;
  queryClient.setQueryData<Me>(["me"], (me) => me && { ...me, device: { ...me.device, pushEnabled, timezone } });
}

/**
 * Calls `changed` when the system gives this phone another push token. Android also reports the token every time it is
 * read, and registering reads it: acting on a token already seen would register again without end.
 */
export function onNewPushToken(changed: () => void) {
  let seen: unknown;
  return Notifications.addPushTokenListener(({ data }) => {
    if (data === seen) return;
    seen = data;
    changed();
  });
}

/** The first of these Android channels that Do Not Disturb still holds back. Each has its own switch in the phone's settings. */
async function heldBackChannel(ids = ["page", "urgent"]): Promise<string | undefined> {
  for (const id of ids) {
    const channel = await Notifications.getNotificationChannelAsync(id);
    if (!channel?.bypassDnd || !channel.sound || channel.importance < Notifications.AndroidImportance.HIGH) return id;
  }
}

/** Whether the system lets urgent alerts through its silent mode, which only the person can allow. */
export async function urgentAlertsAllowed(channels?: string[]): Promise<boolean> {
  if (Platform.OS === "android") return !(await heldBackChannel(channels));
  return Platform.OS === "ios" && (await Notifications.getPermissionsAsync()).ios?.allowsCriticalAlerts === true;
}

/** The same for an on-call page alone. The channel of the other urgent alerts has no part in it. */
export const pageAlertsAllowed = () => urgentAlertsAllowed(["page"]);

/** Opens the system screen where this app's alerts are allowed; on Android straight at the loud ones it still holds back. */
export async function openAlertSettings(permission: AlertPermission): Promise<void> {
  if (Platform.OS === "android" && permission === "granted" && Application.applicationId) {
    await Linking.sendIntent("android.settings.CHANNEL_NOTIFICATION_SETTINGS", [
      { key: "android.provider.extra.APP_PACKAGE", value: Application.applicationId },
      { key: "android.provider.extra.CHANNEL_ID", value: (await heldBackChannel()) ?? "urgent" },
    ]);
  } else await Linking.openSettings();
}
