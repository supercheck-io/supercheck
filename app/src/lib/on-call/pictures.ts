/** People's pictures, for the web pages only: the command line, MCP and the phone get the same answers without them. */
import { and, eq, inArray, isNotNull } from "drizzle-orm";

import { member, user } from "@/db/schema";
import { safeErrorFields } from "@/lib/log-safe-error";
import { db } from "@/utils/db";

/** The stored picture of each of these people who is in the organization and has one, as the member list shows it. */
export async function picturesOf(organizationId: string, userIds: string[]): Promise<Map<string, string>> {
  if (!userIds.length) return new Map();
  const rows = await db.select({ id: user.id, image: user.image }).from(member).innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, organizationId), inArray(member.userId, [...new Set(userIds)]), isNotNull(user.image)));
  return new Map(rows.map((row) => [row.id, row.image!]));
}

type Named = { id: string; name: string; image?: string };
const isNamed = (value: object): value is Named => "id" in value && "name" in value && typeof value.id === "string";
const namedIn = (value: unknown): Named[] =>
  value && typeof value === "object" ? [...(isNamed(value) ? [value] : []), ...Object.values(value).flatMap(namedIn)] : [];

/** Adds `image` to every person in an answer, wherever they are in it. Schedules and projects have a name too, but never the id of a member. */
export async function addPictures<T extends object>(organizationId: string, answer: T): Promise<T> {
  try {
    const named = namedIn(answer);
    const pictures = await picturesOf(organizationId, named.map(({ id }) => id));
    for (const one of named) if (pictures.has(one.id)) one.image = pictures.get(one.id);
  } catch (error) {
    // Who is on call matters more than how they look.
    console.error("On-call pictures could not be read:", safeErrorFields(error));
  }
  return answer;
}
