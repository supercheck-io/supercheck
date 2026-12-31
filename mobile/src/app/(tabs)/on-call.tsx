import { useFocusEffect, useIsFocused, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { StyleSheet, View } from "react-native";

import { CoverSheet } from "@/components/cover-sheet";
import { PhoneCall } from "@/components/icons";
import { Avatar, PolicySteps, RecentPages, ShiftRow, TimeLeft } from "@/components/on-call-parts";
import { Loading, Screen, useOnline } from "@/components/screen";
import { useToast } from "@/components/toast";
import { Button, Dot, Empty, Heading, List, Row, Txt } from "@/components/ui";
import { WaitingList } from "@/components/waiting-list";
import { shiftTime } from "@/lib/format";
import { keepLink } from "@/lib/links";
import { nameOf, onCallText, thenText, turnEnd, turns, type Turn } from "@/lib/on-call";
import { personTones } from "@/lib/person-tone";
import { pageProblem, usePhone } from "@/lib/phone";
import { useAcknowledgeAll, useOnCall, usePolicies, useProject, useRecentPages, useRefreshOnCall, useSchedules } from "@/lib/queries";
import { getSession } from "@/lib/session";
import { useColors } from "@/lib/theme";
import type { OnCallSchedule, ShiftView } from "@/lib/types";
import { useNow } from "@/lib/use-now";

/** Am I on call, will this phone wake me, and who else is? */
export default function OnCallScreen() {
  const colors = useColors();
  const router = useRouter();
  const query = useOnCall();
  const acknowledge = useAcknowledgeAll();
  const toast = useToast();
  const { me, project, projectId } = useProject();
  // Pulling down reads the first query itself; asking for it here too would start it twice.
  const refresh = [useRefreshOnCall("schedules"), useRefreshOnCall("pages"), useRefreshOnCall("policies")];
  const focused = useIsFocused();
  // The session expired while this was on screen, such as after a link to it: it opens again after the sign-in.
  useFocusEffect(useCallback(() => () => { if (!getSession()) keepLink("/on-call"); }, []));
  const phone = usePhone();
  const now = useNow(30_000);
  const [handing, setHanding] = useState<Turn | null>(null);
  const data = query.data;
  const all = useSchedules(projectId, Boolean(data && !data.off), focused);
  const pages = useRecentPages(projectId, Boolean(data && !data.off), focused);
  const policies = usePolicies(projectId, Boolean(data && !data.off), focused);
  // The whole project's policy first: a service's own is the exception.
  const steps = (policies.data?.policies ?? []).filter((policy) => policy.wholeProject || policy.services.length).sort((a, b) => Number(b.wholeProject) - Number(a.wholeProject));
  const recent = pages.data?.pages ?? [];
  const online = useOnline();
  // On old data a change could replace what a colleague did meanwhile.
  const stale = query.isError || !online;
  const userId = me.data?.user.id;
  const device = me.data?.device;
  const problem = phone && device ? pageProblem(phone, device) : null;
  const { current, upcoming } = data ? turns(data, now) : { current: [], upcoming: [] };
  /** Someone's colour on a schedule, or on the first one that knows them. */
  const toneOn = (schedule?: Pick<OnCallSchedule, "members" | "covers">) => personTones({ members: schedule?.members ?? [], covers: schedule?.covers ?? [] });
  const projects = new Set(data?.schedules.map((schedule) => schedule.project.id)).size;
  const open = (id: string, inProject: string) => router.push({ pathname: "/schedule/[id]", params: { id, projectId: inProject } });
  // Those this person is on first, then the organization's others, which open through the project on screen.
  const mine = new Set(data?.schedules.map((schedule) => schedule.id));
  const listed: (Pick<OnCallSchedule, "id" | "name" | "onCallNow" | "members" | "covers"> & { project?: OnCallSchedule["project"] })[] = [
    ...(data?.schedules ?? []),
    ...(all.data?.schedules.filter((schedule) => !mine.has(schedule.id)) ?? []),
  ];
  const toneOf = (id: string) => toneOn(listed.find((schedule) => [...(schedule.members ?? []), ...(schedule.covers ?? []).map((cover) => cover.person)].some((person) => person.id === id)))(id);
  // Nothing to show yet, and no answer that says there is nothing.
  const unread = all.isError || (all.isPaused && !all.data);
  /** Being on call there wakes nobody. An older server does not say, an old answer may be wrong, and the server lists a person's own schedules only when a policy uses them. */
  const pagesNobody = (id: string) => {
    if (mine.has(id) || all.isError || all.isPaused) return false;
    const schedule = all.data?.schedules.find((item) => item.id === id);
    return schedule?.usedBy?.length === 0 && schedule.usedByOthers === false;
  };
  const nowOn = (id: string) => {
    const schedule = all.data?.schedules.find((item) => item.id === id);
    const person = schedule?.onCallNow?.person;
    // They cannot respond in this project, so its pages go to someone else: no name is better than a wrong one.
    if (person && schedule.usedBy.find((use) => use.id === projectId)?.skipped.some((away) => away.id === person.id)) return undefined;
    return schedule && (person ?? null);
  };
  // Both are about the project on screen, which only needs a name where there are more.
  const inProject = project && me.data && me.data.projects.length > 1 ? ` in ${project.name}` : "";
  const none = !listed.length && !data?.waiting.length && (all.data !== undefined || (me.data !== undefined && !projectId));
  const loading = !listed.length && !data?.waiting.length && !none && !data?.off && !unread && !me.isError && !me.isPaused;
  /** Shifts of one person that follow each other are one, as on the card above. */
  const nowText = (id: string, shift: ShiftView) => {
    const mine = shift.person.id === userId ? current.find((turn) => turn.schedule.id === id) : undefined;
    const end = mine ? mine.endsAt : turnEnd(shift, all.data?.schedules.find((item) => item.id === id)?.shifts);
    return nameOf(shift.person, userId) + (end ? ` until ${shiftTime(end)}` : "");
  };
  /** The shift as the schedule has it: the end of a person's own row can be weeks away, or unknown. */
  const running = (turn: Turn) => turn.schedule.onCallNow;

  return (
    <Screen top title="On-call" query={query} refresh={() => Promise.all([...refresh.map((read) => read()), me.refetch()])}>
      {data?.waiting.length ? (
        <View style={styles.waiting}>
          <WaitingList waiting={data.waiting} />
          {data.waiting.length > 1 ? (
            <Button label={data.waiting.every((incident) => incident.asked) ? "Still on all of them" : "Acknowledge all"} busy={acknowledge.isPending} onPress={() => acknowledge.mutate(data.waiting, {
              onSuccess: ({ taken, refused, unconfirmed }) => {
                const already = taken.length ? `Already acknowledged: ${taken.join(", ")}.` : "";
                const problems = [
                  refused.length ? `Not acknowledged: ${refused.join(", ")}. Open ${refused.length === 1 ? "it" : "them"} and try again.` : "",
                  unconfirmed.length ? `Could not confirm: ${unconfirmed.join(", ")}. If still listed, acknowledge again.` : "",
                ].filter(Boolean);
                if (problems.length) toast.warn([...problems, already].filter(Boolean).join(" "));
                else toast.done(!already ? "Acknowledged. Reminders stop." : taken.length < data.waiting.length ? `${already} The others are acknowledged now.` : already);
              },
            })} />
          ) : null}
        </View>
      ) : null}
      {loading ? <Loading /> : null}
      {current.map((turn) => (
        <View key={turn.schedule.id} style={[styles.now, { backgroundColor: colors.card }]}>
          <View style={styles.state}>
            <PhoneCall size={17} color={colors.cyan} />
            <Txt kind="strong" color="cyan">{projects > 1 ? turn.schedule.project.name : "On call now"}</Txt>
          </View>
          <Txt kind="title" accessibilityRole="header">{onCallText(turn)}</Txt>
          <Txt color="mutedText">{thenText(turn)}</Txt>
          {turn.endsAt && userId ? <TimeLeft startsAt={turn.startsAt} endsAt={turn.endsAt} now={now} tone={toneOn(turn.schedule)(userId)} /> : null}
          {turn.schedule.canCover && running(turn)?.person.id === userId ? <Button label="Hand over" disabled={stale} onPress={() => setHanding(turn)} style={styles.hand} /> : null}
        </View>
      ))}
      {data?.schedules.length && phone && device ? (
        <List>
          <Row
            first
            title={problem?.title ?? "This phone will wake you"}
            detail={problem?.text ?? "Pages repeat every minute until acknowledged or escalated."}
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
                detail={[schedule.onCallNow ? nowText(schedule.id, schedule.onCallNow) : "Nobody is on call", projects > 1 ? (schedule.project?.name ?? "") : ""].filter(Boolean).join(", ") + (pagesNobody(schedule.id) ? ". Pages nobody: no escalation policy uses it" : "")}
                lines={6}
                left={schedule.onCallNow ? <Avatar person={schedule.onCallNow.person} tone={toneOn(schedule)(schedule.onCallNow.person.id)} /> : <Dot color="failure" />}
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
              <ShiftRow key={`${turn.schedule.id}${turn.startsAt}`} first={index === 0} title={turn.schedule.name} shift={turn} onPress={() => open(turn.schedule.id, turn.schedule.project.id)} />
            ))}
          </List>
        </>
      ) : null}
      {steps.length ? (
        <>
          <Heading>{`Who is paged${inProject}`}</Heading>
          <View style={styles.policies}>{steps.map((policy) => (
            <View key={policy.id} style={styles.policy}>
              {steps.length > 1 || !policy.wholeProject ? <Txt kind="small" color="mutedText">{`${policy.name}. For ${[...(policy.wholeProject ? ["the whole project"] : []), ...policy.services.map((service) => service.name)].join(", ")}`}</Txt> : null}
              <PolicySteps policy={policy} nowOn={nowOn} userId={userId} />
            </View>
          ))}</View>
        </>
      ) : null}
      {recent.length ? (
        <>
          <Heading>{`Recent pages${inProject}`}</Heading>
          <RecentPages pages={recent.slice(0, 5)} userId={userId} toneOf={toneOf} onOpen={(id) => router.push({ pathname: "/incident/[id]", params: { id } })} />
        </>
      ) : null}
      {policies.isError || pages.isError ? <Empty title={`Paging${inProject} could not be loaded`} text={policies.data || pages.data ? "What is shown may be out of date. Pull down to try again." : "Pull down to try again."} /> : null}
      {data?.off ? <Empty title="On-call is not available" text="This server does not offer on-call." /> : null}
      {unread ? <Empty title="Schedules could not be loaded" text={all.data ? "Who is on call may be out of date. Pull down to try again." : "Pull down to try again."} /> : null}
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
  policies: { gap: 16 },
  policy: { gap: 8 },
});
