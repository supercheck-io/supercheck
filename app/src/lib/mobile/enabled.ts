import { isCloudHosted, isExplicitlyEnabled } from "@/lib/feature-flags";

/**
 * Supercheck Cloud always has the mobile app, and so does `next dev`, to build the app against. A self-hosted server has
 * it only when its owner asks for it, because the text of every alert then passes through Expo and Apple or Google.
 */
export const isMobileAppEnabled = () => isCloudHosted() || process.env.NODE_ENV === "development" || isExplicitlyEnabled(process.env.MOBILE_APP_ENABLED);
