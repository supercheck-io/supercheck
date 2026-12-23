import { isCloudHosted } from "@/lib/feature-flags";

/** The mobile app is part of Supercheck Cloud. A self-hosted server refuses it; `next dev` allows it, to build the app against. */
export const isMobileAppEnabled = () => isCloudHosted() || process.env.NODE_ENV === "development";
