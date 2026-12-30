import { StyleSheet, View } from "react-native";

import { ArrowRight, CalendarClock, Mail, MessageSquare, PhoneCall, Repeat, ShieldCheck, Smartphone, UserRound } from "@/components/icons";
import { Badge, List, Row, Txt, type Icon } from "@/components/ui";
import { clock, duration, moment, shiftDay, shiftRange, timeLeft } from "@/lib/format";
import { initials, nameOf, stepRows } from "@/lib/on-call";
import { useColors, type ColorName } from "@/lib/theme";
import type { Person, Policy, RecentPage } from "@/lib/types";

type ToneOf = (id: string) => ColorName;

/** Someone's initials in their colour. The name is always next to it. */
export function Avatar({ person, tone }: { person: Person; tone: ColorName }) {
  const colors = useColors();
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.circle, { backgroundColor: `${colors[tone]}33`, borderColor: colors[tone] }]}>
      <Txt kind="badge" maxFontSizeMultiplier={1.1}>{initials(person.name)}</Txt>
    </View>
  );
}

/** How much of a running shift is left: the bar empties. */
export function TimeLeft({ startsAt, endsAt, now, tone }: { startsAt: string; endsAt: string; now: number; tone: ColorName }) {
  const colors = useColors();
  const end = Date.parse(endsAt);
  const left = Math.min(1, Math.max(0, (end - now) / (end - Date.parse(startsAt))));
  return (
    <View style={styles.left}>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={[styles.track, { backgroundColor: colors.border }]}>
        <View style={[styles.track, { width: `${left * 100}%`, backgroundColor: colors[tone] }]} />
      </View>
      <Txt kind="small" color="mutedText">{timeLeft(endsAt, now)}</Txt>
    </View>
  );
}

/** Start and end in columns that line up from row to row, so no date breaks in the middle. */
export function ShiftTimes({ startsAt, endsAt }: { startsAt: string; endsAt: string | null }) {
  const colors = useColors();
  const column = (at: string) => (
    <View style={styles.time}>
      <Txt kind="small" color="mutedText">{shiftDay(at)}</Txt>
      <Txt kind="small">{clock(at)}</Txt>
    </View>
  );
  return (
    <View style={styles.times}>
      {column(startsAt)}
      <ArrowRight size={16} color={colors.mutedText} />
      {endsAt ? column(endsAt) : <Txt kind="small" color="mutedText">No end planned</Txt>}
    </View>
  );
}

/** A shift as a row: whose or which, and when. */
export function ShiftRow({ title, shift, person, tone, first, onPress }: { title: string; shift: { startsAt: string; endsAt: string | null }; person?: Person; tone?: ColorName; first: boolean; onPress?: () => void }) {
  const { startsAt, endsAt } = shift;
  const when = endsAt ? shiftRange({ startsAt, endsAt }) : `From ${shiftDay(startsAt)}, ${clock(startsAt)}`;
  return <Row first={first} title={title} label={`${title}, ${when}`} left={person && tone ? <Avatar person={person} tone={tone} /> : undefined} below={<ShiftTimes startsAt={startsAt} endsAt={endsAt} />} onPress={onPress} />;
}

const METHOD: Record<string, string> = { email: "Email", chat: "Channel", push: "Phone", call: "Phone call" };
const METHOD_ICON: Record<string, Icon> = { email: Mail, chat: MessageSquare, push: Smartphone, call: PhoneCall };

/** Who was paged lately, how, and whether the incident was acknowledged after it. */
export function RecentPages({ pages, userId, toneOf, onOpen }: { pages: RecentPage[]; userId: string | undefined; toneOf: ToneOf; onOpen: (incidentId: string) => void }) {
  const colors = useColors();
  return (
    <List>
      {pages.map(({ id, at, person, channel, incident, methods, acknowledged }, index) => {
        const who = person ? nameOf(person, userId) : (channel?.name ?? "");
        const how = methods.length ? methods.map((method) => METHOD[method] ?? method).join(", ") : "Not sent";
        const state = acknowledged === null ? "" : acknowledged ? "Acknowledged" : "Not acknowledged";
        const what = `#${incident.number} ${incident.title}`;
        return (
          <Row
            key={id}
            first={index === 0}
            title={who}
            detail={what}
            lines={1}
            label={[who, what, how, moment(at), state].filter(Boolean).join(", ")}
            left={person ? <Avatar person={person} tone={toneOf(person.id)} /> : <View style={[styles.circle, { borderColor: colors.border }]}><MessageSquare size={15} color={colors.mutedText} /></View>}
            below={
              <View style={styles.how}>
                {methods.map((method) => {
                  const MethodIcon = METHOD_ICON[method];
                  return MethodIcon ? <MethodIcon key={method} size={14} color={colors.mutedText} /> : null;
                })}
                <Txt kind="small" color={methods.length ? "mutedText" : "failureText"} style={styles.words}>{how}</Txt>
                {state ? <Badge label={state} tone={acknowledged ? "success" : "warning"} /> : null}
              </View>
            }
            badge={<Txt kind="small" color="mutedText">{moment(at)}</Txt>}
            onPress={() => onOpen(incident.id)}
          />
        );
      })}
    </List>
  );
}

/** The icon and colour of each kind of step, as on the web (app/src/components/on-call/policy-steps.tsx). */
const KIND: Record<ReturnType<typeof stepRows>[number]["kind"], [Icon, ColorName]> = {
  schedule: [CalendarClock, "respond"],
  user: [UserRound, "blue"],
  channel: [MessageSquare, "communicate"],
  repeat: [Repeat, "typeSlate"],
  admins: [ShieldCheck, "blue"],
};

/** The steps of a policy in order: who, and how long after the step before it. */
export function PolicySteps({ policy, nowOn, userId }: { policy: Policy; /** Who is on call on a schedule. */ nowOn: (scheduleId: string) => Person | null | undefined; userId: string | undefined }) {
  const colors = useColors();
  return (
    <List>
      {stepRows(policy, nowOn, userId).map(({ title, detail, wait, kind }, index) => {
        const when = wait === null ? "At once" : `${duration(wait * 60_000)} later`;
        const [KindIcon, tone] = KIND[kind];
        return (
          <Row
            key={index}
            first={index === 0}
            title={title}
            detail={detail}
            label={[index < policy.steps.length ? `Step ${index + 1}` : "", title, detail, when].filter(Boolean).join(", ")}
            left={<View style={[styles.circle, { borderColor: colors.border, backgroundColor: colors.muted }]}><KindIcon size={15} color={colors[tone]} /></View>}
            badge={<Txt kind="small" color="mutedText">{when}</Txt>}
          />
        );
      })}
    </List>
  );
}

const styles = StyleSheet.create({
  circle: { width: 32, height: 32, borderRadius: 16, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  left: { flexDirection: "row", alignItems: "center", gap: 12, marginTop: 10 },
  track: { flex: 1, height: 6, borderRadius: 3, overflow: "hidden" },
  times: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12, rowGap: 4, marginTop: 4 },
  time: { minWidth: 92 },
  how: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5, marginTop: 4 },
  words: { marginRight: 6 },
});
