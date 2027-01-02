import { useMutation } from "@tanstack/react-query";
import * as Application from "expo-application";
import * as WebBrowser from "expo-web-browser";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Platform } from "react-native";

import { BellRing, Check, ChevronsUpDown, CircleHelp, Globe, LogOut, PhoneCall, UserX } from "@/components/icons";
import { AlertHelpSheet } from "@/components/alert-help-sheet";
import { ProjectSheet } from "@/components/project-sheet";
import { QuietHoursSheet } from "@/components/quiet-hours-sheet";
import { Screen } from "@/components/screen";
import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, Dot, Heading, List, Row, SwitchRow, Txt } from "@/components/ui";
import { api, ApiError } from "@/lib/api";
import { SERVER_URL } from "@/lib/config";
import { confirmIdentity } from "@/lib/confirm-identity";
import { minuteOfDay, shiftTime } from "@/lib/format";
import { ALERT_LEVEL } from "@/lib/labels";
import { turns } from "@/lib/on-call";
import { openAlertSettings, registerDevice, requestAlertPermission } from "@/lib/notifications";
import { alertHealth, pageProblem, usePhone } from "@/lib/phone";
import { useDeviceSettings, useOnCall, useProject } from "@/lib/queries";
import { serverName } from "@/lib/server";
import { endSession, serverOf, setPreferences, useSession } from "@/lib/session";
import { useColors } from "@/lib/theme";
import type { AlertLevel, Project } from "@/lib/types";

export default function SettingsScreen() {
  const colors = useColors();
  const router = useRouter();
  const toast = useToast();
  const { me, project } = useProject();
  const { preferences, session } = useSession();
  const server = serverOf(session);
  const phone = usePhone();
  const settings = useDeviceSettings();
  const [sheet, setSheet] = useState<"project" | "delete" | "sign-out" | "help" | "quiet" | null>(null);
  const [levelOf, setLevelOf] = useState<Project | null>(null);
  const device = me.data?.device;
  const onCall = useOnCall().data;
  const shift = onCall ? turns(onCall).current[0] : undefined;
  const openPage = (url: string) => WebBrowser.openBrowserAsync(url).catch(() => toast.warn("Could not open the page."));
  const save = (change: Parameters<typeof settings.mutate>[0]) => void settings.mutateAsync(change).catch(toast.failed);

  const test = useMutation({
    mutationFn: async (alarm: boolean) => {
      // The server may have dropped this phone since the app last asked.
      await registerDevice();
      return api("/api/mobile/device/test", { method: "POST", ...(alarm ? { body: { alarm } } : {}) });
    },
    onSuccess: (_, alarm) => toast.done(alarm ? "Test alarm sent" : "Test alert sent"),
    onError: toast.failed,
  });
  const signOut = useMutation({
    mutationFn: async () => {
      try {
        await api("/api/mobile/device", { method: "DELETE" });
      } catch (error) {
        // Already signed out on the server. Any other failure would leave this phone ringing, so it is shown.
        if (!(error instanceof ApiError && (error.status === 401 || error.code === "NOT_A_PHONE"))) throw error;
      }
      await endSession();
    },
    onError: (error) => {
      // Their own server may be gone for good, and only one can be signed in to: the sheet then offers to leave without it.
      if (server !== SERVER_URL) return;
      setSheet(null);
      toast.failed(error);
    },
  });
  const askToSignOut = () => {
    signOut.reset();
    setSheet("sign-out");
  };
  const fix = async () => {
    try {
      if (phone?.permission === "ask" && (await requestAlertPermission()) === "granted") {
        await registerDevice();
      } else await openAlertSettings(phone?.permission ?? "blocked");
    } catch (error) {
      toast.failed(error);
    }
  };
  const health = phone && device ? alertHealth(phone, device) : null;
  const pagesHeld = Boolean(onCall && !onCall.off && phone && !phone.page);
  const fixable = phone !== null && (phone.permission !== "granted" || (Platform.OS === "android" && (pagesHeld || (device?.breakThrough && !phone.urgent))));

  const serverRow = <Row title="Server" detail={`${serverName(server)}. Sign out to use another one`} left={<Globe size={20} color={colors.text} />} />;
  const signOutRow = <Row title="Sign out" detail="This phone stops getting alerts" left={<LogOut size={20} color={colors.text} />} right={null} onPress={askToSignOut} />;
  const signOutSheet =
    sheet === "sign-out" && signOut.isError ? (
      <Sheet title="Sign out without the server?" text={`${serverName(server)} could not sign this phone out, so it may keep sending alerts here. To stop them, sign this phone out on the web under Notifications, My phones.`} onClose={() => setSheet(null)}>
        <Button danger label="Sign out anyway" onPress={() => void endSession()} />
        <Button label="Stay signed in" onPress={() => setSheet(null)} />
      </Sheet>
    ) : sheet === "sign-out" ? (
      <Sheet title={shift ? "Sign out while on call?" : "Sign out?"} text={shift ? `You are on call for ${shift.schedule.name}${shift.endsAt ? ` until ${shiftTime(shift.endsAt)}` : ""}. This phone will not ring until you sign in again.` : "This phone stops getting alerts until you sign in again."} onClose={() => setSheet(null)}>
        {shift ? <Button primary label="Stay signed in" onPress={() => setSheet(null)} /> : null}
        <Button primary={!shift} danger={Boolean(shift)} label="Sign out" busy={signOut.isPending} onPress={() => signOut.mutate()} />
        {shift ? null : <Button label="Stay signed in" onPress={() => setSheet(null)} />}
      </Sheet>
    ) : null;

  return (
    <Screen query={me} whenFailed={<><List>{serverRow}{signOutRow}</List>{signOutSheet}</>}>
      {device && me.data ? (
        <>
          <List>
            {health ? <Row first title={health.title} detail={health.text} lines={4} left={<Dot color={health.ok ? "success" : "warning"} />} /> : null}
            {fixable ? <Row title={phone.permission === "ask" ? "Allow alerts" : "Open the phone's settings"} detail={phone.permission === "granted" && pagesHeld ? pageProblem(phone, device)?.text : undefined} lines={3} onPress={() => void fix()} /> : null}
            <Row first={!health} title="Send a test alert" detail={test.isPending && !test.variables ? "Sending…" : "Arrives in a few seconds"} left={<BellRing size={20} color={colors.text} />} disabled={test.isPending || phone?.permission !== "granted"} onPress={() => test.mutate(false)} />
            <Row title="Alerts late or missing?" left={<CircleHelp size={20} color={colors.text} />} onPress={() => setSheet("help")} />
          </List>

          {onCall && !onCall.off ? (
            <>
              <Heading>On-call</Heading>
              <List>
                <Row first title="Test the on-call alarm" detail={test.isPending && test.variables ? "Sending…" : "Plays the long alarm of a real page"} left={<BellRing size={20} color={colors.text} />} disabled={test.isPending || phone?.permission !== "granted"} onPress={() => test.mutate(true)} />
                <Row title="Pages always ring" detail="Also in quiet hours and for projects that are off" left={<PhoneCall size={20} color={colors.text} />} onPress={() => router.dismissTo("/on-call")} />
              </List>
            </>
          ) : null}

          <Heading>Alerts on this phone</Heading>
          <List>
            <SwitchRow first title="Break through silent mode" detail="SEV1 and SEV2 only" value={device.breakThrough} onChange={(breakThrough) => save({ breakThrough })} />
            <SwitchRow title="When a job fails" detail="A normal alert, never a loud one" value={device.jobFailures} onChange={(jobFailures) => save({ jobFailures })} />
            <SwitchRow title={`Quiet hours, ${minuteOfDay(device.quietStart)} to ${minuteOfDay(device.quietEnd)}`} detail="Only SEV1 and SEV2 get through" value={device.quietHours} onChange={(quietHours) => save({ quietHours })} />
            {device.quietHours ? <Row title="Change quiet hours" onPress={() => setSheet("quiet")} /> : null}
            <SwitchRow title="Hide details on the lock screen" detail="Alerts do not say what is down" value={device.hideDetails} onChange={(hideDetails) => save({ hideDetails })} />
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
            {serverRow}
            {signOutRow}
            <Row title="Delete account" danger left={<UserX size={20} color={colors.failureText} />} right={null} onPress={() => setSheet("delete")} />
          </List>
          <Heading>About</Heading>
          <List>
            <Row first title="Privacy policy" onPress={() => void openPage("https://supercheck.io/privacy")} />
            <Row title="Terms of service" onPress={() => void openPage("https://supercheck.io/terms")} />
          </List>
          {Application.nativeApplicationVersion ? <Txt kind="small" color="mutedText" style={{ marginTop: 18, textAlign: "center" }}>{`Version ${Application.nativeApplicationVersion}`}</Txt> : null}
        </>
      ) : null}

      {sheet === "project" ? <ProjectSheet onClose={() => setSheet(null)} /> : null}
      {sheet === "help" ? <AlertHelpSheet onClose={() => setSheet(null)} /> : null}
      {sheet === "quiet" && device ? <QuietHoursSheet start={device.quietStart} end={device.quietEnd} onSave={save} onClose={() => setSheet(null)} /> : null}
      {signOutSheet}
      {sheet === "delete" ? (
        <Sheet title="Delete your account?" text="You lose access on the web too. You sign in and confirm it on the web." onClose={() => setSheet(null)}>
          <Button
            danger
            label="Continue on the web"
            onPress={() => {
              setSheet(null);
              // Reads the account again afterwards: a deleted one signs this phone out.
              void openPage(`${server}/account/delete`).then(() => me.refetch());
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
                    save({ projectLevels: { ...settings.levels(device), [levelOf.id]: level } });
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
