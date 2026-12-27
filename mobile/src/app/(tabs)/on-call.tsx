import { useIsFocused, useRouter } from "expo-router";
import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { CoverSheet } from "@/components/cover-sheet";
import { PhoneCall } from "@/components/icons";
import { Screen } from "@/components/screen";
import { useToast } from "@/components/toast";
import { Button, Dot, Empty, Heading, List, Row, Txt } from "@/components/ui";
import { WaitingList } from "@/components/waiting-list";
import { shiftRange, shiftTime } from "@/lib/format";
import { nameOf, onCallText, thenText, turns, type Turn } from "@/lib/on-call";
import { pageProblem, usePhone } from "@/lib/phone";
import { useAcknowledgeAll, useOnCall, useProject, useRefreshOnCall, useSchedules } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { OnCallSchedule } from "@/lib/types";
import { useNow } from "@/lib/use-now";

/** Am I on call, will this phone wake me, and who else is? */
export default function OnCallScreen() {
  const colors = useColors();
  const router = useRouter();
  const query = useOnCall();
  const acknowledge = useAcknowledgeAll();
  const toast = useToast();
  const { me, projectId } = useProject();
  // Pulling down reads the first query itself; asking for it here too would start it twice.
  const refresh = useRefreshOnCall("schedules");
  const focused = useIsFocused();
  const phone = usePhone();
  const now = useNow(30_000);
  const [handing, setHanding] = useState<Turn | null>(null);
  const data = query.data;
  const all = useSchedules(projectId, Boolean(data && !data.off), focused);
  const userId = me.data?.user.id;
  const device = me.data?.device;
  const problem = phone && device ? pageProblem(phone, device) : null;
  const { current, upcoming } = data ? turns(data, now) : { current: [], upcoming: [] };
  const projects = new Set(data?.schedules.map((schedule) => schedule.project.id)).size;
  const open = (id: string, inProject: string) => router.push({ pathname: "/schedule/[id]", params: { id, projectId: inProject } });
  // Those this person is on first, then the organization's others, which open through the project on screen.
  const mine = new Set(data?.schedules.map((schedule) => schedule.id));
  const listed: (Pick<OnCallSchedule, "id" | "name" | "onCallNow"> & { project?: OnCallSchedule["project"] })[] = [
    ...(data?.schedules ?? []),
    ...(all.data?.schedules.filter((schedule) => !mine.has(schedule.id)) ?? []),
  ];
  const none = !listed.length && !data?.waiting.length && (all.data !== undefined || (me.data !== undefined && !projectId));
  /** The shift as the schedule has it: the end of a person's own row can be weeks away, or unknown. */
  const running = (turn: Turn) => turn.schedule.onCallNow;

  return (
    <Screen top title="On-call" query={query} refresh={() => Promise.all([refresh(), me.refetch()])}>
      {data?.waiting.length ? (
        <View style={styles.waiting}>
          <WaitingList waiting={data.waiting} />
          {data.waiting.length > 1 ? (
            <Button label={data.waiting.every((incident) => incident.asked) ? "Still on all of them" : "Acknowledge all"} busy={acknowledge.isPending} onPress={() => acknowledge.mutate(data.waiting, {
              onSuccess: (failed) => failed.length ? toast.warn(`Not acknowledged: ${failed.join(", ")}. Open ${failed.length === 1 ? "it" : "them"} and try again.`) : toast.done("Acknowledged. Reminders stop."),
            })} />
          ) : null}
        </View>
      ) : null}
      {current.map((turn) => (
        <View key={turn.schedule.id} style={[styles.now, { backgroundColor: colors.card }]}>
          <View style={styles.state}>
            <PhoneCall size={17} color={colors.cyan} />
            <Txt kind="strong" color="cyan">{projects > 1 ? turn.schedule.project.name : "On call now"}</Txt>
          </View>
          <Txt kind="title" accessibilityRole="header">{onCallText(turn)}</Txt>
          <Txt color="mutedText">{thenText(turn)}</Txt>
          {turn.schedule.canCover && running(turn)?.person.id === userId ? <Button label="Hand over" onPress={() => setHanding(turn)} style={styles.hand} /> : null}
        </View>
      ))}
      {data?.schedules.length && phone && device ? (
        <List>
          <Row
            first
            title={problem?.title ?? "This phone will wake you"}
            detail={problem?.text ?? "Pages ring every minute, also in quiet hours."}
            lines={3}
            left={<Dot color={problem ? "warning" : "success"} />}
            onPress={problem ? () => router.navigate("/settings") : undefined}
          />
        </List>
      ) : null}
      {listed.length ? (
        <>
          <Heading>Who is on call</Heading>
          <List>
            {listed.map((schedule, index) => (
              <Row
                key={schedule.id}
                first={index === 0}
                title={schedule.name}
                detail={[schedule.onCallNow ? `${nameOf(schedule.onCallNow.person, userId)} until ${shiftTime(schedule.onCallNow.endsAt)}` : "Nobody is on call", projects > 1 ? (schedule.project?.name ?? "") : ""].filter(Boolean).join(", ")}
                left={<Dot color={schedule.onCallNow ? "success" : "failure"} />}
                onPress={() => open(schedule.id, schedule.project?.id ?? projectId!)}
              />
            ))}
          </List>
        </>
      ) : null}
      {upcoming.length ? (
        <>
          <Heading>Your next shifts</Heading>
          <List>
            {upcoming.slice(0, 5).map((turn, index) => (
              <Row key={`${turn.schedule.id}${turn.startsAt}`} first={index === 0} title={turn.endsAt ? shiftRange({ startsAt: turn.startsAt, endsAt: turn.endsAt }) : `From ${shiftTime(turn.startsAt)}`} detail={turn.schedule.name} onPress={() => open(turn.schedule.id, turn.schedule.project.id)} />
            ))}
          </List>
        </>
      ) : null}
      {data?.off ? <Empty title="On-call is not available" text="This server does not offer on-call." /> : null}
      {all.isError ? <Empty title="Schedules could not be loaded" text={all.data ? "Who is on call may be out of date. Pull down to try again." : "Pull down to try again."} /> : null}
      {me.isError && !me.data ? <Empty title="This could not be loaded" text="Pull down to try again." /> : null}
      {!data?.off && none ? <Empty title="No on-call schedule yet" text="On-call alerts one person at a time until someone acknowledges an incident. An owner or admin sets it up on the web." /> : null}
      {handing && userId && running(handing) ? (
        <CoverSheet
          schedule={{ id: handing.schedule.id, name: handing.schedule.name, projectId: handing.schedule.project.id }}
          shift={running(handing)!}
          userId={userId}
          onClose={() => setHanding(null)}
        />
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  waiting: { marginBottom: 14 },
  now: { borderRadius: 14, padding: 16, gap: 4, marginBottom: 14 },
  state: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 4 },
  hand: { marginTop: 12 },
});
