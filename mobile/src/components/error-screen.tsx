import type { ErrorBoundaryProps } from "expo-router";
import { StyleSheet, View } from "react-native";

import { Button, Empty } from "@/components/ui";
import { useColors } from "@/lib/theme";

/** Shown when a screen fails to draw. It stands above every provider, so it uses none. */
export function ErrorScreen({ retry }: ErrorBoundaryProps) {
  return (
    <View style={[styles.page, { backgroundColor: useColors().page }]}>
      <Empty title="This screen stopped working" text="Alerts still reach this phone. If trying again does not help, close the app and open it.">
        <Button primary label="Try again" onPress={() => void retry()} style={styles.retry} />
      </Empty>
    </View>
  );
}

const styles = StyleSheet.create({ page: { flex: 1, justifyContent: "center" }, retry: { marginTop: 14, minWidth: 160 } });
