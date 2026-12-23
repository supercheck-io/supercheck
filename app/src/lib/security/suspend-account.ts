import { db } from "@/utils/db";
import { user, session, oauthAccessToken, oauthRefreshToken } from "@/db/schema";
import { eq } from "drizzle-orm";
import { sessionsHeldBy } from "./user-sessions";

/** A suspension invalidates interactive sessions and refreshable agent credentials together. Resolves false when no user row matched. */
export async function suspendAccount(userId: string, reason: string, banExpires: Date | null): Promise<boolean> {
  return db.transaction(async tx => {
    const [banned] = await tx
      .update(user)
      .set({ banned: true, banReason: reason, banExpires, updatedAt: new Date() })
      .where(eq(user.id, userId))
      .returning({ id: user.id });
    if (!banned) return false;
    await tx.update(session).set({ expiresAt: new Date(0) }).where(sessionsHeldBy(userId));
    await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
    await tx.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId));
    return true;
  });
}
