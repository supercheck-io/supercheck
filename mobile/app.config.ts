import type { ExpoConfig } from "expo/config";
import { withInfoPlist, type ConfigPlugin } from "expo/config-plugins";

import { version } from "./package.json";

// Family name on both systems: iOS reads it from the file, Android takes the name given here.
const FONTS = { "Geist-Regular": "400Regular", "Geist-Medium": "500Medium", "Geist-SemiBold": "600SemiBold", "Geist-Bold": "700Bold" };
const fonts = Object.entries(FONTS).map(([fontFamily, style]) => ({ fontFamily, path: `./node_modules/@expo-google-fonts/geist/${style}/Geist_${style}.ttf` }));

/** Apple grants this entitlement per account. A build that asks for it without the grant cannot be signed. */
const criticalAlerts = process.env.CRITICAL_ALERTS === "1";

/** expo-task-manager asks for background fetch. Only Android uses a task here, and Apple turns down modes an app does not use. */
const withoutBackgroundFetch: ConfigPlugin = (config) =>
  withInfoPlist(config, (plist) => {
    const modes = (plist.modResults.UIBackgroundModes ?? []).filter((mode) => mode !== "fetch");
    if (modes.length > 0) plist.modResults.UIBackgroundModes = modes;
    else delete plist.modResults.UIBackgroundModes;
    return plist;
  });

const config: ExpoConfig = {
  name: "Supercheck",
  slug: "supercheck",
  version,
  scheme: "supercheck",
  orientation: "default",
  icon: "./assets/icon.png",
  userInterfaceStyle: "automatic",
  ios: {
    bundleIdentifier: "io.supercheck.app",
    supportsTablet: true,
    config: { usesNonExemptEncryption: false },
    entitlements: {
      "com.apple.developer.usernotifications.time-sensitive": true,
      ...(criticalAlerts ? { "com.apple.developer.usernotifications.critical-alerts": true } : {}),
    },
  },
  android: {
    package: "io.supercheck.app",
    adaptiveIcon: { foregroundImage: "./assets/adaptive-icon.png", backgroundColor: "#0b0b0d" },
    // The session is in the keystore and would not survive a restore anyway.
    allowBackup: false,
    // In Expo's template, but not used by this app.
    blockedPermissions: ["READ_EXTERNAL_STORAGE", "WRITE_EXTERNAL_STORAGE", "SYSTEM_ALERT_WINDOW"].map((name) => `android.permission.${name}`),
    ...(process.env.GOOGLE_SERVICES_JSON ? { googleServicesFile: process.env.GOOGLE_SERVICES_JSON } : {}),
  },
  web: { bundler: "metro", output: "single" },
  plugins: [
    "expo-router",
    ["expo-splash-screen", { image: "./assets/splash.png", imageWidth: 96, backgroundColor: "#ffffff", dark: { backgroundColor: "#0b0b0d" } }],
    [
      "expo-font",
      {
        ios: { fonts: fonts.map((font) => font.path) },
        android: { fonts: fonts.map(({ fontFamily, path }) => ({ fontFamily, fontDefinitions: [{ path, weight: 400 }] })) },
      },
    ],
    ["expo-notifications", { icon: "./assets/notification-icon.png", color: "#e7000b", defaultChannel: "alerts", enableBackgroundRemoteNotifications: false }],
    ["expo-local-authentication", { faceIDPermission: "Supercheck asks for Face ID before you resolve an incident or pause a monitor." }],
    ["expo-secure-store", { configureAndroidBackup: false, faceIDPermission: false }],
  ],
  experiments: { typedRoutes: true },
  extra: {
    criticalAlerts,
    ...(process.env.EAS_PROJECT_ID ? { eas: { projectId: process.env.EAS_PROJECT_ID } } : {}),
  },
};

export default withoutBackgroundFetch(config);
