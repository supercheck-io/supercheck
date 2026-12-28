import { useRouter } from "expo-router";
import { Platform, StyleSheet, View } from "react-native";

import { BellRing, Moon, Siren, SlidersHorizontal } from "@/components/icons";
import { Screen } from "@/components/screen";
import { Button, Txt, type Icon } from "@/components/ui";
import { registerDevice, requestAlertPermission } from "@/lib/notifications";
import { setPreferences } from "@/lib/session";
import { useColors } from "@/lib/theme";

const REASONS: [Icon, string, string][] = [
  [Siren, "SEV1 and SEV2 are loud", "You choose if they may break through silent mode."],
  [Moon, "Everything else is a normal alert", "Quiet hours hold these back. On-call pages still ring."],
  [SlidersHorizontal, "You decide per project", "Change it at any time in Settings."],
];

export default function AllowAlertsScreen() {
  const colors = useColors();
  const router = useRouter();
  const close = () => {
    setPreferences({ askedForAlerts: true });
    router.replace("/");
  };
  const allow = async () => {
    try {
      if ((await requestAlertPermission()) === "granted") await registerDevice();
    } catch {
      // Settings shows whether alerts work and offers the way to fix them.
    }
    close();
  };
  return (
    <Screen top>
      <View style={styles.words}>
        <BellRing size={34} color={colors.text} />
        <Txt kind="page" accessibilityRole="header">Let Supercheck reach you</Txt>
        <Txt color="mutedText">Without permission, this phone stays silent when your site goes down.</Txt>
        <View style={styles.reasons}>
          {REASONS.map(([ReasonIcon, title, text]) => (
            <View key={title} style={styles.reason}>
              <ReasonIcon size={21} color={colors.mutedText} />
              <View style={styles.fill}>
                <Txt kind="strong">{title}</Txt>
                <Txt kind="small" color="mutedText">{text}</Txt>
              </View>
            </View>
          ))}
        </View>
      </View>
      <View style={styles.buttons}>
        <Button primary label="Continue" onPress={() => void allow()} />
        {/* Apple wants this screen to lead to its own question and nowhere else. */}
        {Platform.OS === "ios" ? null : <Button label="Not now" onPress={close} />}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  words: { flexGrow: 1, gap: 12, paddingTop: 48 },
  reasons: { gap: 18, marginTop: 18 },
  reason: { flexDirection: "row", gap: 14 },
  buttons: { gap: 10, paddingTop: 28 },
});
