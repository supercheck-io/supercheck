import * as Haptics from "expo-haptics";
import { useRouter } from "expo-router";
import { useState } from "react";
import { Image, Pressable, StyleSheet, View } from "react-native";

import { BellRing, CalendarClock, ChevronDown, Settings } from "@/components/icons";
import { PostStatusSheet } from "@/components/post-status-sheet";
import { ProjectSheet } from "@/components/project-sheet";
import { IncidentRow, MonitorRow, RunRow } from "@/components/rows";
import { Screen, useOnline } from "@/components/screen";
import { useToast } from "@/components/toast";
import { TopLineBanner, type BannerButton } from "@/components/top-line-banner";
import { Dot, Empty, Heading, IconButton, List, Row, Txt } from "@/components/ui";
import { WaitingList } from "@/components/waiting-list";
import { plural, shiftTime } from "@/lib/format";
import type { MonitorState } from "@/lib/labels";
import { onCallText, thenText, turns } from "@/lib/on-call";
import { alertHealth, pageProblem, usePhone } from "@/lib/phone";
import { acknowledgedText, useAcknowledge, useHome, useOnCall, useProject, useRefreshOnCall } from "@/lib/queries";
import { TOUCH, useColors } from "@/lib/theme";
import { NOT_LIVE_AFTER_MS, noOnCallLine, notLiveLine, updatingLine, type TopLineAction } from "@/lib/top-line";
import type { StatusPage } from "@/lib/types";
import { useNow } from "@/lib/use-now";

const TALLY: [Exclude<MonitorState, "pending">, string][] = [["down", "Down"], ["up", "Up"], ["planned", "Planned"], ["paused", "Paused"]];

export default function HomeScreen() {
  const colors = useColors();
  const router = useRouter();
  const { me, project, can } = useProject();
  const home = useHome();
  const [picking, setPicking] = useState(false);
  const [posting, setPosting] = useState<StatusPage | null>(null);
  const phone = usePhone();
  const device = me.data?.device;
  const { data: onCall, isError } = useOnCall();
  // Without a fresh answer Home cannot know that a page is waiting.
  const unknown = isError;
  const refresh = useRefreshOnCall();
  const time = useNow();
  const online = useOnline();
  const toast = useToast();
  const { current, upcoming } = onCall ? turns(onCall, time) : { current: [], upcoming: [] };
  const shift = current[0] ?? upcoming[0];
  const problem = phone && device && (current.length ? pageProblem(phone, device) : alertHealth(phone, device).reached ? null : { title: "This phone does not get alerts", text: "" });
  const data = home.data;
  // Old news is never shown as news: offline or a failed read is not live, and an old answer is being updated.
  const age = Math.max(0, time - home.dataUpdatedAt);
  const late = data && (!online || home.isError) ? notLiveLine(data.at) : data && age > NOT_LIVE_AFTER_MS ? updatingLine(data.at) : null;
  // On-call is read on its own: a page it knows of first must not sit above a green sentence.
  // "Still working on this?" is not one: the server's sentence leaves it out too.
  const pages = onCall?.waiting.filter((incident) => !incident.asked) ?? [];
  const waitsHere = pages.some((incident) => incident.project.id === project?.id);
  const unseen = pages.length > 0 && data?.line?.tone === "success" && (data.line.key !== "clear:elsewhere" || waitsHere);
  // A page here and no open incident: the answer is older than the page, also when its sentence is not green.
  const older = waitsHere && data?.incidents?.open.length === 0 && data.line?.tone !== "failure";
  const behind = data?.line && (unseen || older) ? updatingLine(data.at) : null;
  // An older server sends no sentence, and the phone has no rule of its own to make one.
  const line = late ?? behind ?? (unknown && data?.line?.tone === "success" ? noOnCallLine : data?.line);
  // The server's clock moved on by the age of its answer, so a wrong clock on this phone does no harm.
  const now = data ? Date.parse(data.at) + age : time;
  const top = line?.actions.find((action) => action.type === "acknowledge" || action.type === "open_incident");
  const topId = top && "incidentId" in top ? top.incidentId : undefined;
  const waiting = onCall?.waiting.filter((incident) => incident.asked || incident.id !== topId) ?? [];
  // From the answer the button is drawn from: On-call may already know of a newer opening.
  const acknowledge = useAcknowledge(topId ?? "", data?.incidents?.open.find((incident) => incident.id === topId)?.openingAt);
  const take = () =>
    acknowledge.mutate(undefined, {
      onSuccess: (result) => {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
        toast.done(acknowledgedText(result));
      },
      onError: toast.failed,
    });
  // What only the web can do is left out.
  const button = (action: TopLineAction): BannerButton | null => {
    switch (action.type) {
      case "acknowledge": return { label: "Acknowledge", onPress: take, busy: acknowledge.isPending };
      case "open_incident": return { label: "Open incident", onPress: () => router.push({ pathname: "/incident/[id]", params: { id: action.incidentId } }) };
      case "open_monitor": return { label: "Open the monitor", onPress: () => router.push({ pathname: "/monitor/[id]", params: { id: action.monitorId } }) };
      case "open_monitors": return { label: "Open monitors", onPress: () => router.navigate("/monitors") };
      case "open_maintenance": return { label: "Show planned monitors", onPress: () => router.navigate({ pathname: "/monitors", params: { state: "planned", tap: String(Date.now()) } }) };
      case "open_run": return { label: "Open the run", onPress: () => router.push({ pathname: "/run/[id]", params: { id: action.runId } }) };
      case "open_schedule": return { label: "Open the schedule", onPress: () => router.push({ pathname: "/schedule/[id]", params: { id: action.scheduleId, projectId: project!.id } }) };
      default: return null;
    }
  };
  // Beside another button, "Open incident" is what a tap on the title does.
  const details = line?.actions.find((action) => action.type === "open_incident");
  const titled = details && line && line.actions.length > 1 ? button(details) : null;
  const open = data?.incidents?.open ?? [];
  const others = open.filter((incident) => incident.id !== topId);
  const down = data?.monitors?.counts.down ?? 0;
  const hurts = down > 0 || open.some((incident) => incident.displayStatus !== "monitoring");
  const works = Boolean(data?.works) && !waitsHere;
  const header = (
    <View style={styles.header}>
      <Pressable accessibilityRole="button" accessibilityLabel={`Project ${project?.name ?? ""}. Switch project`} onPress={() => setPicking(true)} style={styles.project}>
        <Image source={require("../../../assets/logo.png")} style={styles.logo} />
        <Txt kind="heading" numberOfLines={1} style={styles.projectName}>{project?.name ?? "Supercheck"}</Txt>
        <ChevronDown size={18} color={colors.mutedText} />
      </Pressable>
      <View style={styles.headerButtons}>
        <IconButton label="Alerts" icon={BellRing} onPress={() => router.push("/alerts")} />
        <IconButton label="Settings" icon={Settings} onPress={() => router.push("/settings")} />
      </View>
    </View>
  );
  if (me.data && !project) {
    return (
      <Screen top header={header} query={me}>
        <Empty title="No project yet" text="Create a project on the web, or ask a colleague to invite you." />
      </Screen>
    );
  }
  return (
    <Screen top header={header} query={project ? home : me} refresh={refresh}>
      {data ? (
        <>
          {waiting.length ? <View style={styles.waiting}><WaitingList waiting={waiting} /></View> : null}
          {line ? <TopLineBanner line={line} now={now} userId={me.data?.user.id} buttons={line.actions.flatMap((action) => (titled && action === details ? [] : (button(action) ?? [])))} onOpen={titled?.onPress} /> : null}
          {problem || shift || unknown ? (
            <View style={styles.silent}>
              <List>
                {unknown ? <Row first title="On-call could not be loaded" detail="Someone may be waiting for you. Pull down to try again" left={<Dot color="warning" />} /> : null}
                {problem ? <Row first={!unknown} title={problem.title} detail={current.length ? "You are on call. Fix it in Settings" : "Fix it in Settings"} left={<Dot color="warning" />} onPress={() => router.navigate("/settings")} /> : null}
                {shift ? (
                  <Row
                    first={!problem && !unknown}
                    title={current.length ? onCallText(shift) : `On call from ${shiftTime(shift.startsAt)}`}
                    detail={current.length > 1 ? `${thenText(shift)}. On call in ${plural(current.length, "schedule")}` : current.length ? thenText(shift) : shift.schedule.name}
                    left={<CalendarClock size={20} color={current.length ? colors.cyan : colors.mutedText} />}
                    onPress={() => router.navigate("/on-call")}
                  />
                ) : null}
              </List>
            </View>
          ) : null}
          {data.monitors ? (
            <View style={styles.tally}>
              {TALLY.map(([state, label], index) => {
                const count = data.monitors!.counts[state];
                return (
                  <Pressable
                    key={state}
                    accessibilityRole="button"
                    accessibilityLabel={`${plural(count, "monitor")} ${label.toLowerCase()}. Show them`}
                    onPress={() => router.navigate({ pathname: "/monitors", params: { state, tap: String(Date.now()) } })}
                    style={[styles.count, index > 0 && { borderLeftWidth: 1, borderLeftColor: colors.border, paddingLeft: 12 }]}
                  >
                    <Txt style={styles.number} color={state === "down" && count ? "failureText" : "text"} maxFontSizeMultiplier={1.4}>{count}</Txt>
                    <Txt kind="badge" color="mutedText" numberOfLines={1} maxFontSizeMultiplier={1.25}>{label}</Txt>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {others.length ? (
            <>
              <Heading>{topId ? "Also open" : "Open incidents"}</Heading>
              <List>{others.map((incident, index) => <IncidentRow key={incident.id} incident={incident} first={index === 0} />)}</List>
            </>
          ) : null}
          {data.monitors?.down.length ? (
            <>
              <Heading>Down now</Heading>
              <List>{data.monitors.down.map((monitor, index) => <MonitorRow key={monitor.id} {...monitor} state="down" changedAt={monitor.since} first={index === 0} />)}</List>
            </>
          ) : null}
          {data.failedJobs?.length ? (
            <>
              <Heading>Failed jobs</Heading>
              <List>{data.failedJobs.map((job, index) => <RunRow key={job.runId} id={job.runId} name={job.jobName} status={job.status} at={job.at} first={index === 0} />)}</List>
            </>
          ) : null}
          {data.statusPages?.length ? (
            <>
              <Heading>{data.statusPages.length === 1 ? "Your status page" : "Your status pages"}</Heading>
              <List>
                {data.statusPages.map((page, index) => {
                  const untold = !late && !page.incident && hurts;
                  const stale = !late && Boolean(page.incident) && works;
                  return (
                    <Row
                      key={page.id}
                      first={index === 0}
                      title={page.incident?.name ?? "No incident posted"}
                      detail={untold ? `Customers do not know about this yet, ${page.name}` : stale ? `Tell customers it is fixed, ${page.name}` : page.name}
                      left={<Dot color={page.incident || untold ? "warning" : late ? "mutedText" : "success"} />}
                      onPress={can.postStatus ? () => setPosting(page) : undefined}
                    />
                  );
                })}
              </List>
            </>
          ) : null}
          {data.incidents?.resolved.length ? (
            <>
              <Heading>Recently resolved</Heading>
              <List>{data.incidents.resolved.map((incident, index) => <IncidentRow key={incident.id} incident={incident} first={index === 0} />)}</List>
            </>
          ) : null}
        </>
      ) : null}
      {picking ? <ProjectSheet onClose={() => setPicking(false)} /> : null}
      {posting ? (
        <PostStatusSheet
          page={posting}
          query={home}
          updateOf={data?.statusPages?.find((page) => page.id === posting.id)?.incident ?? null}
          incident={open.find((incident) => incident.id === topId) ?? open[0] ?? null}
          onClose={() => setPosting(null)}
        />
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  header: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingLeft: 18, paddingRight: 8, minHeight: 52 },
  headerButtons: { flexDirection: "row" },
  project: { flexDirection: "row", alignItems: "center", gap: 9, flexShrink: 1, minHeight: TOUCH },
  projectName: { flexShrink: 1 },
  logo: { width: 26, height: 26 },
  waiting: { marginBottom: 14 },
  silent: { marginTop: 18 },
  tally: { flexDirection: "row", marginTop: 18 },
  count: { flex: 1, minHeight: 54, justifyContent: "center" },
  number: { fontFamily: "Geist-SemiBold", fontSize: 24, lineHeight: 29, fontVariant: ["tabular-nums"] },
});
