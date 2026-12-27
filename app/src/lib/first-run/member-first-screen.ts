import "server-only";

import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { invitation, member, organization, user, userPreferences } from "@/db/schema";
import { pageablePeople } from "@/lib/on-call/people";
import { hasOnCall } from "@/lib/on-call/plan";
import { PROJECT_ROLE_ORDER } from "@/lib/rbac/effective-project-role";
import { getUserProjects } from "@/lib/session";
import { isSreEnabled } from "@/sre/lib/feature-gates";
import { db } from "@/utils/db";
import { isFirstScreenRole } from "./role-words";
import type { MemberFirstScreen } from "./types";

/**
 * The first screen of someone who joined this organization by invitation, or null when there is none to show.
 * Seen means the person's preferences were saved after they joined; someone who joined over a day ago is no longer new.
 */
export async function getMemberFirstScreen(userId: string, current: { id: string; organizationId: string } | null): Promise<MemberFirstScreen | null> {
  if (!current) return null;
  const { organizationId } = current;
  const [joined] = await db
    .select({ role: member.role, organizationName: organization.name, userName: user.name, email: user.email })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .innerJoin(user, eq(user.id, member.userId))
    .leftJoin(userPreferences, eq(userPreferences.userId, member.userId))
    .where(
      and(
        eq(member.userId, userId),
        eq(member.organizationId, organizationId),
        gt(member.createdAt, sql`now() - interval '1 day'`),
        or(isNull(userPreferences.userId), lt(userPreferences.updatedAt, member.createdAt)),
      ),
    )
    .limit(1);
  if (!joined || !isFirstScreenRole(joined.role)) return null;

  const [projects, [inviter], responders] = await Promise.all([
    getUserProjects(userId, organizationId),
    db
      .select({ name: user.name })
      .from(invitation)
      .innerJoin(user, eq(user.id, invitation.inviterId))
      .where(and(eq(invitation.organizationId, organizationId), eq(sql`lower(${invitation.email})`, joined.email.toLowerCase()), eq(invitation.status, "accepted")))
      .orderBy(desc(invitation.createdAt))
      .limit(1),
    isSreEnabled() && (await hasOnCall(organizationId)) ? pageablePeople(organizationId, null, [userId]) : [],
  ]);
  const open = projects.find((project) => project.id === current.id);
  if (!open) return null;

  // Roles can differ between projects once an admin edits them: the lowest one is true for all of them.
  const role = PROJECT_ROLE_ORDER.find((level) => projects.some((project) => project.role === level)) ?? joined.role;
  return {
    organizationName: joined.organizationName,
    userName: joined.userName,
    role,
    projects: joined.role === "project_editor" || joined.role === "project_admin" ? projects.map((project) => project.name) : [],
    projectName: open.name,
    invitedBy: inviter?.name || null,
    canBeOnCall: role !== "project_viewer" && responders.length > 0,
  };
}
