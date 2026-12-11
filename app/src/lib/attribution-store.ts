import { eq, sql } from "drizzle-orm";

import { user, userAttribution } from "@/db/schema";
import { db } from "@/utils/db";
import type { Attribution } from "@/lib/attribution";

const NEW_ACCOUNT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Saves a user's campaign tags and/or "how did you hear" answer. First touch wins: tags and the answer that are
 * already stored are never replaced, so repeating the call is harmless.
 */
export async function saveUserAttribution(
  userId: string,
  input: { attribution?: Attribution | null; heardAbout?: string },
): Promise<void> {
  // Tags describe how an account was created: only a source counts as a campaign, and only a new account takes them.
  const [owner] = input.attribution?.source
    ? await db.select({ createdAt: user.createdAt }).from(user).where(eq(user.id, userId)).limit(1)
    : [];
  const tags = owner && Date.now() - owner.createdAt.getTime() <= NEW_ACCOUNT_MS ? input.attribution : null;
  if (!tags && !input.heardAbout) return;
  // The tags are one unit: they are written only while none is stored, so tags from two different links never mix.
  const noTags = `coalesce("user_attribution"."source", "user_attribution"."medium", "user_attribution"."campaign", "user_attribution"."content", "user_attribution"."term", "user_attribution"."referrer_host") is null`;
  const tag = (column: { name: string }) => sql.raw(`case when ${noTags} then excluded."${column.name}" else "user_attribution"."${column.name}" end`);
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
        source: tag(userAttribution.source),
        medium: tag(userAttribution.medium),
        campaign: tag(userAttribution.campaign),
        content: tag(userAttribution.content),
        term: tag(userAttribution.term),
        referrerHost: tag(userAttribution.referrerHost),
        heardAbout: keep(userAttribution.heardAbout),
      },
    });
}
