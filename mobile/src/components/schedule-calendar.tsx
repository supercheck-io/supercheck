import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, useWindowDimensions, View } from "react-native";

import { CoverSheet } from "@/components/cover-sheet";
import { ChevronLeft, ChevronRight } from "@/components/icons";
import { Avatar } from "@/components/on-call-parts";
import { useOnline } from "@/components/screen";
import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, IconButton, Txt } from "@/components/ui";
import { errorText } from "@/lib/api";
import { planDays, startOfDay, twoWeeks, weekBars, type DayPlan } from "@/lib/calendar-days";
import { dayPart, shiftRange } from "@/lib/format";
import { initials, shiftText } from "@/lib/on-call";
import { personTones } from "@/lib/person-tone";
import { useCalendar, useCover } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { CalendarShift, ScheduleDetail } from "@/lib/types";

/** Larger letters would not fit in a seventh of the screen; the panel below shows the same words at full size. */
const GRID_SCALE = 1.3;
const BAR = 24;

const dayName = (day: Date) => day.toLocaleDateString("en-US", { weekday: "long", day: "numeric", month: "long" });
const shortDate = (day: Date) => day.toLocaleDateString("en-US", { day: "numeric", month: "short" });

/** Two weeks of who is on call. Pick a day for its exact times, and to hand over, take over or remove cover. */
export function ScheduleCalendar({ schedule, projectId, canCover, userId, now }: { schedule: ScheduleDetail; projectId: string; canCover: boolean; userId: string | undefined; now: number }) {
  const colors = useColors();
  const toast = useToast();
  const today = startOfDay(new Date(now));
  const [page, setPage] = useState(0);
  const [picked, setPicked] = useState<Date | null>(null);
  const [covering, setCovering] = useState<CalendarShift | null>(null);
  const [removing, setRemoving] = useState<CalendarShift | null>(null);
  const cover = useCover(projectId, schedule.id);
  const days = twoWeeks(today, page);
  const query = useCalendar(projectId, schedule.id, days[0]!.start, days[13]!.end);
  const plan = planDays(days, query.data ?? { shifts: [], handovers: [] });
  const selected = picked ?? (page === 0 ? today : days[0]!.start);
  const current = plan.find((day) => day.start.getTime() === selected.getTime()) ?? plan[0]!;

  // On old data a change could replace what a colleague did meanwhile.
  const online = useOnline();
  // Beside a button, large names would break into pieces.
  const large = useWindowDimensions().fontScale > 1.3;
  const stale = query.isError || !online;
  const toneOf = useMemo(() => personTones(schedule), [schedule]);
  const look = ({ person }: CalendarShift) => {
    if (!person) return { borderWidth: 1, borderStyle: "dashed" as const, borderColor: colors.failure };
    const tone = colors[toneOf(person.id)];
    return { backgroundColor: `${tone}33`, borderLeftWidth: 3, borderLeftColor: tone };
  };
  const over = (shift: CalendarShift) => Date.parse(shift.endsAt) <= now;
  const turn = (direction: 1 | -1) => {
    setPage(page + direction);
    setPicked(null);
  };
  const label = (day: DayPlan) =>
    [dayName(day.start), day.start.getTime() === today.getTime() && "today", ...(query.data ? [day.main, ...day.short].flatMap((shift) => (shift ? [shiftText(shift, userId)] : [])) : [])].filter(Boolean).join(", ");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  return (
    <View>
      <View style={styles.head}>
        <Txt kind="heading" accessibilityRole="header" accessibilityLiveRegion="polite" style={styles.fill}>{`${shortDate(days[0]!.start)} to ${shortDate(days[13]!.start)}`}</Txt>
        <IconButton label="Previous two weeks" icon={ChevronLeft} onPress={() => turn(-1)} />
        <IconButton label="Next two weeks" icon={ChevronRight} onPress={() => turn(1)} />
      </View>
      <View style={[styles.box, { borderColor: colors.border }]}>
        <View style={styles.week} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {days.slice(0, 7).map(({ start }) => <Txt key={start.getTime()} kind="badge" color="mutedText" maxFontSizeMultiplier={GRID_SCALE} numberOfLines={1} style={styles.weekday}>{start.toLocaleDateString("en-US", { weekday: "narrow" })}</Txt>)}
        </View>
        {[plan.slice(0, 7), plan.slice(7)].map((week) => (
          <View key={week[0]!.start.getTime()} style={[styles.week, { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }]}>
            {week.map((day) => {
              const isToday = day.start.getTime() === today.getTime();
              const isSelected = day.start.getTime() === current.start.getTime();
              return (
                <Pressable
                  key={day.start.getTime()}
                  accessibilityRole="button"
                  accessibilityLabel={label(day)}
                  accessibilityState={{ selected: isSelected }}
                  aria-pressed={isSelected}
                  onPress={() => setPicked(day.start)}
                  style={[styles.day, isSelected && { backgroundColor: colors.muted }]}
                >
                  <View style={[styles.number, isToday && { borderWidth: 1.5, borderColor: colors.text }]}>
                    <Txt kind={isToday ? "strong" : "small"} color={day.end.getTime() <= now ? "mutedText" : "text"} maxFontSizeMultiplier={GRID_SCALE}>{day.start.getDate()}</Txt>
                  </View>
                </Pressable>
              );
            })}
            {/* The day buttons already say all of this to a screen reader. */}
            <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" aria-hidden style={styles.bars}>
              {weekBars(week).map(({ shift, column, days: length, first, last }) => (
                <View key={shift.startsAt} style={[styles.slot, { left: `${(column / 7) * 100}%`, width: `${(length / 7) * 100}%`, paddingLeft: first ? 2 : 0, paddingRight: last ? 2 : 0 }]}>
                  <View style={[styles.under, { backgroundColor: colors.page }]} />
                  <View style={[styles.bar, look(shift), !shift.person && !first && { borderLeftWidth: 0 }, over(shift) && styles.past]}>
                    <Txt kind="badge" color={shift.person ? "text" : "failureText"} numberOfLines={1} maxFontSizeMultiplier={GRID_SCALE}>
                      {length === 1 ? (shift.person ? initials(shift.person.name) : "–") : shift.person?.id === userId ? "You" : (shift.person?.name ?? "Nobody")}
                    </Txt>
                  </View>
                </View>
              ))}
              {week.map((day, column) => {
                const [short] = day.short;
                return short ? (
                  <View key={column} style={[styles.slot, { top: BAR + 4, left: `${(column / 7) * 100}%`, width: `${100 / 7}%`, paddingHorizontal: 2 }]}>
                    <View style={[styles.under, { backgroundColor: colors.page }]} />
                    <View style={[styles.bar, look(short), over(short) && styles.past]}>
                      <Txt kind="badge" color={short.person ? "text" : "failureText"} numberOfLines={1} maxFontSizeMultiplier={GRID_SCALE}>{`${short.person ? initials(short.person.name) : "–"}${day.short.length > 1 ? "+" : ""}`}</Txt>
                    </View>
                  </View>
                ) : null;
              })}
            </View>
          </View>
        ))}
      </View>

      <View style={styles.panel} accessibilityLiveRegion="polite">
        <Txt kind="heading">{dayName(current.start)}</Txt>
        {query.isError && !query.data ? (
          <>
            <Txt color="mutedText">{errorText(query.error)}</Txt>
            <Button label="Try again" onPress={() => void query.refetch()} />
          </>
        ) : !query.data ? (
          <ActivityIndicator accessibilityLabel="Loading the calendar" color={colors.mutedText} style={styles.loading} />
        ) : (
          current.all.map((shift) => (
            <View key={shift.startsAt} style={[styles.shift, { borderTopColor: colors.border }]}>
              {shift.person ? <Avatar person={shift.person} tone={toneOf(shift.person.id)} /> : <View style={[styles.nobody, { borderColor: colors.failure }]} />}
              <View style={styles.words}>
                <Txt kind="strong" color={shift.person ? "text" : "failureText"}>{shiftText(shift, userId)}</Txt>
                <Txt kind="small" color="mutedText">{dayPart(shift, current)}</Txt>
              </View>
              {!canCover || stale || over(shift) || current.end.getTime() <= now ? null : shift.coverId ? (
                <Button
                  label="Remove cover"
                  onPress={() => setRemoving(shift)}
                  style={[styles.action, large && styles.below]}
                />
              ) : (
                <Button label={shift.person?.id === userId ? "Hand over" : "Take over"} onPress={() => setCovering(shift)} style={[styles.action, large && styles.below]} />
              )}
            </View>
          ))
        )}
        {query.data && stale && canCover ? <Txt kind="small" color="warningText">This may be out of date, so cover cannot be changed now. Pull down to try again.</Txt> : null}
        {current.end.getTime() <= now ? <Txt kind="small" color="mutedText">Past days follow the current rotation, so they can differ from who was alerted.</Txt> : null}
      </View>
      <Txt kind="small" color="mutedText">{`Times are in your time zone, ${zone}.${zone === schedule.timezone ? "" : ` The schedule uses ${schedule.timezone}.`}`}</Txt>
      {removing ? (
        <Sheet
          title={removing.person?.id === userId ? "Remove your cover?" : `Remove cover by ${removing.person?.name ?? "this person"}?`}
          text={`${shiftRange(schedule.covers.find((item) => item.id === removing.coverId) ?? removing)}. The rotation, or other cover, applies again for this time.`}
          onClose={() => setRemoving(null)}
        >
          <Button
            danger
            label="Remove cover"
            busy={cover.isPending}
            onPress={() => cover.mutate({ remove: removing.coverId! }, { onSuccess: () => { toast.done("Cover removed"); setRemoving(null); }, onError: toast.failed })}
          />
          <Button label="Keep it" onPress={() => setRemoving(null)} />
        </Sheet>
      ) : null}
      {covering && userId ? (
        <CoverSheet
          schedule={{ id: schedule.id, name: schedule.name, projectId }}
          shift={covering}
          day={{ start: current.start, end: current.end }}
          userId={userId}
          onClose={() => setCovering(null)}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  head: { flexDirection: "row", alignItems: "center", marginTop: 18, marginBottom: 4 },
  box: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: "hidden" },
  week: { flexDirection: "row" },
  weekday: { flex: 1, textAlign: "center", paddingVertical: 6 },
  day: { flex: 1, height: 100, alignItems: "center", paddingTop: 4 },
  number: { minWidth: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center" },
  bars: { position: "absolute", top: 41, left: 0, right: 0, height: BAR * 2 + 4 },
  slot: { position: "absolute", top: 0, height: BAR },
  /** Keeps the shading of the selected day out of the see-through bar colours. */
  under: { position: "absolute", top: 0, bottom: 0, left: 2, right: 2, borderRadius: 5 },
  bar: { height: BAR, borderRadius: 5, paddingHorizontal: 4, justifyContent: "center", overflow: "hidden" },
  past: { opacity: 0.55 },
  panel: { paddingTop: 16, paddingBottom: 12, gap: 8 },
  loading: { paddingVertical: 18, alignSelf: "flex-start" },
  shift: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 10, paddingVertical: 10, borderTopWidth: StyleSheet.hairlineWidth },
  nobody: { width: 32, height: 32, borderRadius: 16, borderWidth: 1.5, borderStyle: "dashed" },
  words: { flexGrow: 1, flexShrink: 1, flexBasis: 130 },
  action: { minHeight: 48, paddingHorizontal: 14 },
  below: { flexBasis: "100%" },
});
