import { and, eq, isNull, or, sql } from "drizzle-orm";

import { sreIncidents } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";

import type { IncidentActor } from "./incident-lifecycle";
import type { SrePostmortem } from "@/db/schema/sre";
import { toStoredPostmortem, type PostmortemSections } from "./postmortem";

export type SavePostmortemResult =
  | { ok: true; postmortem: ReturnType<typeof toStoredPostmortem> }
  | { ok: false; code: "not_found" | "conflict"; error: string; stale?: true };

export const POSTMORTEM_STALE_ERROR = "This post-mortem was changed by someone else. Reload to see their version, then apply your edit again.";

/** The row still holds the post-mortem version we read, so a token derived from it cannot repeat one another write stored. */
export function postmortemUnchanged(previous: SrePostmortem | null | undefined) {
  if (!previous) return isNull(sreIncidents.postmortem);
  return previous.updatedAt
    ? sql`${sreIncidents.postmortem}->>'updatedAt' = ${previous.updatedAt}`
    : sql`${sreIncidents.postmortem}->>'updatedAt' is null`;
}

/** The row still holds the post-mortem version the caller read: its `updatedAt` token (null: it read none, or a legacy one without a token). */
export function postmortemAtToken(expectedUpdatedAt: string | null) {
  return expectedUpdatedAt === null ? or(isNull(sreIncidents.postmortem), sql`${sreIncidents.postmortem}->>'updatedAt' is null`)! : sql`${sreIncidents.postmortem}->>'updatedAt' = ${expectedUpdatedAt}`;
}

/**
 * Saves edited post-mortem sections of a resolved incident. Shared by the editor action and the public API; callers check RBAC first.
 * `expectedUpdatedAt` is the `updatedAt` the caller read (null: it read no post-mortem). When given, the save is rejected as stale
 * if the stored post-mortem changed since; when omitted the save overwrites, so only callers that send it are protected.
 */
export async function savePostmortem(
  actor: IncidentActor,
  incidentId: string,
  sections: PostmortemSections,
  expectedUpdatedAt?: string | null,
): Promise<SavePostmortemResult> {
  const where = and(
    eq(sreIncidents.id, incidentId),
    eq(sreIncidents.organizationId, actor.organizationId),
    eq(sreIncidents.projectId, actor.projectId),
  );
  // Unguarded saves compare-and-set against the version they read and re-read when another write lands first,
  // so every accepted save stores a token newer than the one it replaced (the guard above depends on that).
  for (let attempt = 0; attempt < 3; attempt++) {
    const [incident] = await db
      .select({ id: sreIncidents.id, incidentNumber: sreIncidents.incidentNumber, status: sreIncidents.status, postmortem: sreIncidents.postmortem })
      .from(sreIncidents)
      .where(where)
      .limit(1);
    if (!incident) return { ok: false, code: "not_found", error: "Incident not found or access denied" };
    if (incident.status !== "resolved") return { ok: false, code: "conflict", error: "Post-mortems are available once the incident is resolved" };

    const postmortem = toStoredPostmortem(sections, incident.postmortem);
    // The checks sit in the UPDATE itself, so a save that lands between our read and write cannot be overwritten, and a reopen cannot be missed.
    const unchanged =
      expectedUpdatedAt === undefined ? postmortemUnchanged(incident.postmortem)
      : postmortemAtToken(expectedUpdatedAt);
    const updated = await db.update(sreIncidents).set({ postmortem, updatedAt: new Date() }).where(and(where, eq(sreIncidents.status, "resolved"), unchanged)).returning({ id: sreIncidents.id });
    if (updated.length === 0) {
      // Reopened between the read and the write: the next read reports it (or, with a token, the save is refused as stale).
      if (expectedUpdatedAt === undefined) continue;
      break;
    }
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
  return { ok: false, code: "conflict", stale: true, error: POSTMORTEM_STALE_ERROR };
}
