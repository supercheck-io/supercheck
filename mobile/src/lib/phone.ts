import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { AppState, Platform } from "react-native";

import { identityMethod } from "@/lib/confirm-identity";
import { getAlertPermission, pageAlertsAllowed, urgentAlertsAllowed, type AlertPermission } from "@/lib/notifications";
import type { DeviceSettings } from "@/lib/types";

export type Phone = { permission: AlertPermission; /** An on-call page gets through silent mode. */ page: boolean; urgent: boolean; identity: string | null };

/** What the phone's own settings allow. Read again on every return, because they change outside the app. */
export function usePhone(): Phone | null {
  const [phone, setPhone] = useState<Phone | null>(null);
  useFocusEffect(
    useCallback(() => {
      let current = true;
      const read = () =>
        void Promise.all([getAlertPermission(), pageAlertsAllowed(), urgentAlertsAllowed(), identityMethod()])
          .then(([permission, page, urgent, identity]) => current && setPhone({ permission, page, urgent, identity }))
          .catch(() => undefined);
      read();
      const active = AppState.addEventListener("change", (status) => status === "active" && read());
      return () => {
        current = false;
        active.remove();
      };
    }, []),
  );
  return phone;
}

/** Whether an on-call page rings here, whatever the alert settings of the app say. Null when it does. */
export function pageProblem(phone: Pick<Phone, "permission" | "page">, device: Pick<DeviceSettings, "pushEnabled">): { title: string; text: string } | null {
  if (phone.permission !== "granted") return { title: "This phone cannot wake you", text: "Alerts are turned off for Supercheck." };
  if (!device.pushEnabled) return { title: "This phone cannot wake you", text: "It is not connected yet. Open the app with a connection." };
  if (phone.page) return null;
  return Platform.OS === "android"
    ? { title: "This phone may not wake you", text: "Its settings hold On-call pages back in silent mode or Do Not Disturb." }
    : { title: "The silent switch mutes pages", text: "Keep the ring switch on while you are on call." };
}

/** Whether an urgent alert will be heard, in one honest sentence. `reached` is false when no alert arrives at all. */
export function alertHealth(phone: Pick<Phone, "permission" | "urgent">, device: Pick<DeviceSettings, "pushEnabled" | "breakThrough">): { ok: boolean; reached: boolean; title: string; text: string } {
  if (phone.permission !== "granted") return { ok: false, reached: false, title: "This phone does not get alerts", text: "Alerts are turned off for Supercheck on this phone." };
  if (!device.pushEnabled) return { ok: false, reached: false, title: "This phone is not connected yet", text: "Open the app with a connection, then send a test alert." };
  if (!device.breakThrough) return { ok: false, reached: true, title: "Urgent alerts may not wake you", text: "They stay quiet when this phone is silent." };
  if (!phone.urgent) {
    return Platform.OS === "android"
      ? { ok: false, reached: true, title: "Urgent alerts may not wake you", text: "For both On-call pages and Urgent, enable sound, high importance and Do Not Disturb override." }
      : { ok: false, reached: true, title: "Urgent alerts get through Focus", text: "The silent switch still mutes their sound." };
  }
  return { ok: true, reached: true, title: "Urgent alerts are enabled", text: "Send a test alert to check the volume." };
}
