import { useMutation } from "@tanstack/react-query";
import * as Application from "expo-application";
import { useFocusEffect } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useState } from "react";
import { AppState, Platform } from "react-native";

import { BellRing, Check, ChevronsUpDown, LogOut, UserX } from "@/components/icons";
import { ProjectSheet } from "@/components/project-sheet";
import { Screen } from "@/components/screen";
import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, Dot, Heading, List, Row, SwitchRow, Txt } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";
import { confirmIdentity, identityMethod } from "@/lib/confirm-identity";
import { minuteOfDay } from "@/lib/format";
import { ALERT_LEVEL } from "@/lib/labels";
import { getAlertPermission, openAlertSettings, registerDevice, requestAlertPermission, urgentAlertsAllowed, type AlertPermission } from "@/lib/notifications";
import { useDeviceSettings, useProject } from "@/lib/queries";
import { endSession, setPreferences, useSession } from "@/lib/session";
import { useColors } from "@/lib/theme";
import type { AlertLevel, DeviceSettings, Project } from "@/lib/types";

type Phone = { permission: AlertPermission; urgent: boolean; identity: string | null };

/** What the phone's own settings allow. Read again on every return, because they change outside the app. */
function usePhone(): Phone | null {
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

/** Whether an urgent alert will be heard, in one honest sentence. */
export function alertHealth(phone: Pick<Phone, "permission" | "urgent">, device: Pick<DeviceSettings, "pushEnabled" | "breakThrough">): { ok: boolean; title: string; text: string } {
  if (phone.permission !== "granted") return { ok: false, title: "This phone does not get alerts", text: "Alerts are turned off for Supercheck on this phone." };
  if (!device.pushEnabled) return { ok: false, title: "This phone is not connected yet", text: "Open the app with a connection, then send a test alert." };
  if (!device.breakThrough) return { ok: false, title: "Urgent alerts may not wake you", text: "They stay quiet when this phone is silent." };
  if (!phone.urgent) {
    return Platform.OS === "android"
      ? { ok: false, title: "Urgent alerts may not wake you", text: "Do Not Disturb still holds them back. Allow urgent alerts to override it in the phone's settings." }
      : { ok: false, title: "Urgent alerts get through Focus", text: "The silent switch still mutes their sound." };
  }
  return { ok: true, title: "Urgent alerts will wake you", text: "They sound even when this phone is silent." };
}

export default function SettingsScreen() {
  const colors = useColors();
  const toast = useToast();
  const { me, project } = useProject();
  const { preferences } = useSession();
  const phone = usePhone();
  const settings = useDeviceSettings();
  const [sheet, setSheet] = useState<"project" | "delete" | "sign-out" | null>(null);
  const [levelOf, setLevelOf] = useState<Project | null>(null);
  const device = me.data?.device;
  const save = (change: Parameters<typeof settings.mutate>[0]) => settings.mutate(change, { onError: toast.failed });

  const test = useMutation({
    mutationFn: () => api("/api/mobile/device/test", { method: "POST" }),
    onSuccess: () => toast.done("Test alert sent"),
    onError: toast.failed,
  });
  const signOut = useMutation({
    mutationFn: async () => {
      try {
        await api("/api/mobile/device", { method: "DELETE" });
      } catch (error) {
        // Already signed out on the server. Any other failure would leave this phone ringing, so it is shown.
        if (!(error instanceof ApiError && (error.status === 401 || error.status === 403))) throw error;
      }
      await endSession();
    },
    onError: toast.failed,
    onSettled: () => setSheet(null),
  });
  const fix = async () => {
    try {
      if (phone?.permission === "ask" && (await requestAlertPermission()) === "granted") {
        await registerDevice();
        await me.refetch();
      } else await openAlertSettings(phone?.permission ?? "blocked");
    } catch (error) {
      toast.failed(error);
    }
  };
  const health = phone && device ? alertHealth(phone, device) : null;
  const fixable = phone !== null && (phone.permission !== "granted" || (Platform.OS === "android" && device?.breakThrough && !phone.urgent));

  return (
    <Screen top title="Settings" query={me}>
      {device && me.data ? (
        <>
          <List>
            {health ? <Row first title={health.title} detail={health.text} left={<Dot color={health.ok ? "success" : "warning"} />} /> : null}
            {fixable ? <Row title={phone.permission === "ask" ? "Allow alerts" : "Open the phone's settings"} onPress={() => void fix()} /> : null}
            <Row first={!health} title="Send a test alert" detail="Arrives in a few seconds" left={<BellRing size={20} color={colors.text} />} disabled={test.isPending || phone?.permission !== "granted"} onPress={() => test.mutate()} />
          </List>

          <Heading>Alerts on this phone</Heading>
          <List>
            <SwitchRow first title="Break through silent mode" detail="Severity 1 and 2 only" value={device.breakThrough} onChange={(breakThrough) => save({ breakThrough })} />
            <SwitchRow title="When a job fails" detail="A normal alert, never a loud one" value={device.jobFailures} onChange={(jobFailures) => save({ jobFailures })} />
            <SwitchRow title={`Quiet hours, ${minuteOfDay(device.quietStart)} to ${minuteOfDay(device.quietEnd)}`} detail="Only severity 1 and 2 get through" value={device.quietHours} onChange={(quietHours) => save({ quietHours })} />
            <SwitchRow title="Hide details on the lock screen" detail="Says that something needs a look, not what" value={device.hideDetails} onChange={(hideDetails) => save({ hideDetails })} />
          </List>

          {me.data.projects.length ? (
            <>
              <Heading>Which projects alert you</Heading>
              <List>
                {me.data.projects.map((item, index) => (
                  <Row key={item.id} first={index === 0} title={item.name} detail={ALERT_LEVEL[device.projectLevels[item.id] ?? "all"]} right={<ChevronsUpDown size={18} color={colors.mutedText} />} onPress={() => setLevelOf(item)} />
                ))}
              </List>
            </>
          ) : null}

          <Heading>Account</Heading>
          <List>
            <Row first title={me.data.user.name} detail={me.data.user.email} />
            {project ? <Row title={project.name} detail={`Project in ${project.organizationName}`} right={<ChevronsUpDown size={18} color={colors.mutedText} />} onPress={() => setSheet("project")} /> : null}
            {phone?.identity ? (
              <SwitchRow
                title={`Ask for ${phone.identity}`}
                detail="Before you resolve or pause"
                value={preferences.confirmIdentity}
                onChange={(on) => {
                  // Turning it off has to be proved too, or it would protect nothing.
                  if (on) setPreferences({ confirmIdentity: true });
                  else void confirmIdentity("Turn this off").then((ok) => ok && setPreferences({ confirmIdentity: false }));
                }}
              />
            ) : null}
            <Row title="Sign out" detail="This phone stops getting alerts" left={<LogOut size={20} color={colors.text} />} right={null} onPress={() => setSheet("sign-out")} />
            <Row title="Delete account" danger left={<UserX size={20} color={colors.failureText} />} right={null} onPress={() => setSheet("delete")} />
          </List>
          {Application.nativeApplicationVersion ? <Txt kind="small" color="mutedText" style={{ marginTop: 18, textAlign: "center" }}>{`Version ${Application.nativeApplicationVersion}`}</Txt> : null}
        </>
      ) : null}

      {sheet === "project" ? <ProjectSheet onClose={() => setSheet(null)} /> : null}
      {sheet === "sign-out" ? (
        <Sheet title="Sign out?" text="This phone stops getting alerts until you sign in again." onClose={() => setSheet(null)}>
          <Button primary label="Sign out" busy={signOut.isPending} onPress={() => signOut.mutate()} />
          <Button label="Stay signed in" onPress={() => setSheet(null)} />
        </Sheet>
      ) : null}
      {sheet === "delete" ? (
        <Sheet title="Delete your account?" text="You lose access on the web too. You sign in and confirm it on the Supercheck website." onClose={() => setSheet(null)}>
          <Button
            danger
            label="Continue on the website"
            onPress={() => {
              setSheet(null);
              // Reads the account again afterwards: a deleted one signs this phone out.
              void WebBrowser.openBrowserAsync(`${SERVER_URL}/account/delete`).then(() => me.refetch());
            }}
          />
          <Button label="Keep my account" onPress={() => setSheet(null)} />
        </Sheet>
      ) : null}
      {levelOf && device ? (
        <Sheet title={levelOf.name} text="Which incidents alert you on this phone?" onClose={() => setLevelOf(null)}>
          <List>
            {(Object.keys(ALERT_LEVEL) as AlertLevel[]).map((level, index) => {
              const selected = (device.projectLevels[levelOf.id] ?? "all") === level;
              return (
                <Row
                  key={level}
                  first={index === 0}
                  title={ALERT_LEVEL[level]}
                  selected={selected}
                  right={selected ? <Check size={20} color={colors.text} /> : null}
                  onPress={() => {
                    save({ projectLevels: { ...device.projectLevels, [levelOf.id]: level } });
                    setLevelOf(null);
                  }}
                />
              );
            })}
          </List>
        </Sheet>
      ) : null}
    </Screen>
  );
}
