import { and, inArray, or, sql } from "drizzle-orm";

import { user } from "@/db/schema";
import { listAssignableUsers } from "@/lib/sre/incident-lifecycle";
import { db } from "@/utils/db";

type Executor = Pick<typeof db, "select">;

/** Those of `userIds` who can still act on this project's incidents and are not banned. */
export async function pageablePeople(organizationId: string, projectId: string, userIds: string[], executor: Executor = db) {
  if (!userIds.length) return [];
  const members = await listAssignableUsers(organizationId, projectId, executor as typeof db, userIds);
  if (!members.length) return [];
  return executor
    .select({ id: user.id, name: user.name, email: user.email })
    .from(user)
    .where(and(inArray(user.id, members.map((member) => member.id)), or(sql`${user.banned} IS NOT TRUE`, sql`${user.banExpires} <= now()`)));
}

/** The person, when they can be paged for this project; else null. */
export async function pageablePerson(organizationId: string, projectId: string, userId: string, executor: Executor = db) {
  const [person] = await pageablePeople(organizationId, projectId, [userId], executor);
  return person ?? null;
}
