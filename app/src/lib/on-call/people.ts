import { and, asc, eq, inArray, or, sql } from "drizzle-orm";

import { member, onCallPhoneNumbers, projectMembers, projects, user, type onCallDeliveries } from "@/db/schema";
import { usersWithPhone } from "@/lib/mobile/push-page";
import { ORG_WIDE_ROLES, PROJECT_WRITE_ROLES } from "@/lib/sre/incident-lifecycle";
import { db } from "@/utils/db";

import { callsConfigured } from "./phone-provider";

type Executor = Pick<typeof db, "select">;
/** `projectIds` is null for owners and admins, who work on every project. */
export type Responder = { id: string; name: string; email: string; projectIds: string[] | null };

/** One project, at least one of several, or null for any project of the organization. */
export type ProjectScope = string | string[] | null;

/** Whether they can be paged for it. */
export const canRespond = ({ projectIds }: Responder, project: ProjectScope) =>
  projectIds === null || (project === null ? projectIds.length > 0 : [project].flat().some((id) => projectIds.includes(id)));

/** Everyone in the organization, or those of `userIds`, who can act on incidents somewhere and is not banned. Same roles as `listAssignableUsers`. */
export async function listResponders(organizationId: string, userIds?: string[], executor: Executor = db): Promise<Responder[]> {
  if (userIds && !userIds.length) return [];
  const rows = await executor
    .select({
      id: user.id, name: user.name, email: user.email, role: member.role,
      projectIds: sql<string[]>`coalesce(array_agg(${projects.id}::text) FILTER (WHERE ${projects.id} IS NOT NULL), '{}')`,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    // lower-of-two: the organization role must also allow writes
    .leftJoin(projectMembers, and(eq(projectMembers.userId, member.userId), inArray(projectMembers.role, PROJECT_WRITE_ROLES), inArray(member.role, PROJECT_WRITE_ROLES)))
    .leftJoin(projects, and(eq(projects.id, projectMembers.projectId), eq(projects.organizationId, organizationId), sql`${projects.status} <> 'deleted'`))
    .where(and(eq(member.organizationId, organizationId), userIds ? inArray(member.userId, userIds) : undefined, or(sql`${user.banned} IS NOT TRUE`, sql`${user.banExpires} <= now()`)))
    .groupBy(user.id, user.name, user.email, member.role)
    .orderBy(asc(user.name));
  return rows
    .map(({ role, projectIds, ...person }) => ({ ...person, projectIds: ORG_WIDE_ROLES.includes(role) ? null : projectIds }))
    .filter((person) => canRespond(person, null));
}

/** Those of `userIds` who can be paged for it. */
export async function pageablePeople(organizationId: string, project: ProjectScope, userIds: string[], executor: Executor = db) {
  return (await listResponders(organizationId, userIds, executor)).filter((person) => canRespond(person, project));
}

/** The person, when they can be paged for this project; else null. */
export async function pageablePerson(organizationId: string, projectId: string, userId: string, executor: Executor = db) {
  const [person] = await pageablePeople(organizationId, projectId, [userId], executor);
  return person ?? null;
}

/** Those who can be phoned: they verified a number. */
export async function usersWithCallNumber(userIds: string[]): Promise<Set<string>> {
  if (!userIds.length || !callsConfigured()) return new Set();
  const rows = await db.select({ id: onCallPhoneNumbers.userId }).from(onCallPhoneNumbers).where(and(inArray(onCallPhoneNumbers.userId, userIds), sql`${onCallPhoneNumbers.verifiedAt} IS NOT NULL`));
  return new Set(rows.map((row) => row.id));
}

/** Whether they can still open the organization's schedules: any role in it that reaches a project. */
export async function canSeeSchedules(organizationId: string, userId: string) {
  const [row] = await db.select({ id: member.id }).from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId), or(
      inArray(member.role, [...ORG_WIDE_ROLES, "project_viewer"]),
      sql`EXISTS (SELECT 1 FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE pm.user_id = ${userId}::uuid AND p.organization_id = ${organizationId}::uuid AND p.status <> 'deleted')`,
    ))).limit(1);
  return Boolean(row);
}

type Message = typeof onCallDeliveries.$inferInsert;

/** By email, and by phone for those who have the app: losing one of them never loses the page. */
export async function messagesTo(userIds: string[], message: Omit<Message, "method" | "userId">, executor: Executor = db): Promise<Message[]> {
  const phones = await usersWithPhone(userIds, { executor });
  return userIds.flatMap((userId) => (["email", ...(phones.has(userId) ? ["push" as const] : [])] as const).map((method) => ({ ...message, userId, method })));
}
