import { useState } from "react";
import { StyleSheet, View } from "react-native";

import { Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, List, Row, Txt } from "@/components/ui";
import { ApiError, errorText } from "@/lib/api";
import { notPagedText, pagingText, questionText } from "@/lib/on-call";
import { acknowledgedText, useAcknowledge, useOnCallPeople, usePaging, usePassPage, useProject } from "@/lib/queries";
import { useColors } from "@/lib/theme";
import type { Paging } from "@/lib/types";
import { useNow } from "@/lib/use-now";

/** Who is being alerted for this incident and who is next, with a way to pass it on, until someone acknowledges, and while that person is asked if they are still on it. When nobody was paged it says why, also afterwards. */
export function PagingCard({ id, runId, open, needsSomeone, userId, canUpdate }: { id: string; runId?: string | null; open: boolean; needsSomeone: boolean; userId: string | undefined; canUpdate: boolean }) {
  const colors = useColors();
  const toast = useToast();
  const now = useNow();
  const data = usePaging(id, { live: needsSomeone, open }).data;
  const paging = data?.paging;
  const notPaged = data?.notPaged;
  const pass = usePassPage(id);
  /** The step that was on screen when the list was opened: paging may move on behind it. */
  const [choosing, setChoosing] = useState<Pick<Paging, "runId" | "position"> | null>(null);
  const answer = useAcknowledge(id);
  const why = notPaged ? notPagedText(notPaged) : "";
  const question = open && !needsSomeone && paging?.question;
  const text = paging && (needsSomeone ? why || pagingText(paging, userId, now) : question && questionText(paging, userId, now));
  if (why && !text) return <Txt color="mutedText">{why}</Txt>;
  if (!paging || !text) return null;
  const { next, pagedNow, position } = paging;
  const live = needsSomeone && paging.status === "paging";
  // The same person again is no one to pass it on to.
  const name = next?.type === "admins" ? "the project admins" : next?.name && next.name !== pagedNow?.person?.name ? next.name : null;
  const moving = !next || Date.parse(next.at) <= now;
  return (
    <View style={[styles.card, { backgroundColor: live ? colors.failureWash : colors.warningWash }]}>
      <Txt kind="strong" color={live ? "failureText" : "warningText"} accessibilityLiveRegion="polite">{text}</Txt>
      {question && canUpdate && question.person.id === userId ? (
        <Button primary label="Still on it" busy={answer.isPending} onPress={() => answer.mutate(runId, { onSuccess: (result) => toast.done(result.acknowledgedBy ? acknowledgedText(result) : "Noted. You still have it."), onError: toast.failed })} />
      ) : null}
      {live && canUpdate ? (
        <View style={styles.actions}>
          {name && position > 0 ? (
            <Button label={`Pass to ${name}`} busy={pass.isPending} disabled={moving} onPress={() => pass.mutate({ action: "escalate", position, shown: paging }, { onSuccess: () => toast.done(`Alerting ${name}`), onError: toast.failed })} share />
          ) : null}
          <Button label="Someone else" disabled={pass.isPending} onPress={() => setChoosing(paging)} share />
        </View>
      ) : null}
      {choosing ? <PassSheet id={id} shown={choosing} userId={userId} onClose={() => setChoosing(null)} /> : null}
    </View>
  );
}

function PassSheet({ id, shown, userId, onClose }: { id: string; shown: Pick<Paging, "runId" | "position">; userId: string | undefined; onClose: () => void }) {
  const toast = useToast();
  const { projectId } = useProject();
  const people = useOnCallPeople(projectId);
  const pass = usePassPage(id);
  const others = people.data?.people.filter((person) => person.id !== userId);
  return (
    <Sheet title="Pass it to" text="They are alerted now, and keep being alerted until someone acknowledges." onClose={onClose}>
      {others?.length ? (
        <List>
          {others.map((person, index) => (
            <Row
              key={person.id}
              first={index === 0}
              title={person.name}
              detail={person.emailOnly ? "Email only, no phone to wake them" : undefined}
              disabled={pass.isPending}
              onPress={() =>
                pass.mutate({ action: "pass", userId: person.id, shown }, {
                  onSuccess: () => {
                    toast.done(`Alerting ${person.name}`);
                    onClose();
                  },
                  onError: (error) => {
                    toast.failed(error);
                    // Refused for the step this list was opened for, so trying again from here cannot work.
                    if (error instanceof ApiError && error.status === 409) onClose();
                  },
                })
              }
            />
          ))}
        </List>
      ) : (
        <Txt color="mutedText">{people.isError ? errorText(people.error) : others ? "Nobody else in this project can be on call." : "Loading people"}</Txt>
      )}
      <Button label="Cancel" onPress={onClose} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 14, padding: 15, gap: 12, marginTop: 14 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 10 },
});
