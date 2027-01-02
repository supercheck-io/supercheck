import type { UseQueryResult } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { Field, Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, List, Segments, SwitchRow, Txt } from "@/components/ui";
import { ApiError, unclear } from "@/lib/api";
import { usePageComponents, usePostStatus, useUnclearTry, type StatusPost } from "@/lib/queries";
import { TOUCH, useColors } from "@/lib/theme";
import type { PageStatus, Severity } from "@/lib/types";

const TEMPLATES: Record<PageStatus, string> = {
  investigating: "We are investigating a problem and will post an update soon.",
  identified: "We found the cause and are working on a fix.",
  monitoring: "A fix is in place. We are watching to confirm that it holds.",
  resolved: "This problem is fixed. Thank you for your patience.",
};
const OPTIONS: readonly (readonly [PageStatus, string])[] = [["investigating", "Investigating"], ["monitoring", "Fix in place"], ["resolved", "Resolved"]];

type Props = {
  page: { id: string; name: string };
  /** The public incident to add to. Without one, a new incident is posted. */
  updateOf: { id: string; name: string; status: PageStatus } | null;
  /** The team's own incident the new post belongs to. */
  incident: { id: string; title: string; severity: Severity } | null;
  /** Where `updateOf` comes from. */
  query: Pick<UseQueryResult, "dataUpdatedAt" | "errorUpdatedAt" | "failureCount" | "isFetching">;
  onClose: () => void;
};

export function PostStatusSheet({ onClose, query, ...props }: Props) {
  // What the sheet was opened for: the screen behind it may move on to another incident. Only the step of the same post is followed.
  const [opened] = useState(props);
  const [seenAt] = useState(query.dataUpdatedAt);
  const { page, updateOf } = props.updateOf?.id !== opened.updateOf?.id ? opened : props;
  const { incident } = opened;
  const colors = useColors();
  const toast = useToast();
  const key = ["post-status", opened.page.id, opened.updateOf?.id ?? null, opened.updateOf ? null : (incident?.id ?? null)];
  const post = usePostStatus(key);
  const lost = useUnclearTry<StatusPost>(key, query);
  const moved = post.error instanceof ApiError && post.error.status === 409;
  // Resolved by someone else: an update would open it again for customers. With a newer one in its place it may still be open: the server decides, and its no is final, since the step the post is at now is not read any more.
  const gone = Boolean(opened.updateOf && (!props.updateOf || (moved && props.updateOf.id !== opened.updateOf.id)));
  /** What is known about a post without a clear answer. Customers would read, and be emailed, a second one. */
  const outcome = () => {
    if (!lost || lost.state === "sending") return null;
    if (lost.state !== "read") return lost.state;
    const { sent } = lost;
    const now = props.updateOf;
    // An update that stays at its step changes nothing that this phone can read.
    const moves = !sent.updateOf || sent.status !== sent.expectedStatus;
    if (moves && (!sent.updateOf ? now !== null : sent.status === "resolved" ? now === null : now?.id === sent.updateOf && now.status === sent.status)) {
      // Opened with the change already on screen, this is the next update.
      return seenAt >= lost.at ? null : "posted";
    }
    if (gone) return "gone";
    // The post has moved on since, and this sheet was opened after that: a new update.
    if (!moves && now && now.status !== sent.status && seenAt >= lost.at) return null;
    // The server refuses a second move from the same step, but not a second post.
    return moves && sent.updateOf ? null : "unread";
  };
  const known = outcome();
  // Also from another sheet for the same post.
  const sending = post.isPending || lost?.state === "sending";
  const components = usePageComponents(updateOf ? undefined : page.id);
  // An update stays at the step the post is at, also when that changes meanwhile, until someone picks another.
  const start = updateOf?.status ?? "investigating";
  /** `from`: the step the post was at when the person chose. */
  const [chosen, setChosen] = useState<{ status: PageStatus; from: PageStatus } | null>(null);
  const status = chosen?.status ?? start;
  const [written, setWritten] = useState<string | null>(null);
  const message = written ?? TEMPLATES[status];
  const [name, setName] = useState(incident?.title ?? "");
  const [picked, setPicked] = useState<string[]>([]);
  const parts = components.data?.components;
  // With only one part there is nothing to choose.
  const affected = parts?.length === 1 ? [parts[0]!.id] : picked;
  const [notify, setNotify] = useState(false);

  const choose = (next: PageStatus) => {
    // Words the person wrote stay.
    if (!message.trim()) setWritten(null);
    setChosen({ status: next, from: start });
  };
  // An answer that arrives after the sheet is gone would leave the person to post it again.
  const close = () => {
    if (!post.isPending) onClose();
  };
  const send = () =>
    post.mutate(
      {
        statusPageId: page.id, status, message: message.trim(), notifySubscribers: notify,
        ...(updateOf ? { updateOf: updateOf.id, expectedStatus: chosen?.from ?? start } : { name: name.trim(), severity: incident?.severity ?? null, componentIds: affected, sreIncidentId: incident?.id ?? null }),
      },
      {
        onSuccess: () => {
          toast.done("Posted to your status page");
          onClose();
        },
        onError: (error) => {
          if (unclear(error)) toast.warn("We could not confirm that this was posted.");
          else toast.failed(error);
          // A colleague moved the post on: show the step it is at now. The words stay.
          if (error instanceof ApiError && error.status === 409) setChosen(null);
        },
      },
    );
  return (
    <Sheet title="Post to your status page" text={updateOf ? `Adds an update to "${updateOf.name}" on ${page.name}.` : `Customers see this on ${page.name}.`} onClose={close}>
      {updateOf ? (
        <Segments label="Status" options={start === "identified" ? [["identified", "Identified"], ...OPTIONS.slice(1)] : OPTIONS} value={status} onChange={choose} />
      ) : (
        <>
          <Field label="Title" value={name} onChangeText={setName} maxLength={200} placeholder="What customers notice" />
          <Segments label="Status" options={OPTIONS.slice(0, 2)} value={status} onChange={choose} />
        </>
      )}
      <Field label="Message" value={message} onChangeText={setWritten} multiline maxLength={5000} />
      {updateOf ? null : (
        <View style={styles.affected}>
          <Txt kind="small" color="mutedText">What is affected</Txt>
          {parts?.length ? (
            <View style={styles.chips}>
              {parts.map((part) => {
                const checked = affected.includes(part.id);
                return (
                  <Pressable
                    key={part.id}
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked }}
                    aria-checked={checked}
                    accessibilityLabel={part.name}
                    onPress={() => setPicked((ids) => (checked ? ids.filter((id) => id !== part.id) : [...ids, part.id]))}
                    style={[styles.chip, { borderColor: checked ? colors.text : colors.border, backgroundColor: checked ? colors.secondary : "transparent" }]}
                  >
                    <Txt kind="small">{part.name}</Txt>
                  </Pressable>
                );
              })}
            </View>
          ) : (
            <Txt kind="small">{parts ? "This status page has no components yet. Add one on the web first." : components.isError ? "The components could not be loaded." : "Loading"}</Txt>
          )}
        </View>
      )}
      <List>
        <SwitchRow first title="Email subscribers" detail="Off unless you choose it" value={notify} onChange={setNotify} />
      </List>
      {known ? (
        <Txt kind="small" color="warningText" accessibilityRole="alert">
          {known === "posted" ? "Your status page has changed since you sent this. Check it before you post anything else."
            : known === "gone" ? "This post was resolved or changed. We could not confirm that your update was posted."
            : `We could not confirm that this was posted. ${known === "checking" ? "Checking your status page." : "Check your status page before you post it again."}`}
        </Txt>
      ) : gone && !post.isPending ? <Txt kind="small" color="warningText" accessibilityRole="alert">Someone else resolved or changed this post. Your text was not sent.</Txt> : null}
      <Button primary label={known === "checking" ? "Checking" : known === "unread" ? "Post again anyway" : "Post update"} busy={sending || known === "checking"} disabled={known === "posted" || gone || !message.trim() || (!updateOf && (!name.trim() || !affected.length))} onPress={send} />
      <Button label={known === "posted" ? "Close" : "Cancel"} disabled={post.isPending} onPress={close} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  affected: { gap: 8 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minHeight: TOUCH, justifyContent: "center" },
});
