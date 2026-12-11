import { sql } from "drizzle-orm";

import { userAttribution } from "@/db/schema";
import { db } from "@/utils/db";
import { parseAttributionCookie } from "@/lib/attribution";

/** Stores the signup link's tags for a new user. Never throws: attribution must not fail a signup. */
export async function recordSignupAttribution(userId: string, cookieHeader: string | null | undefined): Promise<void> {
  try {
    const attribution = parseAttributionCookie(cookieHeader);
    if (!attribution) return;
    await db
      .insert(userAttribution)
      .values({
        userId,
        source: attribution.source,
        medium: attribution.medium,
        campaign: attribution.campaign,
        content: attribution.content,
        term: attribution.term,
        referrerHost: attribution.referrerHost,
      })
      .onConflictDoNothing();
  } catch (error) {
    console.error("Could not record signup attribution:", error);
  }
}

/** Saves the "How did you hear about us?" answer once; a later answer never replaces the first. */
export async function saveHeardAbout(userId: string, heardAbout: string): Promise<void> {
  await db
    .insert(userAttribution)
    .values({ userId, heardAbout })
    .onConflictDoUpdate({
      target: userAttribution.userId,
      set: { heardAbout: sql`coalesce(${userAttribution.heardAbout}, excluded.heard_about)` },
    });
}
