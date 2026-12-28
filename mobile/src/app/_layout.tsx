import { QueryClientProvider } from "@tanstack/react-query";
import * as Notifications from "expo-notifications";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useMemo } from "react";
import { AppState, Platform, useColorScheme } from "react-native";

import { ToastProvider } from "@/components/toast";
import { usePreviewFonts } from "@/lib/fonts";
import { ACKNOWLEDGE, pushTarget, shownOnce } from "@/lib/notification-actions";
import { onNewPushToken, registerDevice } from "@/lib/notifications";
import { takeLink } from "@/lib/links";
import { openProject } from "@/lib/queries";
import { queryClient } from "@/lib/query-client";
import { useSession } from "@/lib/session";
import { FONT, useColors } from "@/lib/theme";

export { ErrorScreen as ErrorBoundary } from "@/components/error-screen";

/** A detail opened from a notification still has the tabs to go back to. */
export const unstable_settings = { anchor: "(tabs)" };

const openedNotifications = new Set<string>();

/** Opens what a tapped notification is about, in its own project. */
function useNotificationTaps(signedIn: boolean) {
  const router = useRouter();
  useEffect(() => {
    if (Platform.OS === "web" || !signedIn) return;
    const open = (response: Notifications.NotificationResponse | null) => {
      if (!response || response.actionIdentifier === ACKNOWLEDGE) return;
      const { data } = response.notification.request.content;
      const target = pushTarget(data);
      const key = shownOnce(response.notification);
      // The tap that started the app is reported twice.
      if ((!target && data?.kind !== "on_call") || openedNotifications.has(key)) return;
      openedNotifications.add(key);
      // Or a restart of the app opens it once more.
      Notifications.clearLastNotificationResponse();
      // Back to the tabs that are already there, not a second set of them.
      if (!target) return router.dismissTo("/on-call");
      openProject(target.projectId);
      const params = { id: target.targetId };
      if (target.kind === "incident") router.push({ pathname: "/incident/[id]", params });
      else if (target.kind === "job") router.push({ pathname: "/run/[id]", params });
      else router.push({ pathname: "/monitor/[id]", params });
    };
    open(Notifications.getLastNotificationResponse());
    const tapped = Notifications.addNotificationResponseReceivedListener(open);
    // What is on screen is out of date the moment an alert arrives.
    const received = Notifications.addNotificationReceivedListener(() => void queryClient.invalidateQueries());
    return () => {
      tapped.remove();
      received.remove();
    };
  }, [router, signedIn]);
}

/** A link opened while signed out is shown after the sign-in. */
function useKeptLink(signedIn: boolean) {
  const router = useRouter();
  useEffect(() => {
    const link = signedIn && takeLink();
    if (link) router.push(link);
  }, [router, signedIn]);
}

/** Keeps the server's copy of this phone current: on start, on each return to the app, and when the push token changes. */
function useDeviceRegistration(deviceId: string | undefined) {
  useEffect(() => {
    if (!deviceId || Platform.OS === "web") return;
    const register = () =>
      // Without a connection it is tried again when the app next opens.
      void registerDevice().catch(() => undefined);
    register();
    const active = AppState.addEventListener("change", (status) => status === "active" && register());
    const token = onNewPushToken(register);
    return () => {
      active.remove();
      token.remove();
    };
  }, [deviceId]);
}

function Navigation() {
  const colors = useColors();
  const { session } = useSession();
  const signedIn = session !== null;
  const deviceId = session?.deviceId;
  useNotificationTaps(signedIn);
  useKeptLink(signedIn);
  useDeviceRegistration(deviceId);
  // The next person on this phone never sees the last one's data.
  useEffect(() => () => queryClient.clear(), [deviceId]);
  return (
    <Stack
      screenOptions={{
        headerBackButtonDisplayMode: "minimal",
        headerShadowVisible: false,
        headerStyle: { backgroundColor: colors.page },
        headerTintColor: colors.text,
        headerTitleStyle: { fontFamily: FONT.semibold, fontSize: 17 },
        contentStyle: { backgroundColor: colors.page },
      }}
    >
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="incident/[id]" options={{ title: "Incident" }} />
        {/* iOS would take a drag to the right anywhere as "back", also one that reads the chart. The swipe from the edge stays. */}
        <Stack.Screen name="monitor/[id]" options={{ title: "Monitor", fullScreenGestureEnabled: false }} />
        <Stack.Screen name="run/[id]" options={{ title: "Run" }} />
        <Stack.Screen name="open/[kind]/[id]" options={{ title: "" }} />
        <Stack.Screen name="runs" options={{ title: "Runs" }} />
        <Stack.Screen name="schedule/[id]" options={{ title: "Schedule" }} />
        <Stack.Screen name="alerts" options={{ title: "Alerts" }} />
        <Stack.Screen name="settings" options={{ title: "Settings" }} />
        <Stack.Screen name="allow-alerts" options={{ headerShown: false, presentation: "modal" }} />
      </Stack.Protected>
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="sign-in" options={{ headerShown: false }} />
      </Stack.Protected>
    </Stack>
  );
}

export default function RootLayout() {
  const colors = useColors();
  const dark = useColorScheme() === "dark";
  const theme = useMemo(() => {
    const base = dark ? DarkTheme : DefaultTheme;
    return { ...base, colors: { ...base.colors, primary: colors.text, background: colors.page, card: colors.page, text: colors.text, border: colors.border, notification: colors.failure } };
  }, [colors, dark]);
  if (!usePreviewFonts()) return null;
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider value={theme}>
        <ToastProvider>
          <Navigation />
        </ToastProvider>
      </ThemeProvider>
      <StatusBar style="auto" />
    </QueryClientProvider>
  );
}
