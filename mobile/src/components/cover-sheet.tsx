import { useState } from "react";
import { ActivityIndicator } from "react-native";

import { Check } from "@/components/icons";
import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, Heading, List, Row, Txt } from "@/components/ui";
import { ApiError, errorText } from "@/lib/api";
import { shiftRange } from "@/lib/format";
import { coverSpans } from "@/lib/on-call";
import { useCover, useOnCallPeople } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { Person } from "@/lib/types";

type Props = {
  schedule: { id: string; name: string; projectId: string };
  shift: { person: Person | null; startsAt: string; endsAt: string; /** Missing from an older server. */ coverId?: string | null };
  /** The day picked in the calendar, to change only that one. */
  day?: { start: Date; end: Date };
  userId: string;
  onClose: () => void;
};

/** Hands the person's own shift to a colleague, or takes over someone else's. It counts at once: nobody has to agree first. */
export function CoverSheet({ schedule, shift, day, userId, onClose }: Props) {
  const colors = useColors();
  const toast = useToast();
  const mine = shift.person?.id === userId;
  const people = useOnCallPeople(mine ? schedule.projectId : undefined);
  const cover = useCover(schedule.projectId, schedule.id);
  // Fixed while the sheet is open, so that a choice never changes under the finger.
  const [opened] = useState(() => new Date());
  const spans = coverSpans(shift, opened, day);
  const [picked, setPicked] = useState(0);
  const [person, setPerson] = useState<Person | null>(null);
  const span = spans[picked]!;
  const now = span.startsAt <= opened;
  const others = people.data?.people.filter((other) => other.id !== userId) ?? [];

  const save = () =>
    cover.mutate(
      { userId: mine ? person!.id : userId, startsAt: span.startsAt.toISOString(), endsAt: span.endsAt.toISOString(), shown: shift },
      {
        onSuccess: () => {
          toast.done(mine ? `Handed over to ${person!.name}` : now ? "You are on call now" : "You took over");
          onClose();
        },
        onError: (error) => {
          toast.failed(error);
          // The shift changed: trying again from here cannot work.
          if (error instanceof ApiError && error.status === 409) onClose();
        },
      },
    );
  return (
    <Sheet
      title={mine ? "Hand over" : shift.person ? `Take over from ${shift.person.name}` : "Take this time"}
      text={`${schedule.name}, ${shiftRange({ startsAt: span.startsAt.toISOString(), endsAt: span.endsAt.toISOString() })}.${mine ? " They get a message about it." : ""}`}
      onClose={onClose}
    >
      {spans.length > 1 ? (
        <List>
          {spans.map(({ label }, index) => (
            <Row key={label} first={index === 0} title={label} selected={index === picked} right={index === picked ? <Check size={20} color={colors.text} /> : null} onPress={() => setPicked(index)} />
          ))}
        </List>
      ) : null}
      {mine ? (
        <>
          <Heading first>To</Heading>
          {people.isPending ? <ActivityIndicator accessibilityLabel="Loading people" color={colors.mutedText} /> : null}
          {people.isError ? (
            <>
              <Txt color="mutedText">{errorText(people.error)}</Txt>
              <Button label="Try again" onPress={() => void people.refetch()} />
            </>
          ) : null}
          {people.data && !others.length ? <Txt color="mutedText">Nobody else in this project can be on call.</Txt> : null}
          {others.length ? (
            <List>
              {others.map((other, index) => (
                <Row key={other.id} first={index === 0} title={other.name} detail={other.emailOnly ? "Email only, no phone to wake them" : undefined} selected={other.id === person?.id} right={other.id === person?.id ? <Check size={20} color={colors.text} /> : null} onPress={() => setPerson(other)} />
              ))}
            </List>
          ) : null}
        </>
      ) : null}
      <Button primary label={mine ? (person ? `Hand over to ${person.name}` : "Hand over") : "Take over"} disabled={mine && !person} busy={cover.isPending} onPress={save} />
      <Button label="Cancel" onPress={onClose} />
    </Sheet>
  );
}
