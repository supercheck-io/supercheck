/** Where this build signs in unless the person enters a server of their own: Supercheck Cloud. Set EXPO_PUBLIC_SERVER_URL to use another one during development. */
export const SERVER_URL = (process.env.EXPO_PUBLIC_SERVER_URL ?? "https://app.supercheck.io").replace(/\/+$/, "");
