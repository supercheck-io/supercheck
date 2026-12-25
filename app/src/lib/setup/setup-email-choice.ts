import { sql } from "drizzle-orm";
import { db } from "@/utils/db";

/**
 * Saves whether a person wants setup reminders and tips. A no replaces a yes, never the other way round.
 * INSERT ... SELECT: a deleted account is a no-op, not a foreign key error.
 */
export async function saveSetupEmailChoice(userId: string, allowed: boolean): Promise<void> {
  await db.execute(sql`INSERT INTO setup_email_choices (user_id, allowed)
    SELECT id, ${allowed}::boolean FROM "user" WHERE id = ${userId}
    ON CONFLICT (user_id) DO UPDATE SET allowed = false, chosen_at = now()
    WHERE NOT excluded.allowed AND setup_email_choices.allowed`);
}
