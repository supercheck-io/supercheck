import { eq, or } from "drizzle-orm";
import { session } from "@/db/schema";

/**
 * Every session a person is behind: their own, and the one they are using to act as somebody else. Impersonation moves
 * the admin's session row to the other user, so a match on `userId` alone misses it. Use this wherever a person's
 * sessions are ended for security (suspension, password or second-factor reset, sign out everywhere).
 */
export const sessionsHeldBy = (userId: string) =>
  // impersonated_by is text, so unlike the uuid column it would not match an id written in capitals.
  or(eq(session.userId, userId), eq(session.impersonatedBy, userId.toLowerCase()));
