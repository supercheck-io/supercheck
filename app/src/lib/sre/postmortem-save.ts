import { and, eq } from "drizzle-orm";

import { sreIncidents } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";

import type { IncidentActor } from "./incident-lifecycle";
import { toStoredPostmortem, type PostmortemSections } from "./postmortem";

export type SavePostmortemResult =
  | { ok: true; postmortem: ReturnType<typeof toStoredPostmortem> }
  | { ok: false; code: "not_found" | "conflict"; error: string };

/** Saves edited post-mortem sections of a resolved incident. Shared by the editor action and the public API; callers check RBAC first. */
export async function savePostmortem(
  actor: IncidentActor,
  incidentId: string,
  sections: PostmortemSections,
): Promise<SavePostmortemResult> {
  const where = and(
    eq(sreIncidents.id, incidentId),
    eq(sreIncidents.organizationId, actor.organizationId),
    eq(sreIncidents.projectId, actor.projectId),
  );
  const [incident] = await db
    .select({ id: sreIncidents.id, incidentNumber: sreIncidents.incidentNumber, status: sreIncidents.status, postmortem: sreIncidents.postmortem })
    .from(sreIncidents)
    .where(where)
    .limit(1);
  if (!incident) return { ok: false, code: "not_found", error: "Incident not found or access denied" };
  if (incident.status !== "resolved") return { ok: false, code: "conflict", error: "Post-mortems are available once the incident is resolved" };

  const postmortem = toStoredPostmortem(sections, incident.postmortem);
  await db.update(sreIncidents).set({ postmortem, updatedAt: new Date() }).where(where);
  await logAuditEvent({
    userId: actor.userId,
    organizationId: actor.organizationId,
    action: "sre_postmortem_saved",
    resource: "sre_incident",
    resourceId: incident.id,
    metadata: { projectId: actor.projectId, incidentNumber: incident.incidentNumber },
    success: true,
  });
  return { ok: true, postmortem };
}
