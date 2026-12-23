import * as Notifications from "expo-notifications";
import * as TaskManager from "expo-task-manager";
import { Platform } from "react-native";

import { api, ApiError } from "@/lib/api";
import { queryClient } from "@/lib/query-client";
import { getSession } from "@/lib/session";

export const ACKNOWLEDGE = "acknowledge";
const ACTION_TASK = "supercheck-notification-action";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PushTarget = { kind: "incident" | "job" | "monitor"; targetId: string; projectId: string };

/** Where a notification leads, or null for one that leads nowhere, such as the test alert. */
export function pushTarget(data: Record<string, unknown> | null | undefined): PushTarget | null {
  const { kind, targetId, projectId } = data ?? {};
  if (kind !== "incident" && kind !== "job" && kind !== "monitor") return null;
  // These go into a request path.
  if (typeof targetId !== "string" || typeof projectId !== "string" || !UUID.test(targetId) || !UUID.test(projectId)) return null;
  return { kind, targetId, projectId };
}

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
  // Android can report one tap both to the task and to the listener.
  if (target?.kind !== "incident" || handled.has(identifier)) return;
  handled.add(identifier);
  try {
    if (!getSession()) throw new ApiError("Sign in to Supercheck again.", 401);
    await api(`/api/sre/incidents/${target.targetId}/acknowledge`, { method: "POST", projectId: target.projectId });
    await Notifications.dismissNotificationAsync(identifier).catch(() => undefined);
    await queryClient.invalidateQueries();
  } catch (error) {
    handled.delete(identifier);
    await Notifications.scheduleNotificationAsync({
      content: {
        title: "Not acknowledged",
        body: `${error instanceof ApiError ? error.message : "This phone has no connection."} Open the incident and try again.`,
        data: content.data ?? {},
        sound: "default",
        ...(Platform.OS === "ios" ? { categoryIdentifier: "incident" } : {}),
      },
      trigger: Platform.OS === "android" ? { channelId: "alerts" } : null,
    });
  }
}

if (Platform.OS !== "web") {
  Notifications.addNotificationResponseReceivedListener((response) => void acknowledgeFromNotification(response));
}
if (Platform.OS === "android") {
  // Android runs a task, not the listener, when the app is not open.
  TaskManager.defineTask<Notifications.NotificationTaskPayload>(ACTION_TASK, async ({ data }) => {
    if (data && "actionIdentifier" in data) await acknowledgeFromNotification(data as ActionResponse);
  });
  void Notifications.registerTaskAsync(ACTION_TASK).catch(() => undefined);
}
