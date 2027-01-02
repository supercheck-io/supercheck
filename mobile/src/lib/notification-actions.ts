import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import { api, ApiError, unclear } from "@/lib/api";
import { queryClient } from "@/lib/query-client";
import { getSession } from "@/lib/session";

export const ACKNOWLEDGE = "acknowledge";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export type PushTarget = { kind: "incident" | "job" | "monitor"; targetId: string; projectId: string; /** The outage it was about: the page run, or when it opened. Both missing from an older server. */ runId?: string; opening?: string };

/** Where a notification leads, or null for one that leads nowhere, such as the test alert. */
export function pushTarget(data: Record<string, unknown> | null | undefined): PushTarget | null {
  const { kind, targetId, projectId, runId, opening } = data ?? {};
  if (kind !== "incident" && kind !== "job" && kind !== "monitor") return null;
  // These go into a request path.
  if (typeof targetId !== "string" || typeof projectId !== "string" || !UUID.test(targetId) || !UUID.test(projectId)) return null;
  return { kind, targetId, projectId, ...(typeof runId === "string" && UUID.test(runId) ? { runId } : {}), ...(typeof opening === "string" && TIME.test(opening) ? { opening } : {}) };
}

/** One alert as shown once. A second one about the same incident replaces the first and has the same identifier on Android, so the time tells them apart. */
export const shownOnce = ({ request, date }: Pick<Notifications.Notification, "request" | "date">) => `${request.identifier}:${date}`;

type ActionResponse = Pick<Notifications.NotificationResponse, "actionIdentifier" | "notification">;
const handled = new Set<string>();

/**
 * Acknowledges the incident straight from the notification, without opening the app. The person sees no screen, so a
 * failure has to answer with a notification of its own: silence would read as "someone is on it".
 */
export async function acknowledgeFromNotification(response: ActionResponse): Promise<void> {
  if (response.actionIdentifier !== ACKNOWLEDGE) return;
  const { identifier, content } = response.notification.request;
  const target = pushTarget(content.data);
  const key = shownOnce(response.notification);
  if (target?.kind !== "incident" || handled.has(key)) return;
  handled.add(key);
  try {
    if (!getSession()) throw new ApiError("Sign in to Supercheck again.", 401);
    const outage = target.runId ? `?runId=${target.runId}` : target.opening ? `?opening=${encodeURIComponent(target.opening)}` : "";
    await api(`/api/sre/incidents/${target.targetId}/acknowledge${outage}`, { method: "POST", projectId: target.projectId });
    await Notifications.dismissNotificationAsync(identifier).catch(() => undefined);
    await queryClient.invalidateQueries();
  } catch (error) {
    handled.delete(key);
    // Refused, or done without an answer: the incident is not what this phone still shows.
    void queryClient.invalidateQueries();
    const lost = unclear(error);
    const asked = content.categoryIdentifier === "still_working";
    await Notifications.scheduleNotificationAsync({
      content: {
        title: lost ? (asked ? "Your answer may not be saved" : "May not be acknowledged") : asked ? "Your answer was not saved" : "Not acknowledged",
        body: lost ? "We could not confirm that this went through. Open the incident to check." : `${error instanceof ApiError ? error.message.replace(/\.?$/, ".") : "Something went wrong."} Open the incident and try again.`,
        data: content.data ?? {},
        sound: "default",
        categoryIdentifier: asked ? "still_working" : "incident",
      },
      trigger: null,
    });
  }
}

// The only system with the button; see prepareNotifications.
if (Platform.OS === "ios") {
  Notifications.addNotificationResponseReceivedListener((response) => void acknowledgeFromNotification(response));
}
