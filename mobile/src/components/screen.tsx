import { onlineManager, type UseQueryResult } from "@tanstack/react-query";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, RefreshControl, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { WifiOff } from "@/components/icons";
import { Button, Empty, Txt } from "@/components/ui";
import { ConnectionError, errorText } from "@/lib/api";
import { moment } from "@/lib/format";
import { useMe } from "@/lib/queries";
import { TOUCH, useColors } from "@/lib/theme";

export const useOnline = () => useSyncExternalStore((change) => onlineManager.subscribe(change), () => onlineManager.isOnline(), () => true);

type Query = Pick<UseQueryResult<unknown>, "data" | "error" | "isError" | "dataUpdatedAt" | "refetch" | "isPending" | "fetchStatus">;

type Props = {
  /** What the screen shows. Decides between loading, an error with a retry, and the content with its age. */
  query?: Query;
  /** More to read again when the person pulls down. */
  refresh?: () => Promise<unknown>;
  header?: ReactNode;
  title?: string;
  /** A button beside the title. */
  action?: ReactNode;
  /** Search and filters. They stay in place while the list below loads or fails. */
  controls?: ReactNode;
  footer?: ReactNode;
  /** Below the error when there is nothing to show. */
  whenFailed?: ReactNode;
  /** The screen has no navigation bar above it. */
  top?: boolean;
  children: ReactNode;
};

/** The age of what is on screen, shown when it could not be read again. Old data must never look current. */
function StaleBar({ query }: { query: Query }) {
  const colors = useColors();
  const online = useOnline();
  if (!query.data || (online && !query.isError)) return null;
  const reason = !online || (query.error instanceof ConnectionError && !query.error.slow) ? "No connection" : "Could not update";
  return (
    <View accessibilityLiveRegion="polite" style={[styles.stale, { backgroundColor: colors.warningWash }]}>
      <WifiOff size={16} color={colors.warningText} />
      <Txt kind="small" color="warningText">{`${reason}. Last updated ${moment(query.dataUpdatedAt)}`}</Txt>
    </View>
  );
}

export function Loading() {
  const colors = useColors();
  return (
    <View style={styles.loading}>
      <ActivityIndicator accessibilityLabel="Loading" color={colors.mutedText} />
    </View>
  );
}

function NotLoaded({ error, retry }: { error: unknown; retry: () => unknown }) {
  return (
    <Empty title="This could not be loaded" text={errorText(error)}>
      <Button label="Try again" onPress={() => void retry()} style={styles.retry} />
    </Empty>
  );
}

/** For a query that cannot start before the account, which names the project, is loaded. */
function WaitForAccount() {
  const me = useMe();
  return me.isError && !me.data ? <NotLoaded error={me.error} retry={me.refetch} /> : <Loading />;
}

export function Screen({ query, refresh, header, title, action, controls, footer, whenFailed, top, children }: Props) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const online = useOnline();
  const [pulling, setPulling] = useState(false);
  const pull = async () => {
    setPulling(true);
    try {
      await Promise.all([query?.refetch(), refresh?.()]);
    } finally {
      setPulling(false);
    }
  };
  let body = children;
  if (query && query.data === undefined) {
    if (query.isError) body = <><NotLoaded error={query.error} retry={query.refetch} />{whenFailed}</>;
    // Nothing is asked without a connection; it goes on by itself once there is one.
    else if (!online) body = <><NotLoaded error={new ConnectionError()} retry={query.refetch} />{whenFailed}</>;
    else body = query.fetchStatus === "idle" && query.isPending ? <WaitForAccount /> : <Loading />;
  }
  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.page }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <View style={{ paddingTop: top ? insets.top : 0 }}>{header}</View>
      {query ? <StaleBar query={query} /> : null}
      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        refreshControl={query || refresh ? <RefreshControl refreshing={pulling} onRefresh={() => void pull()} tintColor={colors.mutedText} /> : undefined}
      >
        <View style={styles.column}>
          {title ? (
            <View style={styles.title}>
              <Txt kind="page" accessibilityRole="header">{title}</Txt>
              {action}
            </View>
          ) : null}
          {controls}
          {body}
        </View>
      </ScrollView>
      {footer && query?.data !== undefined ? (
        <View style={[styles.footer, { borderTopColor: colors.border, backgroundColor: colors.page, paddingBottom: Math.max(insets.bottom, 12) }]}>
          <View style={styles.actions}>{footer}</View>
        </View>
      ) : null}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  stale: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, paddingVertical: 8, paddingHorizontal: 16 },
  // A readable line length on a tablet.
  content: { flexGrow: 1, alignItems: "center", paddingHorizontal: 18, paddingBottom: 32 },
  column: { width: "100%", maxWidth: 680, flexGrow: 1 },
  title: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, minHeight: TOUCH, marginTop: 10, marginBottom: 12 },
  loading: { paddingVertical: 90 },
  retry: { marginTop: 14, minWidth: 160 },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12, paddingHorizontal: 18, alignItems: "center" },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 10, width: "100%", maxWidth: 680 },
});
