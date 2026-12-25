import { and, eq, or, sql } from "drizzle-orm";

import { user } from "@/db/schema";
import { listAssignableUsers } from "@/lib/sre/incident-lifecycle";
import { db } from "@/utils/db";

type Executor = Pick<typeof db, "select">;

/** The person, when they can still act on this project's incidents and are not banned; else null. */
export async function pageablePerson(organizationId: string, projectId: string, userId: string, executor: Executor = db) {
  const [member] = await listAssignableUsers(organizationId, projectId, executor as typeof db, userId);
  if (!member) return null;
  const [row] = await executor
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user)
    .where(and(eq(user.id, userId), or(sql`${user.banned} IS NOT TRUE`, sql`${user.banExpires} <= now()`)))
    .limit(1);
  return row ?? null;
}
