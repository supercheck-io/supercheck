import { Redirect, Tabs } from "expo-router";
import { useEffect, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Globe, House, PhoneCall, Siren } from "@/components/icons";
import type { Icon } from "@/components/ui";
import { getAlertPermission } from "@/lib/notifications";
import { useHome, useOnCall } from "@/lib/queries";
import { useSession } from "@/lib/session";
import { FONT, useColors } from "@/lib/theme";

const icon = (TabIcon: Icon) =>
  function TabBarIcon({ color }: { color: unknown }) {
    return <TabIcon size={23} color={color as string} />;
  };
const TABS = { index: icon(House), incidents: icon(Siren), "on-call": icon(PhoneCall), monitors: icon(Globe) };

/** Asks once for permission to alert, right after signing in: an app that cannot alert is of little use. */
function useAskForAlerts() {
  const { preferences } = useSession();
  const [ask, setAsk] = useState(false);
  useEffect(() => {
    if (preferences.askedForAlerts) return;
    let current = true;
    void getAlertPermission().then((permission) => current && setAsk(permission === "ask"));
    return () => {
      current = false;
    };
  }, [preferences.askedForAlerts]);
  return ask && !preferences.askedForAlerts;
}

export default function TabLayout() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const home = useHome().data;
  const ask = useAskForAlerts();
  const onCall = useOnCall().data;
  const { preferences } = useSession();
  // Until the server answers, what it said last time.
  const noOnCall = onCall ? onCall.off : preferences.noOnCall;
  // Five is the most Home lists; more than that is "5+".
  const open = home?.incidents?.open.length ?? 0;
  const down = home?.monitors?.counts.down ?? 0;
  if (ask) return <Redirect href="/allow-alerts" />;
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.text,
        tabBarInactiveTintColor: colors.mutedText,
        tabBarStyle: { backgroundColor: colors.page, borderTopColor: colors.border, height: 58 + insets.bottom, paddingTop: 4 },
        // The bar has a fixed height, as the system's own tab bars do.
        tabBarAllowFontScaling: false,
        tabBarLabelStyle: { fontFamily: FONT.medium, fontSize: 11, lineHeight: 14 },
        tabBarBadgeStyle: { backgroundColor: "#e7000b", color: "#ffffff", fontFamily: FONT.semibold, fontSize: 11 },
        sceneStyle: { backgroundColor: colors.page },
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Home", tabBarIcon: TABS.index }} />
      <Tabs.Screen name="incidents" options={{ title: "Incidents", tabBarIcon: TABS.incidents, tabBarBadge: open ? (open >= 5 ? "5+" : open) : undefined }} />
      {/* A server without on-call gets no tab; the route stays, for links. */}
      <Tabs.Screen name="on-call" options={{ title: "On-call", tabBarIcon: TABS["on-call"], href: noOnCall ? null : undefined }} />
      <Tabs.Screen name="monitors" options={{ title: "Monitors", tabBarIcon: TABS.monitors, tabBarBadge: down ? (down > 99 ? "99+" : down) : undefined }} />
    </Tabs>
  );
}
