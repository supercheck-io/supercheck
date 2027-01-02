import type { ExpoConfig } from "expo/config";

import { version } from "./package.json";

// Family name on both systems: iOS reads it from the file, Android takes the name given here.
const FONTS = { "Geist-Regular": "400Regular", "Geist-Medium": "500Medium", "Geist-SemiBold": "600SemiBold", "Geist-Bold": "700Bold" };
const fonts = Object.entries(FONTS).map(([fontFamily, style]) => ({ fontFamily, path: `./node_modules/@expo-google-fonts/geist/${style}/Geist_${style}.ttf` }));

/** Apple grants this entitlement per account. A build that asks for it without the grant cannot be signed. */
const criticalAlerts = process.env.CRITICAL_ALERTS === "1";

/** Links that open the app instead of the browser. The dots match the shape of an ID, so pages such as `/monitors/create` stay on the web. */
const ID = "........-....-....-....-............";
const LINKS = ["incidents", "monitors", "runs", "notification-monitor", "notification-run"];
const server = new URL(process.env.EXPO_PUBLIC_SERVER_URL ?? "https://app.supercheck.io");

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
    // The same icon in dark mode, which iOS would otherwise recolour.
    icon: { light: "./assets/icon.png", dark: "./assets/icon.png" },
    config: { usesNonExemptEncryption: false },
    // Apple does not read the manifests of statically linked packages, so their reasons are repeated here (PrivacyInfo.xcprivacy in each).
    privacyManifests: {
      NSPrivacyAccessedAPITypes: [
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryFileTimestamp", NSPrivacyAccessedAPITypeReasons: ["C617.1", "0A2A.1", "3B52.1"] },
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryDiskSpace", NSPrivacyAccessedAPITypeReasons: ["E174.1", "85F4.1"] },
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults", NSPrivacyAccessedAPITypeReasons: ["CA92.1"] },
        { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategorySystemBootTime", NSPrivacyAccessedAPITypeReasons: ["35F9.1"] },
      ],
      NSPrivacyTracking: false,
      // Must say the same as the privacy answers in the store. The device ID is the address for alerts.
      NSPrivacyCollectedDataTypes: ["Name", "EmailAddress", "UserID", "DeviceID", "OtherUserContent"].map((type) => ({
        NSPrivacyCollectedDataType: `NSPrivacyCollectedDataType${type}`,
        NSPrivacyCollectedDataTypeLinked: true,
        NSPrivacyCollectedDataTypeTracking: false,
        NSPrivacyCollectedDataTypePurposes: ["NSPrivacyCollectedDataTypePurposeAppFunctionality"],
      })),
    },
    entitlements: {
      "com.apple.developer.usernotifications.time-sensitive": true,
      ...(criticalAlerts ? { "com.apple.developer.usernotifications.critical-alerts": true } : {}),
    },
  },
  android: {
    package: "io.supercheck.app",
    adaptiveIcon: { foregroundImage: "./assets/adaptive-icon.png", monochromeImage: "./assets/adaptive-icon.png", backgroundColor: "#16a34a" },
    // Android opens them in the app once the server names this app: app/src/app/.well-known/assetlinks.json.
    intentFilters: server.protocol === "https:" ? [{
      action: "VIEW",
      autoVerify: true,
      category: ["BROWSABLE", "DEFAULT"],
      data: [
        ...LINKS.map((page) => ({ scheme: "https", host: server.hostname, pathPattern: `/${page}/${ID}` })),
        { scheme: "https", host: server.hostname, path: "/on-call" },
      ],
    }] : [],
    // The session is in the keystore and would not survive a restore anyway.
    allowBackup: false,
    // In Expo's template, but not used by this app.
    blockedPermissions: ["READ_EXTERNAL_STORAGE", "WRITE_EXTERNAL_STORAGE", "SYSTEM_ALERT_WINDOW"].map((name) => `android.permission.${name}`),
    ...(process.env.GOOGLE_SERVICES_JSON ? { googleServicesFile: process.env.GOOGLE_SERVICES_JSON } : {}),
  },
  web: { bundler: "metro", output: "single" },
  plugins: [
    ["expo-router", { sitemap: false }],
    ["expo-splash-screen", { image: "./assets/splash.png", imageWidth: 96, backgroundColor: "#ffffff", dark: { backgroundColor: "#0b0b0d" } }],
    [
      "expo-font",
      {
        ios: { fonts: fonts.map((font) => font.path) },
        android: { fonts: fonts.map(({ fontFamily, path }) => ({ fontFamily, fontDefinitions: [{ path, weight: 400 }] })) },
      },
    ],
    ["expo-notifications", { icon: "./assets/notification-icon.png", color: "#e7000b", defaultChannel: "alerts", enableBackgroundRemoteNotifications: false, sounds: ["./assets/page_alarm.wav"] }],
    ["expo-local-authentication", { faceIDPermission: "Supercheck asks for Face ID before you resolve an incident or pause a monitor." }],
    ["expo-secure-store", { configureAndroidBackup: false, faceIDPermission: false }],
  ],
  experiments: { typedRoutes: true },
  extra: {
    criticalAlerts,
    eas: { projectId: "283c3e6c-e130-49c7-8291-8f7d6ff330d5" },
  },
};

export default config;
