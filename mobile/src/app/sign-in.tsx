import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Image, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Field } from "@/components/sheet";
import { Button, Txt } from "@/components/ui";
import { ApiError, ConnectionError } from "@/lib/api";
import { checkServer, ServerError, serverAddress } from "@/lib/server";
import { useSession } from "@/lib/session";
import { signIn } from "@/lib/sign-in";
import { useColors } from "@/lib/theme";

export default function SignInScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { endedByServer, ownServer } = useSession();
  // Someone who was signed in to their own server most likely goes back to it.
  const [own, setOwn] = useState(ownServer !== null);
  const [address, setAddress] = useState(ownServer ?? "");
  const start = useMutation({
    mutationFn: async () => {
      if (!own) return signIn();
      const server = serverAddress(address);
      await checkServer(server);
      return signIn(server);
    },
  });
  const problem = start.error
    ? start.error instanceof ApiError || start.error instanceof ConnectionError || start.error instanceof ServerError
      ? start.error.message
      : "The sign-in did not finish. Try again."
    : endedByServer
      ? "You were signed out. Sign in again to keep getting alerts on this phone."
      : null;
  const change = (next: boolean) => {
    start.reset();
    setOwn(next);
  };
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.page }} behavior={Platform.OS === "ios" ? "padding" : "height"}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={[styles.page, { paddingTop: insets.top + 24, paddingBottom: Math.max(insets.bottom, 24) }]}>
        <View style={styles.column}>
          <View style={styles.words}>
            <Image source={require("../../assets/logo.png")} style={styles.logo} accessibilityIgnoresInvertColors accessibilityLabel="Supercheck" />
            <Txt kind="page" accessibilityRole="header">Know first when something breaks</Txt>
            <Txt color="mutedText">{own ? "Sign in to the Supercheck server you or your company runs." : "Sign in with your Supercheck Cloud account."}</Txt>
          </View>
          {problem ? (
            <View accessibilityLiveRegion="polite" style={[styles.problem, { backgroundColor: colors.warningWash }]}>
              <Txt kind="small" color="warningText">{problem}</Txt>
            </View>
          ) : null}
          {own ? (
            <Field
              label="Server address"
              value={address}
              onChangeText={setAddress}
              placeholder="https://supercheck.example.com"
              editable={!start.isPending}
              autoFocus={!address}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="url"
              inputMode="url"
              returnKeyType="go"
              onSubmitEditing={() => address.trim() && start.mutate()}
            />
          ) : null}
          <Button primary label="Sign in" busy={start.isPending} disabled={own && !address.trim()} onPress={() => start.mutate()} />
          <Txt kind="small" color="mutedText" style={styles.note}>Your browser opens to sign you in. The app never sees your password.</Txt>
          <Button label={own ? "Use Supercheck Cloud" : "Use your own server"} disabled={start.isPending} onPress={() => change(!own)} style={styles.quiet} />
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  page: { flexGrow: 1, alignItems: "center", paddingHorizontal: 22 },
  column: { flexGrow: 1, width: "100%", maxWidth: 480, gap: 14 },
  words: { flexGrow: 1, justifyContent: "center", gap: 10 },
  logo: { width: 64, height: 64, marginBottom: 14 },
  problem: { borderRadius: 12, padding: 12 },
  note: { textAlign: "center" },
  quiet: { backgroundColor: "transparent" },
});
