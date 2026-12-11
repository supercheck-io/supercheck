import { sql } from "drizzle-orm";

import { userAttribution } from "@/db/schema";
import { db } from "@/utils/db";
import type { Attribution } from "@/lib/attribution";

/**
 * Saves a user's campaign tags and/or "how did you hear" answer. First touch wins per column: a value that is
 * already stored is never replaced, so repeating the call is harmless.
 */
export async function saveUserAttribution(
  userId: string,
  input: { attribution?: Attribution | null; heardAbout?: string },
): Promise<void> {
  const tags = input.attribution;
  const keep = (column: { name: string }) => sql.raw(`coalesce("user_attribution"."${column.name}", excluded."${column.name}")`);
  await db
    .insert(userAttribution)
    .values({
      userId,
      source: tags?.source,
      medium: tags?.medium,
      campaign: tags?.campaign,
      content: tags?.content,
      term: tags?.term,
      referrerHost: tags?.referrerHost,
      heardAbout: input.heardAbout,
    })
    .onConflictDoUpdate({
      target: userAttribution.userId,
      set: {
        source: keep(userAttribution.source),
        medium: keep(userAttribution.medium),
        campaign: keep(userAttribution.campaign),
        content: keep(userAttribution.content),
        term: keep(userAttribution.term),
        referrerHost: keep(userAttribution.referrerHost),
        heardAbout: keep(userAttribution.heardAbout),
      },
    });
}
