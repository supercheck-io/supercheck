import { useRouter } from "expo-router";
import { useState } from "react";
import { Image, Pressable, StyleSheet, View } from "react-native";

import { BellRing, CalendarClock, ChevronDown, CircleCheck, Settings } from "@/components/icons";
import { PostStatusSheet } from "@/components/post-status-sheet";
import { ProjectSheet } from "@/components/project-sheet";
import { IncidentRow, MonitorRow, RunRow } from "@/components/rows";
import { Screen } from "@/components/screen";
import { Button, Dot, Empty, Heading, IconButton, List, Row, Txt } from "@/components/ui";
import { WaitingList } from "@/components/waiting-list";
import { plural, shiftTime, since } from "@/lib/format";
import type { MonitorState } from "@/lib/labels";
import { onCallText, thenText, turns } from "@/lib/on-call";
import { alertHealth, pageProblem, usePhone } from "@/lib/phone";
import { useHome, useOnCall, useProject, useRefreshOnCall } from "@/lib/queries";
import { TOUCH, useColors, type ColorName } from "@/lib/theme";
import type { Home, StatusPage } from "@/lib/types";
import { useNow } from "@/lib/use-now";

type Verdict = { tone: "failure" | "warning" | "success"; state: string; title: string; text: string; incidentId?: string };

/** The one sentence that answers "is something wrong, and is somebody on it?". */
/** `waitsForMe`: On-call asked this person to take the newest incident here. `waitingIn`: this project, when an incident of another one waits for this person. Then only this project is well, not everything. */
export function verdict({ monitors, incidents }: Home, userId: string | undefined, waitingIn?: string, waitsForMe = false): Verdict {
  const down = monitors?.counts.down ?? 0;
  const incident = incidents?.open[0];
  if (incident) {
    const mine = incident.assigneeUserId !== null && incident.assigneeUserId === userId;
    const handler = waitsForMe ? "You were paged. Nobody has acknowledged it yet." : mine ? "You are handling it." : incident.assigneeName ? `${incident.assigneeName} is handling it.` : incident.acknowledgedAt ? "It is acknowledged." : "Nobody has acknowledged this yet.";
    const watching = incident.displayStatus === "monitoring";
    return {
      tone: watching || (monitors && !down) ? "warning" : "failure",
      state: watching ? "Watching the fix" : `Open for ${since(incident.createdAt)}`,
      title: incident.title,
      text: handler,
      incidentId: incident.id,
    };
  }
  if (down) return { tone: "failure", state: "Down now", title: down === 1 ? `${monitors!.down[0]?.name ?? "A monitor"} is down` : `${plural(down, "monitor")} are down`, text: "No incident is open for this." };
  const watched = monitors ? monitors.counts.up + monitors.counts.planned + monitors.counts.pending : 0;
  if (monitors && !watched) return { tone: "warning", state: "Nothing is watched", title: "No monitor is running", text: monitors.counts.paused ? "All monitors in this project are paused." : "Create your first monitor on the web." };
  // Never says that all is well about something this person may not see.
  if (!monitors) return { tone: "success", state: "No open incidents", title: "Nobody has reported a problem", text: "You do not have access to this project's monitors." };
  if (!monitors.counts.up) return monitors.counts.pending
    ? { tone: "warning", state: "Waiting for checks", title: "No results yet", text: "Waiting for the first monitor check." }
    : { tone: "warning", state: "Maintenance", title: "No monitor is running", text: "Monitoring is suspended during planned maintenance." };
  if (waitingIn) return { tone: "success", state: "Nothing wrong here", title: `${waitingIn} is working`, text: "The incident above is in another project." };
  return { tone: "success", state: "All clear", title: "Everything we watch is working", text: monitors.counts.pending ? `${plural(monitors.counts.pending, "monitor")} still waiting for a first check.` : "No open incidents." };
}

const TALLY: [Exclude<MonitorState, "pending">, string][] = [["down", "Down"], ["up", "Up"], ["planned", "Planned"], ["paused", "Paused"]];
const WASH: Record<Verdict["tone"], [ColorName, ColorName]> = { failure: ["failureWash", "failureText"], warning: ["warningWash", "warningText"], success: ["successWash", "successText"] };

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
  const time = useNow(30_000);
  const { current, upcoming } = onCall ? turns(onCall, time) : { current: [], upcoming: [] };
  const shift = current[0] ?? upcoming[0];
  const problem = phone && device && (current.length ? pageProblem(phone, device) : alertHealth(phone, device).reached ? null : { title: "This phone does not get alerts", text: "" });
  const data = home.data;
  const newest = data?.incidents?.open[0]?.id;
  const waiting = onCall?.waiting.filter((incident) => incident.asked || incident.id !== newest) ?? [];
  const here = data && verdict(data, me.data?.user.id, waiting.length || unknown ? project?.name : undefined, onCall?.waiting.some((incident) => !incident.asked && incident.id === newest));
  const now = here && unknown && here.tone === "success" ? { ...here, text: "No open incidents in this project." } : here;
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
      {data && now ? (
        <>
          {waiting.length ? <View style={styles.waiting}><WaitingList waiting={waiting} /></View> : null}
          <View style={[styles.verdict, { backgroundColor: colors[WASH[now.tone][0]] }]}>
            <View style={styles.state}>
              {now.tone === "success" ? <CircleCheck size={17} color={colors.successText} /> : <Dot color={now.tone} />}
              <Txt kind="strong" color={WASH[now.tone][1]}>{now.state}</Txt>
            </View>
            <Txt kind="title" accessibilityRole="header">{now.title}</Txt>
            <Txt style={styles.verdictText}>{now.text}</Txt>
            {now.incidentId ? <Button primary label="Open incident" onPress={() => router.push({ pathname: "/incident/[id]", params: { id: now.incidentId! } })} style={styles.open} /> : null}
          </View>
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
                    onPress={() => router.navigate({ pathname: "/monitors", params: { state } })}
                    style={[styles.count, index > 0 && { borderLeftWidth: 1, borderLeftColor: colors.border, paddingLeft: 12 }]}
                  >
                    <Txt style={styles.number} color={state === "down" && count ? "failureText" : "text"} maxFontSizeMultiplier={1.4}>{count}</Txt>
                    <Txt kind="badge" color="mutedText" numberOfLines={1} maxFontSizeMultiplier={1.25}>{label}</Txt>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {(data.incidents?.open.length ?? 0) > 1 ? (
            <>
              <Heading>Also open</Heading>
              <List>{data.incidents!.open.slice(1).map((incident, index) => <IncidentRow key={incident.id} incident={incident} first={index === 0} />)}</List>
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
                  const untold = !page.incident && now.tone === "failure";
                  const stale = Boolean(page.incident) && now.tone === "success";
                  return (
                    <Row
                      key={page.id}
                      first={index === 0}
                      title={page.incident?.name ?? "No incident posted"}
                      detail={untold ? `Customers do not know about this yet, ${page.name}` : stale ? `Tell customers it is fixed, ${page.name}` : page.name}
                      left={<Dot color={page.incident || untold ? "warning" : "success"} />}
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
          updateOf={posting.incident}
          incident={data?.incidents?.open[0] ?? null}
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
  verdict: { marginHorizontal: -18, paddingHorizontal: 18, paddingVertical: 22 },
  state: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 },
  verdictText: { marginTop: 8 },
  open: { marginTop: 16 },
  waiting: { marginBottom: 14 },
  silent: { marginTop: 18 },
  tally: { flexDirection: "row", marginTop: 18 },
  count: { flex: 1, minHeight: 54, justifyContent: "center" },
  number: { fontFamily: "Geist-SemiBold", fontSize: 24, lineHeight: 29, fontVariant: ["tabular-nums"] },
});
