import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import {
  Activity, ArrowRightLeft, Bell, ChevronDown, ChevronRight, CircleCheck, CircleDot, HeartPulse, MessageSquare, Pencil, RotateCcw, Siren, Sparkles, TriangleAlert, UserCheck,
} from "@/components/icons";
import { Txt, type Icon } from "@/components/ui";
import { clock, moment } from "@/lib/format";
import { TOUCH, useColors, type ColorName } from "@/lib/theme";
import type { TimelineEvent } from "@/lib/types";

/** The names the server gives, drawn with the icons of the web page. */
const ICONS: Record<string, Icon> = {
  activity: Activity, arrows: ArrowRightLeft, bell: Bell, check: CircleCheck, dot: CircleDot, heart: HeartPulse, message: MessageSquare, pencil: Pencil,
  reopen: RotateCcw, siren: Siren, sparkles: Sparkles, "user-check": UserCheck, warning: TriangleAlert,
};
const TONES: Record<string, [wash: ColorName, icon: ColorName]> = {
  amber: ["warningWash", "warningText"], blue: ["blueWash", "blue"], emerald: ["successWash", "successText"], rose: ["failureWash", "failureText"], slate: ["muted", "mutedText"], violet: ["purpleWash", "ai"],
};

type Entry = { key: string; events: TimelineEvent[]; title: string | null };

/** One entry per line, or per group of paging lines that the server joined. */
function toEntries(events: TimelineEvent[]): Entry[] {
  const entries: Entry[] = [];
  for (const event of events) {
    const last = entries.at(-1);
    if (event.group && last?.key === event.group.id) last.events.push(event);
    else entries.push({ key: event.group?.id ?? event.id, events: [event], title: event.group?.title ?? null });
  }
  return entries;
}

export function Timeline({ events }: { events: TimelineEvent[] }) {
  const entries = toEntries(events);
  return (
    <View>
      {entries.map((entry, index) => {
        const last = index === entries.length - 1;
        return entry.title ? <Group key={entry.key} title={entry.title} events={entry.events} last={last} /> : <Line key={entry.key} event={entry.events[0]!} last={last} />;
      })}
    </View>
  );
}

/** The icon in its circle, with the line that leads to the next one. */
function Rail({ icon, tone, last }: { icon?: string; tone?: string; last: boolean }) {
  const colors = useColors();
  // An older server names none, and a newer one may name one this build does not know.
  const EventIcon = (icon && ICONS[icon]) || CircleDot;
  const [wash, color] = (tone && TONES[tone]) || TONES.slate!;
  return (
    <View style={styles.rail}>
      <View style={[styles.circle, { backgroundColor: colors[wash] }]}><EventIcon size={15} color={colors[color]} /></View>
      {last ? null : <View style={[styles.line, { backgroundColor: colors.border }]} />}
    </View>
  );
}

function Line({ event, last }: { event: TimelineEvent; last: boolean }) {
  return (
    <View style={styles.entry}>
      <Rail icon={event.icon} tone={event.tone} last={last} />
      <View style={styles.words}>
        <Txt>{event.title}</Txt>
        <Txt kind="small" color="mutedText">{[event.actor, moment(event.at)].filter(Boolean).join(", ")}</Txt>
        {event.body ? <Txt kind="small" color="mutedText" numberOfLines={8} selectable style={styles.body}>{event.body}</Txt> : null}
      </View>
    </View>
  );
}

function Group({ title, events, last }: { title: string; events: TimelineEvent[]; last: boolean }) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const warning = events.find((event) => event.icon === "warning");
  const newest = events[0]!;
  const oldest = events.at(-1)!;
  const from = moment(oldest.at);
  const to = new Date(oldest.at).toDateString() === new Date(newest.at).toDateString() ? clock(newest.at) : moment(newest.at);
  const when = from === to ? from : `${from} to ${to}`;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <View style={styles.entry}>
      <Rail icon={warning ? "warning" : "bell"} tone={warning ? "amber" : "slate"} last={last} />
      <View style={styles.words}>
        <Pressable accessibilityRole="button" accessibilityLabel={`${title}, ${when}`} accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={({ pressed }) => [styles.group, pressed && styles.pressed]}>
          <View style={styles.fill}>
            <Txt>{title}</Txt>
            <Txt kind="small" color="mutedText">{when}</Txt>
          </View>
          <Chevron size={18} color={colors.mutedText} />
        </Pressable>
        {open ? (
          <View style={[styles.members, { borderLeftColor: colors.border }]}>
            {events.map((event) => (
              <View key={event.id}>
                <Txt kind="small">{event.title}</Txt>
                <Txt kind="small" color="mutedText">{[moment(event.at), event.body].filter(Boolean).join(". ")}</Txt>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  entry: { flexDirection: "row", gap: 12 },
  rail: { alignItems: "center", width: 28 },
  circle: { width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center" },
  line: { flex: 1, width: 2, borderRadius: 1, marginVertical: 4 },
  words: { flex: 1, minWidth: 0, paddingTop: 2, paddingBottom: 18 },
  body: { marginTop: 4 },
  group: { flexDirection: "row", alignItems: "center", gap: 8, minHeight: TOUCH },
  fill: { flex: 1, minWidth: 0 },
  pressed: { opacity: 0.6 },
  members: { gap: 10, borderLeftWidth: 2, paddingLeft: 12, marginTop: 8 },
});
