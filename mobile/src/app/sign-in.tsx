import { useMutation } from "@tanstack/react-query";
import { Image, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button, Txt } from "@/components/ui";
import { ApiError, ConnectionError } from "@/lib/api";
import { useSession } from "@/lib/session";
import { signIn } from "@/lib/sign-in";
import { useColors } from "@/lib/theme";

export default function SignInScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { endedByServer } = useSession();
  const start = useMutation({ mutationFn: signIn });
  const problem = start.error
    ? start.error instanceof ApiError || start.error instanceof ConnectionError
      ? start.error.message
      : "The sign-in did not finish. Try again."
    : endedByServer
      ? "You were signed out. Sign in again to keep getting alerts on this phone."
      : null;
  return (
    <View style={[styles.page, { backgroundColor: colors.page, paddingTop: insets.top + 24, paddingBottom: Math.max(insets.bottom, 24) }]}>
      <View style={styles.column}>
        <View style={styles.words}>
          <Image source={require("../../assets/logo.png")} style={styles.logo} accessibilityIgnoresInvertColors accessibilityLabel="Supercheck" />
          <Txt kind="page" accessibilityRole="header">Know first when something breaks</Txt>
          <Txt color="mutedText">Sign in with your Supercheck Cloud account.</Txt>
        </View>
        {problem ? (
          <View accessibilityLiveRegion="polite" style={[styles.problem, { backgroundColor: colors.warningWash }]}>
            <Txt kind="small" color="warningText">{problem}</Txt>
          </View>
        ) : null}
        <Button primary label="Sign in" busy={start.isPending} onPress={() => start.mutate()} />
        <Txt kind="small" color="mutedText" style={styles.note}>Your browser opens to sign you in. The app never sees your password.</Txt>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, alignItems: "center", paddingHorizontal: 22 },
  column: { flex: 1, width: "100%", maxWidth: 480, gap: 14 },
  words: { flex: 1, justifyContent: "center", gap: 10 },
  logo: { width: 64, height: 64, marginBottom: 14 },
  problem: { borderRadius: 12, padding: 12 },
  note: { textAlign: "center" },
});
