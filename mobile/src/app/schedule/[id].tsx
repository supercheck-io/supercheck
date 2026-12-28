import { Stack, useLocalSearchParams } from "expo-router";

import { Avatar, ShiftRow } from "@/components/on-call-parts";
import { ScheduleCalendar } from "@/components/schedule-calendar";
import { Screen } from "@/components/screen";
import { Dot, Heading, List, Row } from "@/components/ui";
import { shiftTime } from "@/lib/format";
import { nameOf } from "@/lib/on-call";
import { personTones } from "@/lib/person-tone";
import { useProject, useRefreshOnCall, useSchedule } from "@/lib/queries";
import { useNow } from "@/lib/use-now";

/** One schedule: who is on call now, a two-week calendar, and what comes next. Changing the rotation itself is done on the web. */
export default function ScheduleScreen() {
  const { id, projectId } = useLocalSearchParams<{ id: string; projectId: string }>();
  const { me } = useProject();
  const query = useSchedule(projectId, id);
  const refresh = useRefreshOnCall();
  const now = useNow(30_000);
  const schedule = query.data?.schedule;
  const userId = me.data?.user.id;
  const toneOf = schedule && personTones(schedule);
  const later = schedule?.shifts?.filter((shift) => Date.parse(shift.startsAt) > now).slice(0, 8) ?? [];
  return (
    <Screen query={query} refresh={refresh}>
      <Stack.Screen options={{ title: schedule?.name ?? "Schedule" }} />
      {schedule && toneOf ? (
        <>
          <List>
            <Row
              first
              title={schedule.onCallNow ? `${nameOf(schedule.onCallNow.person, userId)} until ${shiftTime(schedule.onCallNow.endsAt)}` : "Nobody is on call"}
              detail={schedule.onCallNow ? "On call now" : "Incidents go to the next step of the policy"}
              left={schedule.onCallNow ? <Avatar person={schedule.onCallNow.person} tone={toneOf(schedule.onCallNow.person.id)} /> : <Dot color="failure" />}
            />
          </List>
          <ScheduleCalendar schedule={schedule} projectId={projectId} canCover={schedule.canCover} userId={userId} now={now} />
          {later.length ? (
            <>
              <Heading>Next shifts</Heading>
              <List>
                {later.map((shift, index) => (
                  <ShiftRow key={shift.startsAt} first={index === 0} title={`${nameOf(shift.person, userId)}${shift.cover ? ", cover" : ""}`} shift={shift} person={shift.person} tone={toneOf(shift.person.id)} />
                ))}
              </List>
            </>
          ) : null}
        </>
      ) : null}
    </Screen>
  );
}
