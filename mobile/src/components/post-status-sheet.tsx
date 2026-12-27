import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";

import { Field, Sheet } from "@/components/sheet";
import { useToast } from "@/components/toast";
import { Button, List, Segments, SwitchRow, Txt } from "@/components/ui";
import { usePageComponents, usePostStatus } from "@/lib/queries";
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
  onClose: () => void;
};

export function PostStatusSheet({ page, updateOf, incident, onClose }: Props) {
  const colors = useColors();
  const toast = useToast();
  const post = usePostStatus();
  const components = usePageComponents(updateOf ? undefined : page.id);
  // An update stays at the step the post is at, also when that changes meanwhile, until someone picks another.
  const start = updateOf?.status ?? "investigating";
  const [chosen, setChosen] = useState<PageStatus | null>(null);
  const status = chosen ?? start;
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
    setChosen(next);
  };
  const send = () =>
    post.mutate(
      {
        statusPageId: page.id, status, message: message.trim(), notifySubscribers: notify,
        ...(updateOf ? { updateOf: updateOf.id } : { name: name.trim(), severity: incident?.severity ?? null, componentIds: affected, sreIncidentId: incident?.id ?? null }),
      },
      {
        onSuccess: () => {
          toast.done("Posted to your status page");
          onClose();
        },
        onError: toast.failed,
      },
    );
  return (
    <Sheet title="Post to your status page" text={updateOf ? `Adds an update to "${updateOf.name}" on ${page.name}.` : `Customers see this on ${page.name}.`} onClose={onClose}>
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
      <Button primary label="Post update" busy={post.isPending} disabled={!message.trim() || (!updateOf && (!name.trim() || !affected.length))} onPress={send} />
      <Button label="Cancel" onPress={onClose} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  affected: { gap: 8 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  chip: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, minHeight: TOUCH, justifyContent: "center" },
});
