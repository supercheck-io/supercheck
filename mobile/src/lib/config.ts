/** The server this build talks to. Set EXPO_PUBLIC_SERVER_URL to use another one during development. */
export const SERVER_URL = (process.env.EXPO_PUBLIC_SERVER_URL ?? "https://app.supercheck.io").replace(/\/+$/, "");
