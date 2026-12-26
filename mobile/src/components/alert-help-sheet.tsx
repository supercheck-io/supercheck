import { Linking, Platform, View } from "react-native";

import { Sheet } from "@/components/sheet";
import { Button, Txt } from "@/components/ui";

/** What most often holds an alert back outside the app. */
const CAUSES: [string, string][] =
  Platform.OS === "android"
    ? [
        ["Battery saving", "Set battery use to Unrestricted. Some phones also keep a list of sleeping apps: leave Supercheck off it."],
        ["An app you rarely open", "Turn off the setting that pauses Supercheck when it is unused. Android can stop its alerts after a few months."],
        ["Do Not Disturb", "Let On-call pages and Urgent override it. All other alerts wait."],
        ["Volume", "Urgent alerts use the alarm volume, other alerts the notification volume."],
        ["A work profile", "While it is paused, the apps in it stay silent."],
      ]
    : [
        ["Focus and Do Not Disturb", "Add Supercheck to the apps your Focus lets through."],
        ["Notification settings", "Turn on Sounds, Lock Screen and Time Sensitive for Supercheck, and leave it out of the scheduled summary."],
        ["Volume", "Alerts use the volume of the ringtone, not of your music."],
        ["Apple Watch", "While your iPhone is locked, alerts can go to your watch instead."],
      ];

export function AlertHelpSheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title="Alerts late or missing?" text="Send a test alert first. If it does not arrive in a few seconds, check these on your phone." onClose={onClose}>
      {CAUSES.map(([title, text]) => (
        <View key={title} accessible>
          <Txt kind="strong">{title}</Txt>
          <Txt color="mutedText">{text}</Txt>
        </View>
      ))}
      <Button primary label="Open the phone's settings" onPress={() => void Linking.openSettings().catch(() => undefined)} />
      <Button label="Close" onPress={onClose} />
    </Sheet>
  );
}
