import { useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { AppState, Platform } from "react-native";

import { identityMethod } from "@/lib/confirm-identity";
import { getAlertPermission, urgentAlertsAllowed, type AlertPermission } from "@/lib/notifications";
import type { DeviceSettings } from "@/lib/types";

export type Phone = { permission: AlertPermission; urgent: boolean; identity: string | null };

/** What the phone's own settings allow. Read again on every return, because they change outside the app. */
export function usePhone(): Phone | null {
  const [phone, setPhone] = useState<Phone | null>(null);
  useFocusEffect(
    useCallback(() => {
      let current = true;
      const read = () =>
        void Promise.all([getAlertPermission(), urgentAlertsAllowed(), identityMethod()])
          .then(([permission, urgent, identity]) => current && setPhone({ permission, urgent, identity }))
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

/** Whether an urgent alert will be heard, in one honest sentence. `reached` is false when no alert arrives at all. */
export function alertHealth(phone: Pick<Phone, "permission" | "urgent">, device: Pick<DeviceSettings, "pushEnabled" | "breakThrough">): { ok: boolean; reached: boolean; title: string; text: string } {
  if (phone.permission !== "granted") return { ok: false, reached: false, title: "This phone does not get alerts", text: "Alerts are turned off for Supercheck on this phone." };
  if (!device.pushEnabled) return { ok: false, reached: false, title: "This phone is not connected yet", text: "Open the app with a connection, then send a test alert." };
  if (!device.breakThrough) return { ok: false, reached: true, title: "Urgent alerts may not wake you", text: "They stay quiet when this phone is silent." };
  if (!phone.urgent) {
    return Platform.OS === "android"
      ? { ok: false, reached: true, title: "Urgent alerts may not wake you", text: "Do Not Disturb still holds them back. In the phone's settings, let both On-call pages and Urgent override it." }
      : { ok: false, reached: true, title: "Urgent alerts get through Focus", text: "The silent switch still mutes their sound." };
  }
  return { ok: true, reached: true, title: "Urgent alerts will wake you", text: "They sound even when this phone is silent." };
}
