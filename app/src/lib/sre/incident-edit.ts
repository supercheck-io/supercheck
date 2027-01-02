import { and, eq, isNull } from "drizzle-orm";

import { cutText } from "@/lib/cut-text";
import { sreIncidents, sreIncidentTimelineEvents, sreServices } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { db } from "@/utils/db";

import { clearUnassignableOwners, lockOwnerMemberships, type IncidentActor } from "./incident-lifecycle";
import { notifyIncidentEvent } from "./incident-notifier";

export const INCIDENT_SEVERITIES = ["sev1", "sev2", "sev3", "sev4"] as const;
/** Statuses the incident editor can set; `resolved` is only reachable through resolve. */
export const INCIDENT_EDITABLE_STATUSES = [
  "triggered",
  "investigating",
  "identified",
  "recommendations_ready",
  "user_applying_fix",
  "verifying",
] as const;
export const INCIDENT_EDIT_STATUSES = [
  ...INCIDENT_EDITABLE_STATUSES,
  "resolved",
] as const;
type Severity = (typeof INCIDENT_SEVERITIES)[number];

export type EditIncidentInput = {
  id: string;
  /** Fields left out keep their stored value. */
  title?: string;
  severity?: Severity;
  status?: (typeof INCIDENT_EDIT_STATUSES)[number];
  primaryServiceId?: string | null;
  // What the editor loaded; a save from a stale tab is refused instead of overwriting another edit.
  expected?: { title: string; severity: Severity; primaryServiceId: string | null };
};

export type EditIncidentResult =
  | {
      success: true;
      /** False when the edit matched the stored incident and nothing was written. */
      changed?: boolean;
      incident: { id: string; incidentNumber: number; title: string };
      message: string;
    }
  | { success: false; error: string; fieldErrors?: Record<string, string[]>; stale?: true; conflict?: true; notFound?: true };

/** sev1 is the most urgent; a higher number is lower urgency. */
function severityLowered(from: string | null | undefined, to: string) {
  const rank = (severity: string | null | undefined) => Number(String(severity).replace("sev", ""));
  return rank(to) > rank(from);
}

function truncate(value: string, maxLength: number) {
  return value.length > maxLength ? `${cutText(value, maxLength - 3)}...` : value;
}

/**
 * Edits an incident's title, severity, status and primary service. Shared by the incident editor
 * (server action) and the public API; callers check RBAC and rate limits first.
 */
export async function editIncident(actor: IncidentActor, input: EditIncidentInput): Promise<EditIncidentResult> {
  const { organizationId, projectId, userId } = actor;
  const current = await db.query.sreIncidents.findFirst({
    where: and(
      eq(sreIncidents.id, input.id),
      eq(sreIncidents.organizationId, organizationId),
      eq(sreIncidents.projectId, projectId),
    ),
  });
  if (!current) {
    return { success: false, error: "Incident not found or access denied", notFound: true };
  }
  const title = input.title ?? current.title;
  const severity = input.severity ?? current.severity;
  const primaryServiceId = input.primaryServiceId === undefined ? current.primaryServiceId : input.primaryServiceId;

  const { expected } = input;
  if (
    expected &&
    (expected.title !== current.title ||
      expected.severity !== current.severity ||
      expected.primaryServiceId !== current.primaryServiceId)
  ) {
    return { success: false, error: "This incident was changed by someone else. Refresh and try again.", stale: true };
  }

  // Omitted when the caller did not change it, so an edit never overwrites a concurrent status change.
  const nextStatus = input.status ?? current.status;

  if (nextStatus === "resolved" && current.status !== "resolved") {
    return {
      success: false,
      error: "Use Resolve to close an incident with a resolution summary",
      fieldErrors: { status: ["Use Resolve to close an incident"] },
    };
  }

  // Only a newly chosen service is checked, so a status edit still works after the stored service is merged.
  if (primaryServiceId && primaryServiceId !== current.primaryServiceId) {
    const service = await db.query.sreServices.findFirst({
      where: and(
        eq(sreServices.id, primaryServiceId),
        eq(sreServices.organizationId, organizationId),
        eq(sreServices.projectId, projectId),
      ),
    });

    if (!service || service.status === "merged") {
      return {
        success: false,
        error: "Selected service is not available for this project",
        fieldErrors: { primaryServiceId: ["Select a valid service"] },
      };
    }
  }

  // A save that changes nothing writes no timeline event and no audit entry.
  if (
    truncate(title, 500) === current.title &&
    severity === current.severity &&
    nextStatus === current.status &&
    primaryServiceId === current.primaryServiceId
  ) {
    return {
      success: true,
      changed: false,
      incident: { id: current.id, incidentNumber: current.incidentNumber, title: current.title },
      message: "No changes to save",
    };
  }

  const now = new Date();
  const reopening = current.status === "resolved" && nextStatus !== "resolved";
  const incident = await db.transaction(async (tx) => {
    // Membership rows before the incident row, so a role downgrade in flight is waited for (see lockOwnerMemberships).
    if (reopening) await lockOwnerMemberships(tx, { organizationId, projectId, userIds: [current.assigneeUserId, current.commanderUserId] });
    const [updatedIncident] = await tx
      .update(sreIncidents)
      .set({
        title: truncate(title, 500),
        severity: severity,
        status: nextStatus,
        primaryServiceId: primaryServiceId,
        resolvedAt:
          nextStatus === "resolved"
            ? (current.resolvedAt ?? now)
            : null,
        // A reopened incident is no longer verified, and needs a fresh acknowledgement.
        ...(reopening
          ? {
              verifiedAt: null,
              mitigatedAt: null,
              acknowledgedAt: null,
              acknowledgedByUserId: null,
              // Lets the unacknowledged reminder fire again for the reopened incident.
              renotifiedAt: null,
              renotifyCount: 0,
              renotifyStoppedAt: null,
              escalatedAt: null,
              renotifyFailures: 0,
              renotifyRetryAt: null,
              escalateFailures: 0,
              escalateRetryAt: null,
              // A new open period counts its own alerts (none yet).
              alertCount: 0,
              reopenedAt: now,
              // The old resolution and root cause belong to the closed period; an open incident must not show them.
              resolutionSummary: null,
              rootCauseSummary: null,
              confidenceScore: null,
            }
          : {}),
        // After the reopen reset, so reopening straight to Monitoring still records mitigation.
        ...(nextStatus === "verifying" && (reopening || !current.mitigatedAt)
          ? { mitigatedAt: now }
          : {}),
        // A person lowering the severity (sev1 to sev3) has seen it: no more reminders or escalation this
        // open period. Raising it never clears the stop.
        ...(severityLowered(current.severity, severity) ? { renotifyStoppedAt: now } : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(sreIncidents.id, input.id),
          eq(sreIncidents.organizationId, organizationId),
          eq(sreIncidents.projectId, projectId),
          // Optimistic guard: fail if a concurrent resolve/update changed the status since we read it.
          eq(sreIncidents.status, current.status),
          // Same for severity, so a stale read cannot report or store the wrong previous value.
          eq(sreIncidents.severity, current.severity),
          // Title and service too: updatedAt would conflict with unrelated bumps (new notes, watchers).
          eq(sreIncidents.title, current.title),
          current.primaryServiceId === null
            ? isNull(sreIncidents.primaryServiceId)
            : eq(sreIncidents.primaryServiceId, current.primaryServiceId),
        ),
      )
      .returning({
        id: sreIncidents.id,
        incidentNumber: sreIncidents.incidentNumber,
        title: sreIncidents.title,
      });

    if (!updatedIncident) {
      return null;
    }

    await tx.insert(sreIncidentTimelineEvents).values({
      incidentId: input.id,
      eventType: "state_change",
      eventData: {
        state: "incident_updated",
        previous: {
          title: current.title,
          severity: current.severity,
          status: current.status,
          primaryServiceId: current.primaryServiceId,
        },
        current: {
          title: title,
          severity: severity,
          status: nextStatus,
          primaryServiceId: primaryServiceId,
        },
      },
      actorType: "user",
      actorUserId: userId,
      createdAt: now,
    });
    if (reopening) {
      // Reopened, so an owner who lost access while it was closed must not stay on it.
      await clearUnassignableOwners(tx, { organizationId, projectId, userIds: [current.assigneeUserId, current.commanderUserId] });
      await tx.insert(sreIncidentTimelineEvents).values({
        incidentId: input.id,
        eventType: "state_change",
        eventData: {
          state: "reopened",
          comment: "Reopened from the incident editor",
          // Failures from before this resolve belong to the closed period (see recordRepeatAlert).
          ...(current.resolvedAt ? { previousResolvedAt: current.resolvedAt.toISOString() } : {}),
        },
        actorType: "user",
        actorUserId: userId,
        createdAt: now,
      });
    }

    return updatedIncident;
  }).catch((error: unknown) => {
    // An automatic incident keeps its source key while open, and the database allows one open incident per source,
    // so reopening one whose source already has another open incident is refused instead of failing the request.
    const e = error as { code?: string; cause?: { code?: string } } | null;
    if (reopening && (e?.code === "23505" || e?.cause?.code === "23505")) return "source_open" as const;
    throw error;
  });

  if (incident === "source_open") {
    return { success: false, error: "Another incident is already open for the same source. Resolve or use that one instead.", conflict: true };
  }

  if (!incident) {
    return { success: false, error: "This incident was changed by someone else. Refresh and try again.", stale: true };
  }

  await logAuditEvent({
    userId,
    organizationId,
    action: "sre_incident_updated",
    resource: "sre_incident",
    resourceId: input.id,
    metadata: {
      projectId: projectId,
      incidentNumber: incident.incidentNumber,
      severity: severity,
      status: nextStatus,
      primaryServiceId: primaryServiceId,
    },
    success: true,
  });

  if (reopening) {
    void notifyIncidentEvent({
      organizationId,
      projectId: projectId,
      incidentId: input.id,
      event: "reopened",
      actorUserId: userId,
      dedupeDiscriminator: String(now.getTime()),
    }).catch(() => undefined);
  }
  if (severity !== current.severity) {
    void notifyIncidentEvent({
      organizationId,
      projectId: projectId,
      incidentId: input.id,
      event: "severity_changed",
      actorUserId: userId,
      detail: `${current.severity.toUpperCase()} to ${severity.toUpperCase()}`,
      dedupeDiscriminator: String(now.getTime()),
    }).catch(() => undefined);
  }

  return {
    success: true,
    incident,
    message: `Incident #${incident.incidentNumber} updated`,
  };
}
