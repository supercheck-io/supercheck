import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { Minus, Plus } from "@/components/icons";
import { Sheet } from "@/components/sheet";
import { Button, IconButton, List, Row, Txt } from "@/components/ui";
import { minuteOfDay } from "@/lib/format";

const STEP = 30;
const DAY = 24 * 60;

/** The next or previous half hour, around midnight. */
export const stepTime = (minute: number, direction: 1 | -1) => ((direction === 1 ? Math.floor(minute / STEP) + 1 : Math.ceil(minute / STEP) - 1) * STEP + DAY) % DAY;

function Time({ title, value, onChange, first }: { title: string; value: number; onChange: (value: number) => void; first?: boolean }) {
  return (
    <Row
      first={first}
      title={title}
      right={
        <View style={styles.time}>
          <IconButton label={`${title}: 30 minutes earlier`} icon={Minus} onPress={() => onChange(stepTime(value, -1))} />
          <Txt kind="strong" accessibilityLiveRegion="polite" style={styles.value}>{minuteOfDay(value)}</Txt>
          <IconButton label={`${title}: 30 minutes later`} icon={Plus} onPress={() => onChange(stepTime(value, 1))} />
        </View>
      }
    />
  );
}

export function QuietHoursSheet({ start, end, onSave, onClose }: { start: number; end: number; onSave: (times: { quietStart: number; quietEnd: number }) => void; onClose: () => void }) {
  const [quietStart, setStart] = useState(start);
  const [quietEnd, setEnd] = useState(end);
  // The server reads equal times as the whole day.
  const allDay = quietStart === quietEnd;
  return (
    <Sheet title="Quiet hours" text={allDay ? "It is quiet all day. Only severity 1 and 2 make a sound." : "Only severity 1 and 2 make a sound. Other alerts arrive silently."} onClose={onClose}>
      <List>
        <Time first title="From" value={quietStart} onChange={setStart} />
        <Time title="Until" value={quietEnd} onChange={setEnd} />
      </List>
      <Button
        primary
        label="Save"
        onPress={() => {
          onSave({ quietStart, quietEnd });
          onClose();
        }}
      />
      <Button label="Cancel" onPress={onClose} />
    </Sheet>
  );
}

const styles = StyleSheet.create({ time: { flexDirection: "row", alignItems: "center" }, value: { minWidth: 52, textAlign: "center", fontVariant: ["tabular-nums"] } });
