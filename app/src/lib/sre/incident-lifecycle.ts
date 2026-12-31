import { and, asc, desc, eq, exists, gt, inArray, isNotNull, isNull, lt, lte, ne, not, notInArray, or, sql, type SQL } from "drizzle-orm";
import { alias, type AnyPgColumn } from "drizzle-orm/pg-core";

import {
  alertHistory,
  jobs,
  member,
  monitors,
  onCallRuns,
  projectMembers,
  runs,
  sreAlertEvents,
  sreIncidentAlerts,
  sreIncidentTimelineEvents,
  sreIncidents,
  sreServiceOwners,
  sreServices,
  user,
  type AlertType,
} from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { runSaysNothingSql } from "@/lib/run-status-filter";
import { linkStatusPageIncidentsToSreIncident } from "@/lib/status-page-reconciliation";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

import {
  notifyIncidentEvent,
  type IncidentFallback,
  type IncidentNotifyEvent,
} from "./incident-notifier";
import { notSuspended, watchIncident } from "./incident-watchers";
import { monitorPassCount, sourceRecoveredSince } from "./source-recovery";

export const MAX_RESOLUTION_SUMMARY_LENGTH = 2000;
export const MAX_INCIDENT_UPDATE_LENGTH = 2000;
/** Same as the worker's STALE_PENDING_CLAIM_SECONDS (monitor-alert.service.ts): an older pending claim was abandoned. */
const STALE_PENDING_CLAIM_SECONDS = 120;

type Db = typeof db;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Executor = Db | Tx;

export type IncidentActor = {
  organizationId: string;
  projectId: string;
  userId: string;
};

type LifecycleFailure = {
  ok: false;
  code: "not_found" | "invalid" | "conflict";
  error: string;
};

type LifecycleResult<T extends object = object> =
  | ({ ok: true } & T)
  | LifecycleFailure;

type IncidentRef = { id: string; incidentNumber: number; title: string };

export const ORG_WIDE_ROLES = ["org_owner", "org_admin"];
export const PROJECT_WRITE_ROLES = ["project_admin", "project_editor"];

/**
 * Users who may be given an incident: org owners/admins (all projects) and
 * project admins/editors of this project. Viewers cannot act on incidents, and neither can someone who is suspended.
 */
export async function listAssignableUsers(
  organizationId: string,
  projectId: string,
  executor: Executor = db,
  only?: string | string[],
) {
  const onlyIds = typeof only === "string" ? [only] : only;
  const rows = await executor
    .select({
      id: user.id,
      name: user.name,
      image: user.image,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .leftJoin(
      projectMembers,
      and(
        eq(projectMembers.userId, member.userId),
        eq(projectMembers.projectId, projectId),
      ),
    )
    .where(
      and(
        eq(member.organizationId, organizationId),
        notSuspended(),
        onlyIds ? inArray(member.userId, onlyIds) : undefined,
        or(
          inArray(member.role, ORG_WIDE_ROLES),
          // lower-of-two: the org role must also allow writes
          and(
            inArray(projectMembers.role, PROJECT_WRITE_ROLES),
            inArray(member.role, PROJECT_WRITE_ROLES),
          ),
        ),
      ),
    )
    .orderBy(asc(user.name))
    .limit(onlyIds ? onlyIds.length : 200);
  return rows;
}

export async function isAssignableUser(
  organizationId: string,
  projectId: string,
  userId: string,
  executor: Executor = db,
) {
  if (!isUuid(userId)) return false;
  const rows = await listAssignableUsers(
    organizationId,
    projectId,
    executor,
    userId,
  );
  return rows.length > 0;
}

/** Of the given projects, those where the user is no longer assignable: `isAssignableUser` for each, in one query. */
export async function unassignableProjectIds(
  organizationId: string,
  projectIds: string[],
  userId: string,
  executor: Executor = db,
) {
  if (!isUuid(userId) || projectIds.length === 0) return isUuid(userId) ? [] : projectIds;
  const rows = await executor
    .select({ orgRole: member.role, projectId: projectMembers.projectId, projectRole: projectMembers.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .leftJoin(projectMembers, and(eq(projectMembers.userId, member.userId), inArray(projectMembers.projectId, projectIds)))
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, userId), notSuspended()));
  if (rows.length === 0) return projectIds;
  if (ORG_WIDE_ROLES.includes(rows[0].orgRole)) return [];
  // lower-of-two, as in listAssignableUsers: the org role must also allow writes
  const writable = new Set(
    PROJECT_WRITE_ROLES.includes(rows[0].orgRole)
      ? rows.filter((r) => r.projectRole && PROJECT_WRITE_ROLES.includes(r.projectRole)).map((r) => r.projectId)
      : [],
  );
  return projectIds.filter((id) => !writable.has(id));
}

/**
 * Default owner for a new incident: the service's owner user, then its primary
 * user-type owner. Returns null (unassigned) when none is a current assignable member.
 */
export async function getDefaultAssigneeId(
  executor: Executor,
  input: { organizationId: string; projectId: string; serviceId: string | null },
): Promise<string | null> {
  if (!input.serviceId) return null;
  const [service] = await executor
    .select({ ownerUserId: sreServices.ownerUserId })
    .from(sreServices)
    .where(
      and(
        eq(sreServices.id, input.serviceId),
        eq(sreServices.organizationId, input.organizationId),
        eq(sreServices.projectId, input.projectId),
      ),
    )
    .limit(1);
  if (!service) return null;

  const candidates: string[] = [];
  if (service.ownerUserId) candidates.push(service.ownerUserId);
  const owners = await executor
    .select({ ownerRef: sreServiceOwners.ownerRef })
    .from(sreServiceOwners)
    .where(
      and(
        eq(sreServiceOwners.serviceId, input.serviceId),
        eq(sreServiceOwners.ownerType, "user"),
        eq(sreServiceOwners.role, "primary"),
      ),
    )
    .orderBy(asc(sreServiceOwners.createdAt))
    .limit(5);
  for (const owner of owners) {
    if (isUuid(owner.ownerRef)) candidates.push(owner.ownerRef);
  }

  // Membership rows first, as assignIncident does: a role change in flight is waited for, not raced. Needs a transaction to hold.
  await lockOwnerMemberships(executor, { organizationId: input.organizationId, projectId: input.projectId, userIds: candidates });
  for (const candidate of candidates) {
    if (
      await isAssignableUser(
        input.organizationId,
        input.projectId,
        candidate,
        executor,
      )
    ) {
      return candidate;
    }
  }
  return null;
}

function scope(actor: IncidentActor, incidentId: string) {
  return and(
    eq(sreIncidents.id, incidentId),
    eq(sreIncidents.organizationId, actor.organizationId),
    eq(sreIncidents.projectId, actor.projectId),
  );
}

async function audit(
  actor: IncidentActor,
  action: string,
  incident: IncidentRef,
  metadata: Record<string, unknown>,
) {
  await logAuditEvent({
    userId: actor.userId,
    organizationId: actor.organizationId,
    action,
    resource: "sre_incident",
    resourceId: incident.id,
    metadata: {
      projectId: actor.projectId,
      incidentNumber: incident.incidentNumber,
      ...metadata,
    },
    success: true,
  });
}

function notify(
  actor: IncidentActor,
  incidentId: string,
  event: IncidentNotifyEvent,
  extra: { assigneeUserId?: string | null; commanderUserId?: string | null; previousAssigneeUserId?: string | null; detail?: string } = {},
) {
  // Never let a delivery problem fail the user action; the notifier logs its own errors.
  void notifyIncidentEvent({
    organizationId: actor.organizationId,
    projectId: actor.projectId,
    incidentId,
    event,
    actorUserId: actor.userId,
    // The guarded UPDATE already makes each transition fire once; this keeps a later, distinct repeat (reopen then resolve) from being suppressed.
    dedupeDiscriminator: String(Date.now()),
    ...extra,
  }).catch(() => undefined);
}

export async function assignIncident(
  actor: IncidentActor,
  incidentId: string,
  assigneeUserId: string | null,
  role: "assignee" | "commander" = "assignee",
): Promise<LifecycleResult<{ incident: IncidentRef; changed: boolean }>> {
  const column = role === "commander" ? sreIncidents.commanderUserId : sreIncidents.assigneeUserId;
  const field = role === "commander" ? "commanderUserId" : "assigneeUserId";
  if (assigneeUserId !== null && !isUuid(assigneeUserId)) {
    return { ok: false, code: "invalid", error: "Select a valid assignee" };
  }
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    // Membership rows first, then the incident row: removals lock in the same order, so the two cannot deadlock.
    // The shared locks make a concurrent removal wait for this commit and then unassign, and a removal that
    // committed first is seen by the check below.
    if (assigneeUserId) {
      await tx.select({ id: member.id }).from(member)
        .where(and(eq(member.userId, assigneeUserId), eq(member.organizationId, actor.organizationId))).for("share");
      await tx.select({ id: projectMembers.id }).from(projectMembers)
        .where(and(eq(projectMembers.userId, assigneeUserId), eq(projectMembers.projectId, actor.projectId))).for("share");
    }
    const [before] = await tx
      .select({ current: column, status: sreIncidents.status })
      .from(sreIncidents)
      .where(scope(actor, incidentId))
      .limit(1)
      // Locked so a resolve committing in between cannot leave a resolved incident reassigned.
      .for("update");
    if (!before) return null;
    if (before.status === "resolved") return "resolved" as const;

    if (assigneeUserId) {
      if (!(await isAssignableUser(actor.organizationId, actor.projectId, assigneeUserId, tx))) {
        return "not_assignable" as const;
      }
    }

    const [updated] = await tx
      .update(sreIncidents)
      .set({ [field]: assigneeUserId, updatedAt: now })
      .where(
        and(
          scope(actor, incidentId),
          sql`${column} IS DISTINCT FROM ${assigneeUserId}`,
        ),
      )
      .returning({
        id: sreIncidents.id,
        incidentNumber: sreIncidents.incidentNumber,
        title: sreIncidents.title,
      });
    if (!updated) {
      const [current] = await tx
        .select({
          id: sreIncidents.id,
          incidentNumber: sreIncidents.incidentNumber,
          title: sreIncidents.title,
        })
        .from(sreIncidents)
        .where(scope(actor, incidentId))
        .limit(1);
      return { incident: current, changed: false, previous: before.current };
    }

    if (assigneeUserId) await watchIncident(tx, incidentId, assigneeUserId);

    await tx.insert(sreIncidentTimelineEvents).values({
      incidentId,
      eventType: "state_change",
      eventData: {
        state: role === "commander" ? "commander_changed" : "assigned",
        previousAssigneeUserId: before.current,
        assigneeUserId,
      },
      actorType: "user",
      actorUserId: actor.userId,
      createdAt: now,
    });
    return { incident: updated, changed: true, previous: before.current };
  });
  if (!result) {
    return { ok: false, code: "not_found", error: "Incident not found or access denied" };
  }
  if (result === "not_assignable") {
    return { ok: false, code: "invalid", error: "Assignee must be an editor or admin of this project" };
  }
  if (result === "resolved") {
    return { ok: false, code: "conflict", error: "Incident is resolved. Reopen it before changing its assignee." };
  }

  if (result.changed) {
    await audit(actor, role === "commander" ? "sre_incident_commander_set" : "sre_incident_assigned", result.incident, {
      assigneeUserId,
      previousAssigneeUserId: result.previous,
    });
    if (assigneeUserId && role === "assignee") {
      notify(actor, incidentId, "assigned", { assigneeUserId, previousAssigneeUserId: result.previous });
    }
    if (assigneeUserId && role === "commander") notify(actor, incidentId, "commander_set", { commanderUserId: assigneeUserId });
  }
  return { ok: true, incident: result.incident, changed: result.changed };
}

/**
 * Clears a user from the assignee and commander of unresolved incidents in the given projects, for use inside the
 * transaction that revokes their access. Resolved incidents keep their history.
 */
export async function unassignRevokedUser(
  executor: Executor,
  input: { organizationId: string; projectIds: string[]; userId: string },
) {
  if (input.projectIds.length === 0) return;
  const now = new Date();
  // One UPDATE clears both columns, so each incident row is locked once and two concurrent revocations cannot deadlock on it.
  // `before` is the same row read from the statement's snapshot, which tells RETURNING which column held the user.
  const before = alias(sreIncidents, "incident_before");
  const clear = (column: AnyPgColumn) =>
    sql`CASE WHEN ${column} = ${input.userId} THEN NULL ELSE ${column} END`;
  const cleared = await executor
    .update(sreIncidents)
    .set({
      assigneeUserId: clear(sreIncidents.assigneeUserId),
      commanderUserId: clear(sreIncidents.commanderUserId),
      updatedAt: now,
    })
    .from(before)
    .where(
      and(
        eq(before.id, sreIncidents.id),
        eq(sreIncidents.organizationId, input.organizationId),
        inArray(sreIncidents.projectId, input.projectIds),
        or(eq(before.assigneeUserId, input.userId), eq(before.commanderUserId, input.userId)),
        ne(sreIncidents.status, "resolved"),
      ),
    )
    .returning({
      id: sreIncidents.id,
      wasAssignee: sql<boolean>`${before.assigneeUserId} = ${input.userId}`,
      wasCommander: sql<boolean>`${before.commanderUserId} = ${input.userId}`,
    });
  const events = cleared.flatMap((incident) =>
    (
      [
        [incident.wasAssignee, "assigned"],
        [incident.wasCommander, "commander_changed"],
      ] as const
    )
      .filter(([held]) => held)
      .map(([, state]) => ({
        incidentId: incident.id,
        eventType: "state_change" as const,
        eventData: { state, previousAssigneeUserId: input.userId, assigneeUserId: null, reason: "access_revoked" },
        actorType: "system" as const,
        createdAt: now,
      })),
  );
  if (events.length) await executor.insert(sreIncidentTimelineEvents).values(events);
}

/**
 * Share-locks the membership rows of an incident's owners. A reopen calls this before it updates the incident, the
 * order a role removal takes (membership first): a downgrade still in flight makes the reopen wait for its commit, so
 * the check in `clearUnassignableOwners` reads the new role instead of the old one, and the two cannot deadlock.
 */
export async function lockOwnerMemberships(
  tx: Executor,
  input: { organizationId: string; projectId: string; userIds: Array<string | null | undefined> },
) {
  // Sorted, so two reopens lock the same users in the same order.
  for (const userId of [...new Set(input.userIds)].filter((id): id is string => Boolean(id)).sort()) {
    await tx.select({ id: member.id }).from(member)
      .where(and(eq(member.userId, userId), eq(member.organizationId, input.organizationId))).for("share");
    await tx.select({ id: projectMembers.id }).from(projectMembers)
      .where(and(eq(projectMembers.userId, userId), eq(projectMembers.projectId, input.projectId))).for("share");
  }
}

/**
 * For a reopened incident: clears the assignee and commander who can no longer be assigned (a resolved incident keeps
 * its owners, so a downgrade or removal while it was closed left them). Returns the user ids it cleared.
 */
export async function clearUnassignableOwners(
  tx: Executor,
  input: { organizationId: string; projectId: string; userIds: Array<string | null | undefined> },
) {
  const cleared: string[] = [];
  for (const userId of new Set(input.userIds)) {
    if (!userId || (await isAssignableUser(input.organizationId, input.projectId, userId, tx))) continue;
    await unassignRevokedUser(tx, { organizationId: input.organizationId, projectIds: [input.projectId], userId });
    cleared.push(userId);
  }
  return cleared;
}

/** Whether `opening` is when the incident opened last, to the millisecond. */
const isOpening = (opening: string | undefined) =>
  opening ? sql`date_trunc('milliseconds', coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt})) = ${opening}::timestamptz` : undefined;
const OPENED_AGAIN = "This incident opened again. Refresh to see it";

/** Longer than a double click, shorter than anyone waits to be asked again. */
const SAME_ANSWER = sql`interval '1 minute'`;

/**
 * `runId`: the page run the person saw. An incident that opened again since needs an answer of its own. On one that is
 * acknowledged already this means "Still on it" (`stillOnIt`), when its policy asks that and it comes from the person
 * who has it, or answers an open question. Otherwise nothing changes, and `acknowledgedBy` names whoever else has it.
 */
export async function acknowledgeIncident(
  actor: IncidentActor,
  incidentId: string,
  runId?: string,
  /** When the opening on screen began, to the millisecond. */
  opening?: string,
): Promise<
  LifecycleResult<{ incident: IncidentRef; changed: boolean; autoAssigned: boolean; stillOnIt?: true; acknowledgedBy?: string }>
> {
  const now = new Date();
  const result = await db.transaction(async (tx) => {
    // Membership rows before the incident row, as assignIncident takes them (see lockOwnerMemberships).
    await lockOwnerMemberships(tx, { organizationId: actor.organizationId, projectId: actor.projectId, userIds: [actor.userId] });
    // Acknowledging may claim an unassigned incident, but only for someone who can hold it.
    const canOwn = await isAssignableUser(actor.organizationId, actor.projectId, actor.userId, tx);
    // On-call may be taking the last acknowledgement back at this moment: then this is a new one.
    await tx.select({ id: sreIncidents.id }).from(sreIncidents).where(scope(actor, incidentId)).for("no key update");
    // Guarded update: only the first acknowledgement of an unresolved incident stamps it.
    const [updated] = await tx
      .update(sreIncidents)
      .set({
        acknowledgedAt: now,
        acknowledgedByUserId: actor.userId,
        assigneeUserId: canOwn
          ? sql`coalesce(${sreIncidents.assigneeUserId}, ${actor.userId}::uuid)`
          : sreIncidents.assigneeUserId,
        updatedAt: now,
      })
      .where(
        and(
          scope(actor, incidentId),
          isNull(sreIncidents.acknowledgedAt),
          ne(sreIncidents.status, "resolved"),
          runId ? sql`EXISTS (SELECT 1 FROM on_call_runs r WHERE r.id = ${runId}::uuid AND r.incident_id = ${sreIncidents.id} AND r.opened_at = coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}))` : undefined,
          isOpening(opening),
        ),
      )
      .returning({
        id: sreIncidents.id,
        incidentNumber: sreIncidents.incidentNumber,
        title: sreIncidents.title,
        assigneeUserId: sreIncidents.assigneeUserId,
      });

    if (!updated) {
      const [existing] = await tx
        .select({
          id: sreIncidents.id,
          incidentNumber: sreIncidents.incidentNumber,
          title: sreIncidents.title,
          status: sreIncidents.status,
          acknowledgedAt: sreIncidents.acknowledgedAt,
          acknowledgedByOther: sql<string | null>`(SELECT u.name FROM "user" u WHERE u.id = ${sreIncidents.acknowledgedByUserId} AND u.id <> ${actor.userId}::uuid)`,
        })
        .from(sreIncidents)
        .where(scope(actor, incidentId))
        .limit(1);
      if (!existing) return null;
      const answered = existing.acknowledgedAt && existing.status !== "resolved"
        ? await tx.execute(sql`INSERT INTO sre_incident_timeline_events (id, incident_id, event_type, event_data, actor_type, actor_user_id, created_at)
            SELECT uuidv7(), i.id, 'state_change', '{"state": "still_on_it"}'::jsonb, 'user', ${actor.userId}::uuid, clock_timestamp()
            FROM sre_incidents i JOIN on_call_runs r ON r.incident_id = i.id AND r.opened_at = coalesce(i.reopened_at, i.created_at)
            WHERE i.id = ${incidentId}::uuid AND r.ask_again_minutes IS NOT NULL AND ${runId ? sql`r.id = ${runId}::uuid` : sql`true`}
              AND ${opening ? sql`date_trunc('milliseconds', r.opened_at) = ${opening}::timestamptz` : sql`true`} AND i.acknowledged_at < now() - ${SAME_ANSWER}
              AND (i.acknowledged_by_user_id = ${actor.userId}::uuid OR r.asked_at IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = i.id AND t.event_data->>'state' = 'still_on_it' AND t.created_at > now() - ${SAME_ANSWER})
            RETURNING id`)
        : [];
      return { existing, updated: null, stillOnIt: answered.length > 0 };
    }

    // Like assignIncident: whoever holds the incident after this follows it.
    if (updated.assigneeUserId) await watchIncident(tx, incidentId, updated.assigneeUserId);

    await tx.insert(sreIncidentTimelineEvents).values({
      incidentId,
      eventType: "state_change",
      eventData: {
        state: "acknowledged",
        assigneeUserId: updated.assigneeUserId,
      },
      actorType: "user",
      actorUserId: actor.userId,
      createdAt: now,
    });
    return { updated, existing: null, stillOnIt: false };
  });

  if (!result) {
    return { ok: false, code: "not_found", error: "Incident not found or access denied" };
  }
  if (!result.updated) {
    const { acknowledgedByOther, ...existing } = result.existing;
    // Resolved is a conflict even if it was acknowledged first, so every caller (action, API, MCP) agrees.
    if (existing.status === "resolved") {
      return { ok: false, code: "conflict", error: "Incident is already resolved" };
    }
    if (!existing.acknowledgedAt) return { ok: false, code: "conflict", error: OPENED_AGAIN };
    if (result.stillOnIt) await audit(actor, "sre_incident_still_on_it", existing, {});
    return { ok: true, incident: existing, changed: false, autoAssigned: false, ...(result.stillOnIt ? { stillOnIt: true as const } : acknowledgedByOther ? { acknowledgedBy: acknowledgedByOther } : {}) };
  }

  const { updated } = result;
  await audit(actor, "sre_incident_acknowledged", updated, {});
  notify(actor, incidentId, "acknowledged");
  return {
    ok: true,
    incident: updated,
    changed: true,
    autoAssigned: updated.assigneeUserId === actor.userId,
  };
}

export async function resolveIncident(
  actor: IncidentActor,
  incidentId: string,
  rawSummary: string,
  /** When the opening on screen began, to the millisecond: one that opened again since is refused. */
  opening?: string,
): Promise<LifecycleResult<{ incident: IncidentRef; changed: boolean }>> {
  const summary = rawSummary.trim();
  if (!summary) {
    return { ok: false, code: "invalid", error: "A resolution summary is required" };
  }
  if (summary.length > MAX_RESOLUTION_SUMMARY_LENGTH) {
    return {
      ok: false,
      code: "invalid",
      error: `Resolution summary must be ${MAX_RESOLUTION_SUMMARY_LENGTH} characters or fewer`,
    };
  }

  const now = new Date();
  const result = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${actor.organizationId}))`);

    // A passing check never ends these alerts (an expiring certificate), so the person's resolve does. Left firing, they
    // kept the service degraded for good. A failure that a check does end keeps its state: the check may still be failing.
    // A later firing reuses the alert row and may have joined another incident, so one that another open incident still
    // holds is not this incident's to end: the last of them does.
    // Locked before the incident, as when a source is deleted: the deletion does not take the organization lock.
    const otherIncident = alias(sreIncidents, "other_incident");
    const alerts = await tx
      .select({ id: sreAlertEvents.id })
      .from(sreAlertEvents)
      .where(
        and(
          eq(sreAlertEvents.organizationId, actor.organizationId),
          eq(sreAlertEvents.projectId, actor.projectId),
          eq(sreAlertEvents.status, "firing"),
          not(recoverableTrigger()!),
          inArray(
            sreAlertEvents.id,
            tx.select({ id: sreIncidentAlerts.alertEventId }).from(sreIncidentAlerts).where(eq(sreIncidentAlerts.incidentId, incidentId)),
          ),
          notInArray(
            sreAlertEvents.id,
            tx
              .select({ id: sreIncidentAlerts.alertEventId })
              .from(sreIncidentAlerts)
              .innerJoin(otherIncident, eq(otherIncident.id, sreIncidentAlerts.incidentId))
              .where(
                and(
                  eq(otherIncident.organizationId, actor.organizationId),
                  eq(otherIncident.projectId, actor.projectId),
                  ne(otherIncident.status, "resolved"),
                  ne(otherIncident.id, incidentId),
                ),
              ),
          ),
        ),
      )
      .orderBy(sreAlertEvents.id)
      .for("update");

    const [updated] = await tx
      .update(sreIncidents)
      .set({
        status: "resolved",
        resolvedAt: now,
        mitigatedAt: sql`coalesce(${sreIncidents.mitigatedAt}, ${now.toISOString()}::timestamptz)`,
        resolutionSummary: summary,
        updatedAt: now,
      })
      .where(and(scope(actor, incidentId), ne(sreIncidents.status, "resolved"), isOpening(opening)))
      .returning({
        id: sreIncidents.id,
        incidentNumber: sreIncidents.incidentNumber,
        title: sreIncidents.title,
      });

    if (!updated) {
      const [existing] = await tx
        .select({
          id: sreIncidents.id,
          incidentNumber: sreIncidents.incidentNumber,
          title: sreIncidents.title,
          status: sreIncidents.status,
        })
        .from(sreIncidents)
        .where(scope(actor, incidentId))
        .limit(1);
      if (!existing) return null;
      return existing.status === "resolved" ? { incident: existing, changed: false } : "opened_again";
    }

    if (alerts.length > 0) {
      await tx
        .update(sreAlertEvents)
        .set({ status: "resolved", resolvedAt: now })
        .where(inArray(sreAlertEvents.id, alerts.map((alert) => alert.id)));
    }

    await tx.insert(sreIncidentTimelineEvents).values({
      incidentId,
      eventType: "state_change",
      eventData: { state: "resolved", comment: summary },
      actorType: "user",
      actorUserId: actor.userId,
      createdAt: now,
    });
    return { incident: updated, changed: true };
  });

  if (!result) {
    return { ok: false, code: "not_found", error: "Incident not found or access denied" };
  }
  if (result === "opened_again") return { ok: false, code: "conflict", error: OPENED_AGAIN };
  if (result.changed) {
    await audit(actor, "sre_incident_resolved", result.incident, {});
    notify(actor, incidentId, "resolved");
  }
  return { ok: true, incident: result.incident, changed: result.changed };
}

/** `requestId` becomes the note's id, so sending the same note again changes nothing. */
export async function addIncidentUpdate(
  actor: IncidentActor,
  incidentId: string,
  rawText: string,
  requestId?: string,
): Promise<LifecycleResult<{ incident: IncidentRef; eventId: string }>> {
  const text = rawText.trim();
  if (!text || text.length > MAX_INCIDENT_UPDATE_LENGTH) {
    return {
      ok: false,
      code: "invalid",
      error: `Update must be between 1 and ${MAX_INCIDENT_UPDATE_LENGTH} characters`,
    };
  }
  const [incident] = await db
    .select({
      id: sreIncidents.id,
      incidentNumber: sreIncidents.incidentNumber,
      title: sreIncidents.title,
    })
    .from(sreIncidents)
    .where(scope(actor, incidentId))
    .limit(1);
  if (!incident) {
    return { ok: false, code: "not_found", error: "Incident not found or access denied" };
  }
  const now = new Date();
  const eventId = await db.transaction(async (tx) => {
    const [event] = await tx.insert(sreIncidentTimelineEvents).values({
      id: requestId,
      incidentId,
      eventType: "comment",
      eventData: { text },
      actorType: "user",
      actorUserId: actor.userId,
      createdAt: now,
    }).onConflictDoNothing({ target: sreIncidentTimelineEvents.id }).returning({ id: sreIncidentTimelineEvents.id });
    if (!event) return null;
    // Anyone who comments follows the incident until they unwatch.
    await watchIncident(tx, incidentId, actor.userId);
    return event.id;
  });
  if (!eventId) {
    const [repeated] = await db.select({ id: sreIncidentTimelineEvents.id }).from(sreIncidentTimelineEvents)
      .where(and(
        eq(sreIncidentTimelineEvents.id, requestId!),
        eq(sreIncidentTimelineEvents.incidentId, incidentId),
        eq(sreIncidentTimelineEvents.eventType, "comment"),
        eq(sreIncidentTimelineEvents.actorUserId, actor.userId),
        sql`${sreIncidentTimelineEvents.eventData}->>'text' = ${text}`,
      ));
    if (repeated) return { ok: true, incident, eventId: repeated.id };
    return { ok: false, code: "invalid", error: "This note was already sent with other text. Check the timeline before you add it again." };
  }
  await audit(actor, "sre_incident_update_added", incident, {});
  notify(actor, incidentId, "commented", { detail: text });
  return { ok: true, incident, eventId };
}

/** Marks a note from `addIncidentUpdate` as public, once at least one status page took it. */
export async function markIncidentUpdatePosted(eventId: string) {
  await db
    .update(sreIncidentTimelineEvents)
    .set({ eventData: sql`${sreIncidentTimelineEvents.eventData} || ${JSON.stringify({ postedToStatusPage: true })}::jsonb` })
    .where(eq(sreIncidentTimelineEvents.id, eventId));
}

// --- Alert-driven (system) transitions -------------------------------------
// Used by background alert processing under its advisory lock; callers announce
// the returned events with notifyIncidentEvent after the transaction commits.

/** A source's failure alert may reopen an auto-resolved incident for this long. */
export const INCIDENT_REOPEN_WINDOW_MS = 30 * 60 * 1000;

type SourceRef = {
  organizationId: string;
  projectId: string;
  sourceType: "monitor" | "job";
  sourceId: string;
};

// Only failures that a passing check really ends: monitor up/down and job failure/timeout.
// Never SSL-expiry (a passing check does not renew a certificate) or custom triggers.
export const RECOVERABLE_ALERT_TYPES: AlertType[] = ["monitor_failure", "job_failed", "job_timeout"];
// Old title-cased labels and the current ones (see alert-labels.ts); webhook-keyed events match by title.
const RECOVERABLE_TITLES = ["Monitor Failure", "Job Failed", "Job Timeout", "Monitor down", "Job failed", "Job timed out"];

// `_` and `%` are LIKE wildcards; alert types such as monitor_failure contain `_`.
const likeLiteral = (value: string) => value.replace(/[\\%_]/g, "\\$&");

export const recoverableTrigger = (alert: Record<"dedupKey" | "title", AnyPgColumn> = sreAlertEvents) =>
  or(
    ...RECOVERABLE_ALERT_TYPES.map((type) => sql`${alert.dedupKey} like ${`%:${likeLiteral(type)}`}`),
    ...RECOVERABLE_TITLES.map((title) => sql`${alert.title} like ${`%: ${likeLiteral(title)}`}`),
  );

const linkedSourceMatch = (source: SourceRef) =>
  and(
    recoverableTrigger(),
    eq(sreIncidents.organizationId, source.organizationId),
    eq(sreIncidents.projectId, source.projectId),
    eq(sreAlertEvents.sourceType, source.sourceType),
    eq(sreAlertEvents.sourceId, source.sourceId),
  );

const triggerSourceMatch = (source: SourceRef) => and(linkedSourceMatch(source), eq(sreIncidentAlerts.role, "trigger"));

/**
 * First step of a transaction that opens or updates an incident for a monitor or job: false once that source is gone or
 * being deleted. A deletion takes the row FOR UPDATE, so either it is seen here, or it waits and then ends the incident.
 * FOR KEY SHARE, so a plain update of the row, such as a check's new status, does not wait.
 */
export async function lockLiveSource(tx: Executor, source: SourceRef): Promise<boolean> {
  const rows =
    source.sourceType === "monitor"
      ? await tx
          .select({ id: monitors.id })
          .from(monitors)
          .where(and(eq(monitors.id, source.sourceId), eq(monitors.organizationId, source.organizationId), eq(monitors.projectId, source.projectId), liveMonitor()))
          .for("key share")
      : await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(and(eq(jobs.id, source.sourceId), eq(jobs.organizationId, source.organizationId), eq(jobs.projectId, source.projectId), liveJob()))
          .for("key share");
  return rows.length > 0;
}

/** In a query on incidents: an alert opened it, also when a person made the incident from that alert. */
export const openedByAlert = () =>
  sql`exists (select 1 from ${sreIncidentAlerts} opener where opener.incident_id = ${sreIncidents.id} and opener.role = 'trigger')`;

/** In a query that left-joins the alert's monitor and job: false once that check is paused, disabled or deleted. */
const sourceStillCounts = () =>
  or(
    and(isNotNull(monitors.id), ne(monitors.status, "paused"), eq(monitors.enabled, true), liveMonitor()),
    and(isNotNull(jobs.id), liveJob()),
  );

const recoveryThreshold = sql<number | null>`(coalesce(${monitors.alertConfig}, ${jobs.alertConfig})->>'recoveryThreshold')::float`;

/**
 * In the same query: true when the check failed again after its alert ended and has not recovered since, by its own
 * recovery threshold. Its new alert may still be queued (or never come, below the failure threshold), so the check's own
 * state decides, not only the alert row. `by`: only when it had already failed then, the reopen window after a recovery. A
 * repeat has moved the time of a job's alert, so its runs since that recovery say when it began to fail.
 */
const sourceFailedAgain = (by?: SQL) => {
  const needed = sql`greatest(1, floor(coalesce(${recoveryThreshold}, 1)))`;
  return or(
    and(
      gt(monitors.lastStatusChangeAt, sreAlertEvents.resolvedAt),
      by && lte(monitors.lastStatusChangeAt, by),
      // One pass is what set the status to up, so only a higher threshold needs the count.
      or(eq(monitors.status, "down"), and(eq(monitors.status, "up"), sql`${needed} > 1`, sql`${monitorPassCount} < ${needed}`)),
    ),
    // Cancelled and restart-interrupted runs say nothing about the job, as in the worker.
    sql`exists (select 1 from ${runs}
      where ${runs.jobId} = ${jobs.id} and ${runs.status} in ('failed', 'error') and ${runs.completedAt} > ${by ? sql`coalesce(${sreAlertEvents.resolvedAt}, ${by} - make_interval(secs => ${INCIDENT_REOPEN_WINDOW_MS / 1000}))` : sreAlertEvents.resolvedAt} and ${by ? sql`${runs.completedAt} <= ${by}` : sql`true`} and not ${runSaysNothingSql()}
        and (select count(*) from ${runs} passed
          where passed.job_id = ${jobs.id} and passed.status = 'passed' and passed.completed_at > ${runs.completedAt}) < ${needed})`,
  );
};

/** In a query on incidents: true while a check grouped into the incident still fails and still counts. `failedBy`: one that had already failed then. */
export const incidentHasFailingCheck = (failedBy?: Date) => {
  const by = failedBy && sql`${failedBy.toISOString()}::timestamptz`;
  // Each repeat moves the time of an alert, so a monitor that is down says since when.
  const firing = and(eq(sreAlertEvents.status, "firing"), by && sql`least(${sreAlertEvents.firedAt}, case when ${monitors.status} = 'down' then ${monitors.lastStatusChangeAt} end) <= ${by}`);
  return exists(
    db
      .select({ id: sreIncidentAlerts.id })
      .from(sreIncidentAlerts)
      .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
      .leftJoin(monitors, and(eq(sreAlertEvents.sourceType, "monitor"), eq(monitors.id, sreAlertEvents.sourceId)))
      .leftJoin(jobs, and(eq(sreAlertEvents.sourceType, "job"), eq(jobs.id, sreAlertEvents.sourceId)))
      .where(and(eq(sreIncidentAlerts.incidentId, sreIncidents.id), or(firing, sourceFailedAgain(by)), recoverableTrigger(), sourceStillCounts())),
  );
};

/**
 * True when an alert opened this incident and every check behind it is paused, disabled or deleted. An alert from anything
 * but a monitor or job (a webhook) cannot be switched off here, so it always counts.
 */
export async function incidentChecksSwitchedOff(incidentId: string, executor: Executor = db): Promise<boolean> {
  const counting = executor
    .select({ id: sreIncidentAlerts.id })
    .from(sreIncidentAlerts)
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .leftJoin(monitors, and(eq(sreAlertEvents.sourceType, "monitor"), eq(monitors.id, sreAlertEvents.sourceId)))
    .leftJoin(jobs, and(eq(sreAlertEvents.sourceType, "job"), eq(jobs.id, sreAlertEvents.sourceId)))
    .where(and(eq(sreIncidentAlerts.incidentId, sreIncidents.id), or(notInArray(sreAlertEvents.sourceType, ["monitor", "job"]), sourceStillCounts())));
  const [off] = await executor
    .select({ id: sreIncidents.id })
    .from(sreIncidents)
    .where(and(eq(sreIncidents.id, incidentId), openedByAlert(), not(exists(counting))))
    .limit(1);
  return !!off;
}

/**
 * The checks grouped into this incident that are still failing. An alert fires until its check has recovered by its own
 * recovery threshold, so one early pass does not count. A check that failed again since its alert ended counts too.
 * A paused, disabled or deleted check no longer counts.
 * A check that recovered without its signal reaching us is settled here and named in `settled`; `recoveredAt` is the latest such recovery.
 */
async function settleGroupedSources(tx: Executor, incidentId: string) {
  const rows = await tx
    .select({
      alertEventId: sreAlertEvents.id,
      sourceType: sreAlertEvents.sourceType,
      sourceId: sreAlertEvents.sourceId,
      status: sreAlertEvents.status,
      firedAt: sreAlertEvents.firedAt,
      name: sql<string>`coalesce(${monitors.name}, ${jobs.name})`,
      recoveryThreshold,
    })
    .from(sreIncidentAlerts)
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .leftJoin(monitors, and(eq(sreAlertEvents.sourceType, "monitor"), eq(monitors.id, sreAlertEvents.sourceId)))
    .leftJoin(jobs, and(eq(sreAlertEvents.sourceType, "job"), eq(jobs.id, sreAlertEvents.sourceId)))
    .where(
      and(
        eq(sreIncidentAlerts.incidentId, incidentId),
        or(eq(sreAlertEvents.status, "firing"), sourceFailedAgain()),
        recoverableTrigger(),
        sourceStillCounts(),
      ),
    )
    .orderBy(asc(sreAlertEvents.firedAt));
  const failing = new Map<string, string>();
  // One name per check: a job can have both a failure and a timeout alert in the incident.
  const settled = new Map<string, string>();
  let recoveredAt: Date | null = null;
  for (const row of rows) {
    const at = row.status !== "firing" ? null : await sourceRecoveredSince(row.sourceType as SourceRef["sourceType"], row.sourceId!, row.firedAt, row.recoveryThreshold ?? undefined, tx);
    if (!at) {
      failing.set(`${row.sourceType}:${row.sourceId}`, row.name);
      continue;
    }
    await tx.update(sreAlertEvents).set({ status: "resolved", resolvedAt: at }).where(eq(sreAlertEvents.id, row.alertEventId));
    settled.set(`${row.sourceType}:${row.sourceId}`, row.name);
    if (!recoveredAt || at > recoveredAt) recoveredAt = at;
  }
  return { failing, settled: [...settled.values()], recoveredAt };
}

function incidentAlertStates(executor: Executor, ...incidentIds: string[]) {
  return executor
    .select({
      incidentId: sreIncidentAlerts.incidentId,
      role: sreIncidentAlerts.role,
      sourceType: sreAlertEvents.sourceType,
      status: sreAlertEvents.status,
      recoverable: sql<boolean>`${recoverableTrigger()}`,
      counts: sql<boolean>`coalesce(${sourceStillCounts()}, false)`,
      autoResolve: sql<string | null>`coalesce(${monitors.alertConfig}, ${jobs.alertConfig})->>'autoResolveIncident'`,
      recoveredNow: sql<boolean>`coalesce(${sreAlertEvents.status} = 'resolved' and ${recoveryInCurrentOpenPeriod(sql`${sreAlertEvents.resolvedAt}`)}, false)`,
    })
    .from(sreIncidentAlerts)
    .innerJoin(sreIncidents, eq(sreIncidents.id, sreIncidentAlerts.incidentId))
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .leftJoin(monitors, and(eq(sreAlertEvents.sourceType, "monitor"), eq(monitors.id, sreAlertEvents.sourceId)))
    .leftJoin(jobs, and(eq(sreAlertEvents.sourceType, "job"), eq(jobs.id, sreAlertEvents.sourceId)))
    .where(inArray(sreIncidentAlerts.incidentId, incidentIds));
}

/** Whether a check that only joined this incident may resolve it: its own triggers have all recovered, or no longer count, and allow it. */
async function triggersAllowResolve(tx: Executor, incidentId: string) {
  const triggers = (await incidentAlertStates(tx, incidentId)).filter((alert) => alert.role === "trigger");
  return {
    // An SSL alert never recovers, so it is resolved only once its monitor was deleted.
    recovered: triggers.length > 0 && triggers.every((trigger) => trigger.status === "resolved" || (trigger.recoverable && !trigger.counts)),
    autoResolve: triggers.every((trigger) => trigger.autoResolve !== "false"),
  };
}

/**
 * Whether an unacknowledged incident whose monitors are all up will be resolved by their recovery. Rather no than a wrong
 * yes: an alert that never recovers, a job that still fails, or a recovery that already passed without effect all say no.
 */
export async function resolvesWithItsMonitors(incidentId: string): Promise<boolean> {
  const alerts = await incidentAlertStates(db, incidentId);
  const triggers = alerts.filter((alert) => alert.role === "trigger");
  return (
    triggers.length > 0 &&
    triggers.every((trigger) => trigger.autoResolve !== "false") &&
    alerts.some((alert) => alert.status === "firing") &&
    alerts.every((alert) => alert.status === "resolved" || (alert.recoverable && alert.sourceType === "monitor"))
  );
}

/**
 * Those of these incidents that a monitor alert opened and whose alerts are all from monitors and have recovered.
 * An alert that only joined an incident a person declared says nothing about what that person saw, and neither does
 * a recovery from before a person opened or reopened it.
 */
export async function recoveredByMonitors(incidentIds: string[]): Promise<string[]> {
  const alerts = await incidentAlertStates(db, ...incidentIds);
  return incidentIds.filter((id) => {
    const own = alerts.filter((alert) => alert.incidentId === id);
    return own.some((alert) => alert.role === "trigger") && own.some((alert) => alert.recoveredNow) && own.every((alert) => alert.sourceType === "monitor" && alert.status === "resolved");
  });
}

function describeDuration(ms: number) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `${hours}h${rest ? ` ${rest}m` : ""}`;
}

/**
 * In a query on sre_incidents: a recovery at `at` counts for the incident's current open period. A person who reopens
 * an incident has already seen the recovery before it, so only a later one may end it. No alert since the reopen tells
 * their reopen from an automatic one, whose own recovery can be older than the moment its failure was processed.
 * The same holds for an incident a person opened from an alert that had already recovered.
 */
export const recoveryInCurrentOpenPeriod = (at: SQL) =>
  and(
    or(isNull(sreIncidents.reopenedAt), ne(sreIncidents.alertCount, 0), sql`${at} >= ${sreIncidents.reopenedAt}`),
    or(isNull(sreIncidents.createdByUserId), sql`${at} >= ${sreIncidents.createdAt}`),
  );

/** Ends the source's failure alerts from before this recovery. */
const endAlerts = (tx: Executor, source: SourceRef & { recoveredAt: Date }) =>
  tx
    .update(sreAlertEvents)
    .set({ status: "resolved", resolvedAt: source.recoveredAt })
    .where(
      and(
        eq(sreAlertEvents.organizationId, source.organizationId),
        eq(sreAlertEvents.projectId, source.projectId),
        eq(sreAlertEvents.sourceType, source.sourceType),
        eq(sreAlertEvents.sourceId, source.sourceId),
        eq(sreAlertEvents.status, "firing"),
        lte(sreAlertEvents.firedAt, source.recoveredAt),
        recoverableTrigger(),
      ),
    )
    .returning({ id: sreAlertEvents.id });

/**
 * The check failed again before this recovery was read. When everything had passed for longer than the reopen window in
 * between, both are noted now, and an incident that pages nobody any more starts a new open period, see `noteFailureReturned`.
 * shortcut: with several checks whose recoveries are all this late it may page once more, or not at all; keep each check's own recovery times if signals ever stop arriving oldest first.
 */
async function noteMissedRecovery(
  tx: Executor,
  source: SourceRef & { recoveredAt: Date },
  open: { id: string; createdAt: Date; reopenedAt: Date | null }[],
): Promise<{ reopened?: { id: string; assigneeUserId: string | null; failedAt: Date }[] }> {
  const at = sql`${source.recoveredAt.toISOString()}::timestamptz`;
  const reopened: { id: string; assigneeUserId: string | null; failedAt: Date }[] = [];
  for (const incident of new Map(open.map((row) => [row.id, row])).values()) {
    // This open period began after the recovery.
    if ((incident.reopenedAt ?? incident.createdAt) >= source.recoveredAt) continue;
    const isMonitor = source.sourceType === "monitor";
    // Without an alert row (no channel) the check itself says since when it fails. `noted`: this recovery, or a later one, was read before; when it was read says nothing.
    const [seen] = await tx.execute<{ since: string; failed: string | null; noted: boolean; last: string | null }>(sql`
      SELECT greatest(${at}, (SELECT max(e.resolved_at) FROM sre_incident_alerts a JOIN sre_alert_events e ON e.id = a.alert_event_id WHERE a.incident_id = ${incident.id}::uuid))::text AS since,
        least(
          (SELECT min(coalesce(h.observed_at, h.sent_at)) FROM alert_history h WHERE ${isMonitor ? sql`h.monitor_id` : sql`h.job_id`} = ${source.sourceId}::uuid AND ${inArray(sql`h.type`, RECOVERABLE_ALERT_TYPES)} AND coalesce(h.observed_at, h.sent_at) > ${at}),
          (SELECT min(e.fired_at) FROM sre_incident_alerts a JOIN sre_alert_events e ON e.id = a.alert_event_id
            WHERE a.incident_id = ${incident.id}::uuid AND e.source_type = ${source.sourceType} AND e.source_id = ${source.sourceId}::uuid AND e.status = 'firing' AND e.fired_at > ${at}),
          ${isMonitor
            ? sql`(SELECT m.last_status_change_at FROM monitors m WHERE m.id = ${source.sourceId}::uuid AND m.status = 'down' AND m.last_status_change_at > ${at})`
            : sql`(SELECT min(${runs.completedAt}) FROM ${runs} WHERE ${runs.jobId} = ${source.sourceId}::uuid AND ${runs.status} IN ('failed', 'error') AND ${runs.completedAt} > ${at} AND NOT ${runSaysNothingSql()}
                AND NOT EXISTS (SELECT 1 FROM ${runs} passed WHERE passed.job_id = ${runs.jobId} AND passed.status = 'passed' AND passed.completed_at > ${runs.completedAt}))`}
        )::text AS failed,
        EXISTS (SELECT 1 FROM sre_incident_timeline_events t WHERE t.incident_id = ${incident.id}::uuid AND t.event_data->>'state' = 'recovered' AND coalesce((t.event_data->>'recoveredAt')::timestamptz, t.created_at) >= ${at}) AS noted,
        (SELECT max(t.created_at) FROM sre_incident_timeline_events t WHERE t.incident_id = ${incident.id}::uuid AND t.event_data->>'state' IN ('recovered', 'failure_returned'))::text AS last`);
    if (!seen?.failed || seen.noted) continue;
    const [since, failedAt] = [new Date(seen.since), new Date(seen.failed)];
    if (failedAt.getTime() - since.getTime() <= INCIDENT_REOPEN_WINDOW_MS) continue;
    await endAlerts(tx, source);
    const others = incidentHasFailingCheck(new Date(since.getTime() + INCIDENT_REOPEN_WINDOW_MS));
    if ((await tx.select({ id: sreIncidents.id }).from(sreIncidents).where(and(eq(sreIncidents.id, incident.id), others)).limit(1)).length) continue;
    await tx.insert(sreIncidentTimelineEvents).values({
      incidentId: incident.id,
      eventType: "state_change",
      eventData: { state: "recovered", comment: "The check recovered", recoveredAt: since.toISOString() },
      actorType: "system",
      // Read late: before the failure that is noted next, and after what was noted already, which would hide it.
      createdAt: new Date(Math.max(since.getTime(), seen.last ? new Date(seen.last).getTime() + 1 : 0)),
    });
    const newOutage = await noteFailureReturned(tx, incident.id, failedAt, source);
    if (newOutage) reopened.push({ id: incident.id, failedAt, ...newOutage });
  }
  return reopened.length ? { reopened } : {};
}

/**
 * Handle a recovery signal for a monitor/job: auto-resolve open, unacknowledged
 * trigger incidents (when allowed), otherwise leave a `recovered` note for the owner.
 * An incident that groups several failing checks ends with the last of them, whichever that is.
 */
export async function applySourceRecovery(
  tx: Executor,
  source: SourceRef & { targetName: string; autoResolve: boolean; recoveredAt: Date },
): Promise<{ resolved: { id: string }[]; recovered: { id: string; assigneeUserId: string | null }[]; reopened?: { id: string; assigneeUserId: string | null; failedAt: Date }[] }> {
  const open = await tx
    .select({
      id: sreIncidents.id,
      incidentNumber: sreIncidents.incidentNumber,
      title: sreIncidents.title,
      createdAt: sreIncidents.createdAt,
      reopenedAt: sreIncidents.reopenedAt,
      acknowledgedAt: sreIncidents.acknowledgedAt,
      assigneeUserId: sreIncidents.assigneeUserId,
      lastAlertAt: sreIncidents.lastAlertAt,
      role: sreIncidentAlerts.role,
    })
    .from(sreIncidentAlerts)
    .innerJoin(sreIncidents, eq(sreIncidentAlerts.incidentId, sreIncidents.id))
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .where(
      and(
        linkedSourceMatch(source),
        ne(sreIncidents.status, "resolved"),
        recoveryInCurrentOpenPeriod(sql`${source.recoveredAt.toISOString()}::timestamptz`),
        // Never end what a person declared because a check that joined it recovered.
        or(openedByAlert(), isNull(sreIncidents.createdByUserId)),
      ),
    )
    .orderBy(desc(sreIncidentAlerts.role)); // "trigger" before "related", which the loop below keeps
  // A failure alert newer than this recovery means the recovery is stale; leave the incident alone.
  // Compared in SQL: comparing in SQL avoids parsing the driver's timestamp text in JS.
  const [newerFailure] = await tx
    .select({ id: alertHistory.id })
    .from(alertHistory)
    .where(
      and(
        source.sourceType === "monitor"
          ? eq(alertHistory.monitorId, source.sourceId)
          : eq(alertHistory.jobId, source.sourceId),
        inArray(alertHistory.type, RECOVERABLE_ALERT_TYPES),
        // observed_at is the check or run time. Rows from older workers have none: a delivered one's sent_at is
        // its own time, but a pending one's is a claim time. Such a claim blocks only while it is newer than the
        // recovery and still live; one older than the worker's stale-claim age was abandoned and must not block forever.
        sql`case
          when ${alertHistory.observedAt} is not null then ${alertHistory.observedAt} > ${source.recoveredAt.toISOString()}::timestamptz
          when ${alertHistory.status} = 'pending' then ${alertHistory.sentAt} > ${source.recoveredAt.toISOString()}::timestamptz
            and ${alertHistory.sentAt} > now() - make_interval(secs => ${STALE_PENDING_CLAIM_SECONDS})
          else ${alertHistory.sentAt} > ${source.recoveredAt.toISOString()}::timestamptz
        end`,
      ),
    )
    .limit(1);
  if (newerFailure) {
    return { resolved: [], recovered: [], ...(await noteMissedRecovery(tx, source, open)) };
  }
  // A failure signalled without an alert row (no channel, or alerts off) still refreshes this source's alert event.
  const [newerSignal] = await tx
    .select({ id: sreAlertEvents.id })
    .from(sreAlertEvents)
    .where(
      and(
        eq(sreAlertEvents.organizationId, source.organizationId),
        eq(sreAlertEvents.projectId, source.projectId),
        eq(sreAlertEvents.sourceType, source.sourceType),
        eq(sreAlertEvents.sourceId, source.sourceId),
        eq(sreAlertEvents.status, "firing"),
        recoverableTrigger(),
        gt(sreAlertEvents.firedAt, source.recoveredAt),
      ),
    )
    .limit(1);
  if (newerSignal) {
    return { resolved: [], recovered: [], ...(await noteMissedRecovery(tx, source, open)) };
  }

  // The failure alerts themselves end with the recovery, so the service "firing" count falls.
  // Only alerts that fired before the recovery, and only types a passing check really ends.
  const ended = await endAlerts(tx, source);

  if (open.length === 0) return { resolved: [], recovered: [] };

  const resolved: { id: string }[] = [];
  const recovered: { id: string; assigneeUserId: string | null }[] = [];
  const seen = new Set<string>();
  for (const incident of open) {
    if (seen.has(incident.id)) continue;
    seen.add(incident.id);
    const { failing, settled, recoveredAt: settledAt } = await settleGroupedSources(tx, incident.id);
    // Never before the incident's own last alert: a check that failed later may have been paused or deleted since.
    const now = [settledAt, incident.lastAlertAt].reduce<Date>((latest, at) => (at && at > latest ? at : latest), source.recoveredAt);
    if (failing.size > 0) {
      // One note per check and outage: the worker signal, the recovery alert and the sweep all report the same recovery,
      // and only the first of them finds the alert still firing.
      // A check that is already failing again has nothing to note.
      const names = ended.length > 0 && !failing.has(`${source.sourceType}:${source.sourceId}`) ? [source.targetName, ...settled] : settled;
      if (names.length === 0) continue;
      const [first] = failing.values();
      const others = failing.size > 1 ? `${first} and ${failing.size - 1} more are` : `${first} is`;
      await tx.insert(sreIncidentTimelineEvents).values(
        names.map((name) => ({
          incidentId: incident.id,
          eventType: "state_change" as const,
          // Not `recovered`: that state means the whole incident recovered.
          eventData: { state: "source_recovered", comment: `${name} recovered; ${others} still failing` },
          actorType: "system" as const,
          createdAt: new Date(),
        })),
      );
      continue;
    }
    const triggers = incident.role === "trigger" ? null : await triggersAllowResolve(tx, incident.id);
    if (triggers && !triggers.recovered) continue;
    // The check that opened the incident decides, whichever check recovers last.
    if ((triggers ?? source).autoResolve && !incident.acknowledgedAt) {
      const summary = `Recovered automatically: ${source.targetName} passed again after ${describeDuration(now.getTime() - (incident.reopenedAt ?? incident.createdAt).getTime())}.`;
      const [updated] = await tx
        .update(sreIncidents)
        .set({
          status: "resolved",
          resolvedAt: now,
          mitigatedAt: sql`coalesce(${sreIncidents.mitigatedAt}, ${now.toISOString()}::timestamptz)`,
          resolutionSummary: summary,
          // resolvedAt is the check's time; updatedAt is when the row changed, so it never moves backwards.
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(sreIncidents.id, incident.id),
            ne(sreIncidents.status, "resolved"),
            isNull(sreIncidents.acknowledgedAt),
          ),
        )
        .returning({ id: sreIncidents.id });
      if (updated) {
        await tx.insert(sreIncidentTimelineEvents).values({
          incidentId: incident.id,
          eventType: "state_change",
          eventData: { state: "resolved", comment: summary, automatic: true },
          actorType: "system",
          // Wall-clock write time: timeline order must not depend on queue delay.
          createdAt: new Date(),
        });
        resolved.push({ id: incident.id });
        continue;
      }
    }
    const [lastState] = await tx
      .select({ state: sql<string>`${sreIncidentTimelineEvents.eventData}->>'state'` })
      .from(sreIncidentTimelineEvents)
      .where(
        and(
          eq(sreIncidentTimelineEvents.incidentId, incident.id),
          eq(sreIncidentTimelineEvents.eventType, "state_change"),
          sql`${sreIncidentTimelineEvents.eventData}->>'state' in ('recovered', 'failure_returned')`,
        ),
      )
      .orderBy(desc(sreIncidentTimelineEvents.createdAt))
      .limit(1);
    if (lastState?.state === "recovered") continue; // already noted; do not repeat the note or email
    await tx.insert(sreIncidentTimelineEvents).values({
      incidentId: incident.id,
      eventType: "state_change",
      eventData: {
        state: "recovered",
        comment: `${source.targetName} recovered; resolve when you've confirmed`,
        // When the last check recovered, so a failure processed late is not mistaken for a new one.
        recoveredAt: now.toISOString(),
      },
      actorType: "system",
      createdAt: new Date(),
    });
    recovered.push({ id: incident.id, assigneeUserId: incident.assigneeUserId });
  }
  return { resolved, recovered };
}

/**
 * The monitor or job behind open incidents is being deleted, so nothing can ever recover them: resolve them (also
 * acknowledged ones) with a system note and end their firing alerts. Runs inside the deletion request transaction.
 * An incident that groups other checks stays open, with a note, while one of them still fails; the last one ends it.
 * No notification is sent: the deletion is a deliberate user action, and the history stays on the incident.
 * Lock order: callers hold any status page components first, then SRE incidents are locked here (see createStatusPageIncident).
 */
export async function resolveIncidentsOfDeletedSource(tx: Executor, source: SourceRef & { targetName: string }) {
  const now = new Date();
  const open = await tx
    .select({ id: sreIncidents.id, role: sreIncidentAlerts.role, acknowledgedAt: sreIncidents.acknowledgedAt })
    .from(sreIncidentAlerts)
    .innerJoin(sreIncidents, eq(sreIncidentAlerts.incidentId, sreIncidents.id))
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .where(
      and(
        eq(sreIncidents.organizationId, source.organizationId),
        eq(sreIncidents.projectId, source.projectId),
        // Same rule as a recovery: a check that joined what a person declared never ends it.
        or(openedByAlert(), isNull(sreIncidents.createdByUserId)),
        eq(sreAlertEvents.sourceType, source.sourceType),
        eq(sreAlertEvents.sourceId, source.sourceId),
        ne(sreIncidents.status, "resolved"),
      ),
    )
    .orderBy(sreIncidentAlerts.role); // "related" before "trigger": the map below keeps the last
  await tx
    .update(sreAlertEvents)
    .set({ status: "resolved", resolvedAt: now })
    .where(
      and(
        eq(sreAlertEvents.organizationId, source.organizationId),
        eq(sreAlertEvents.projectId, source.projectId),
        eq(sreAlertEvents.sourceType, source.sourceType),
        eq(sreAlertEvents.sourceId, source.sourceId),
        eq(sreAlertEvents.status, "firing"),
      ),
    );
  const summary = `Resolved automatically: ${source.targetName} was deleted.`;
  for (const { id, role, acknowledgedAt } of new Map(open.map((row) => [row.id, row])).values()) {
    const [failing] = await tx.select({ id: sreIncidents.id }).from(sreIncidents).where(and(eq(sreIncidents.id, id), incidentHasFailingCheck()));
    // A check that only joined follows the check that opened the incident, as when it recovers.
    const triggers = role === "trigger" ? null : await triggersAllowResolve(tx, id);
    if (failing || (triggers && (acknowledgedAt || !triggers.recovered || !triggers.autoResolve))) {
      await tx.insert(sreIncidentTimelineEvents).values({
        incidentId: id,
        eventType: "state_change",
        eventData: { state: "source_deleted", comment: `${source.targetName} was deleted${failing ? "; another check is still failing" : ""}` },
        actorType: "system",
        createdAt: now,
      });
      continue;
    }
    const [updated] = await tx
      .update(sreIncidents)
      .set({
        status: "resolved",
        resolvedAt: now,
        mitigatedAt: sql`coalesce(${sreIncidents.mitigatedAt}, ${now.toISOString()}::timestamptz)`,
        resolutionSummary: summary,
        updatedAt: now,
      })
      .where(and(eq(sreIncidents.id, id), ne(sreIncidents.status, "resolved")))
      .returning({ id: sreIncidents.id });
    if (!updated) continue;
    await tx.insert(sreIncidentTimelineEvents).values({
      incidentId: id,
      eventType: "state_change",
      eventData: { state: "resolved", comment: summary, automatic: true },
      actorType: "system",
      createdAt: now,
    });
  }
}

/** When the incident's source recovered, or null if it has not or a failure has returned since. */
export async function getSourceRecoveredAt(incidentId: string): Promise<string | null> {
  const [last] = await db
    .select({
      state: sql<string>`${sreIncidentTimelineEvents.eventData}->>'state'`,
      recoveredAt: sql<string | null>`${sreIncidentTimelineEvents.eventData}->>'recoveredAt'`,
      createdAt: sreIncidentTimelineEvents.createdAt,
    })
    .from(sreIncidentTimelineEvents)
    .where(
      and(
        eq(sreIncidentTimelineEvents.incidentId, incidentId),
        sql`${sreIncidentTimelineEvents.eventData}->>'state' in ('recovered', 'failure_returned')`,
      ),
    )
    .orderBy(desc(sreIncidentTimelineEvents.createdAt))
    .limit(1);
  return last?.state === "recovered" ? (last.recoveredAt ?? new Date(last.createdAt).toISOString()) : null;
}

/**
 * The open incident already tracking this source's up/down failure, if any. A new
 * failure joins it even when its alert identity differs (for example incidents
 * opened before identities moved to source plus type).
 */
export async function findOpenIncidentForSource(tx: Executor, source: SourceRef) {
  const [open] = await tx
    .select({
      id: sreIncidents.id,
      incidentNumber: sreIncidents.incidentNumber,
      title: sreIncidents.title,
      triageInvestigationRunId: sreIncidents.triageInvestigationRunId,
    })
    .from(sreIncidentAlerts)
    .innerJoin(sreIncidents, eq(sreIncidentAlerts.incidentId, sreIncidents.id))
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .where(
      and(
        linkedSourceMatch(source),
        ne(sreIncidents.status, "resolved"),
        // A check that joined another check's incident counts while its own alert is still firing.
        or(eq(sreIncidentAlerts.role, "trigger"), and(eq(sreIncidentAlerts.role, "related"), eq(sreAlertEvents.status, "firing"))),
      ),
    )
    .orderBy(desc(sreIncidentAlerts.role), desc(sreIncidents.createdAt)) // "trigger" before "related"
    .limit(1);
  return open ?? null;
}

/**
 * SQL condition on an sre_incidents row: the alert fired in the incident's current open period. A late alert from
 * before an automatic reopen's previous resolve belongs to the closed period, so it neither counts nor escalates.
 */
export function firedInCurrentOpenPeriod(firedAt: Date) {
  // Raw sql fragments are not type-mapped: pass an explicit timestamptz, never a Date.
  const fired = sql`${firedAt.toISOString()}::timestamptz`;
  return sql`not exists (
    select 1 from ${sreIncidentTimelineEvents} e
    where e.incident_id = ${sreIncidents.id}
      and e.event_data->>'state' in ('reopened', 'failure_returned')
      and (e.event_data->>'previousResolvedAt')::timestamptz > ${fired}
  )`;
}

/**
 * Counts one more alert on an open incident. A single atomic statement (no read-then-write), so concurrent
 * repeats each add exactly one. The same alert arriving again (a queue retry, or one row per channel) carries
 * the same firedAt and is not counted twice (a failed job's retry interleaved with newer alerts can still double count:
 * shortcut, the alert time is the only identity; add an alert id column if that matters). Returns whether
 * the count moved.
 */
export async function recordRepeatAlert(tx: Executor, incidentId: string, firedAt: Date) {
  // Raw sql fragments are not type-mapped: pass an explicit timestamptz, never a Date.
  const fired = sql`${firedAt.toISOString()}::timestamptz`;
  const rows = await tx
    .update(sreIncidents)
    // GREATEST keeps last_alert_at monotonic when alerts are processed out of order.
    .set({
      alertCount: sql`${sreIncidents.alertCount} + 1`,
      lastAlertAt: sql`greatest(coalesce(${sreIncidents.lastAlertAt}, ${fired}), ${fired})`,
    })
    .where(
      and(
        eq(sreIncidents.id, incidentId),
        ne(sreIncidents.status, "resolved"),
        sql`${sreIncidents.lastAlertAt} is distinct from ${fired}`,
        firedInCurrentOpenPeriod(firedAt),
      ),
    )
    .returning({ id: sreIncidents.id });
  return rows.length > 0;
}

/**
 * Record a failure that came back on an open incident after its recovery note, so the
 * timeline shows it and the next recovery is noted again. With `source`, the check that failed: when everything had passed
 * for longer than the reopen window, an incident that pages nobody any more starts a new open period, so it needs someone again:
 * one that was acknowledged, or whose paging ended without an answer. Returns
 * its assignee then, for the "reopened" message; null in every other case.
 */
export async function noteFailureReturned(tx: Executor, incidentId: string, firedAt: Date, source?: Pick<SourceRef, "sourceType" | "sourceId">): Promise<{ assigneeUserId: string | null } | null> {
  // Only the source's own health states: an acknowledgement after the recovery must not hide the failure.
  const [lastState] = await tx
    .select({
      state: sql<string>`${sreIncidentTimelineEvents.eventData}->>'state'`,
      recoveredAt: sql<string | null>`${sreIncidentTimelineEvents.eventData}->>'recoveredAt'`,
      createdAt: sreIncidentTimelineEvents.createdAt,
    })
    .from(sreIncidentTimelineEvents)
    .where(
      and(
        eq(sreIncidentTimelineEvents.incidentId, incidentId),
        eq(sreIncidentTimelineEvents.eventType, "state_change"),
        sql`${sreIncidentTimelineEvents.eventData}->>'state' in ('recovered', 'failure_returned')`,
      ),
    )
    .orderBy(desc(sreIncidentTimelineEvents.createdAt))
    .limit(1);
  if (lastState?.state !== "recovered") return null;
  // A failure that fired before the recovery is late, not returning.
  if (lastState.recoveredAt && firedAt.getTime() <= new Date(lastState.recoveredAt).getTime()) return null;
  const now = new Date();
  const recoveredAt = new Date(lastState.recoveredAt ?? lastState.createdAt);
  const passed = firedAt.getTime() - recoveredAt.getTime();
  const pagingEnded = and(isNull(sreIncidents.acknowledgedAt), sql`exists (select 1 from ${onCallRuns} where ${onCallRuns.incidentId} = ${sreIncidents.id}
    and ${onCallRuns.openedAt} = coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}) and ${onCallRuns.status} <> 'paging')`);
  const [reopened] = source && passed > INCIDENT_REOPEN_WINDOW_MS
    ? await tx
        .update(sreIncidents)
        .set({
          status: "triggered",
          mitigatedAt: null,
          acknowledgedAt: null,
          acknowledgedByUserId: null,
          // Whoever acknowledged became the assignee: left there, the incident would still look taken.
          assigneeUserId: sql`nullif(${sreIncidents.assigneeUserId}, ${sreIncidents.acknowledgedByUserId})`,
          renotifiedAt: null,
          renotifyCount: 0,
          renotifyStoppedAt: null,
          escalatedAt: null,
          renotifyFailures: 0,
          renotifyRetryAt: null,
          escalateFailures: 0,
          escalateRetryAt: null,
          alertCount: 1,
          lastAlertAt: firedAt,
          reopenedAt: now,
          updatedAt: now,
        })
        .where(and(eq(sreIncidents.id, incidentId), ne(sreIncidents.status, "resolved"), or(lt(sreIncidents.acknowledgedAt, firedAt), pagingEnded), not(incidentHasFailingCheck(new Date(recoveredAt.getTime() + INCIDENT_REOPEN_WINDOW_MS)))))
        .returning({ assigneeUserId: sreIncidents.assigneeUserId })
    : [];
  await tx.insert(sreIncidentTimelineEvents).values({
    incidentId,
    eventType: "state_change",
    eventData: {
      state: "failure_returned",
      comment: reopened ? `The check failed again after it had passed for ${describeDuration(passed)}. This is a new outage, so someone has to acknowledge it` : "The check failed again after recovering",
      ...(reopened ? { previousResolvedAt: recoveredAt.toISOString() } : {}),
    },
    actorType: "system",
    // The same moment as `reopenedAt`: that is how the start of an open period is found.
    createdAt: now,
  });
  return reopened ?? null;
}

/**
 * Reopen the source's most recent trigger incident when it was auto-resolved
 * within the reopen window and no other incident for the source is open.
 */
export async function reopenRecentlyAutoResolved(
  tx: Executor,
  source: SourceRef & { firedAt: Date; /** False for a late, manual open: only the stale-join case may apply. */ allowReopen?: boolean },
) {
  const [latest] = await tx
    .select({
      id: sreIncidents.id,
      incidentNumber: sreIncidents.incidentNumber,
      title: sreIncidents.title,
      status: sreIncidents.status,
      resolvedAt: sreIncidents.resolvedAt,
      assigneeUserId: sreIncidents.assigneeUserId,
      commanderUserId: sreIncidents.commanderUserId,
      triageInvestigationRunId: sreIncidents.triageInvestigationRunId,
    })
    .from(sreIncidentAlerts)
    .innerJoin(sreIncidents, eq(sreIncidentAlerts.incidentId, sreIncidents.id))
    .innerJoin(sreAlertEvents, eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id))
    .where(triggerSourceMatch(source))
    .orderBy(desc(sreIncidents.createdAt))
    .limit(1);
  if (!latest || latest.status !== "resolved" || !latest.resolvedAt) return null;
  // A failure that fired before the resolve was processed late: it belongs to that incident,
  // which must neither reopen nor be duplicated by a new one.
  if (source.firedAt.getTime() < latest.resolvedAt.getTime()) {
    return { incidentId: latest.id, incidentNumber: latest.incidentNumber, title: latest.title, assigneeUserId: latest.assigneeUserId, alreadyTriaged: true, stale: true as const };
  }
  if (source.firedAt.getTime() - latest.resolvedAt.getTime() >= INCIDENT_REOPEN_WINDOW_MS) {
    return null;
  }
  if (source.allowReopen === false) return null;

  // Only when the most recent resolve/reopen was the automatic one; a person's later resolve wins.
  const [lastResolution] = await tx
    .select({
      state: sql<string>`${sreIncidentTimelineEvents.eventData}->>'state'`,
      automatic: sql<string | null>`${sreIncidentTimelineEvents.eventData}->>'automatic'`,
    })
    .from(sreIncidentTimelineEvents)
    .where(
      and(
        eq(sreIncidentTimelineEvents.incidentId, latest.id),
        eq(sreIncidentTimelineEvents.eventType, "state_change"),
        sql`${sreIncidentTimelineEvents.eventData}->>'state' in ('resolved', 'reopened')`,
      ),
    )
    .orderBy(desc(sreIncidentTimelineEvents.createdAt))
    .limit(1);
  if (lastResolution?.state !== "resolved" || lastResolution.automatic !== "true") return null;

  // Membership rows before the incident row (see lockOwnerMemberships).
  await lockOwnerMemberships(tx, { organizationId: source.organizationId, projectId: source.projectId, userIds: [latest.assigneeUserId, latest.commanderUserId] });
  const now = new Date();
  // Savepoint: another incident of the source may be open (one open incident per source index); the caller joins it.
  const reopenedRows = await tx
    .transaction((sp) => sp
    .update(sreIncidents)
    .set({
      status: "triggered",
      resolvedAt: null,
      mitigatedAt: null,
      // The closed period's resolution and root cause must not show on the open incident (same as a manual reopen).
      resolutionSummary: null,
      rootCauseSummary: null,
      confidenceScore: null,
      // A returning failure needs a fresh acknowledgement (and stays auto-resolvable).
      acknowledgedAt: null,
      acknowledgedByUserId: null,
      renotifiedAt: null,
      renotifyCount: 0,
      renotifyStoppedAt: null,
      escalatedAt: null,
      renotifyFailures: 0,
      renotifyRetryAt: null,
      escalateFailures: 0,
      escalateRetryAt: null,
      // A new open period: it counts its own alerts, starting with the one that reopened it.
      alertCount: 1,
      lastAlertAt: source.firedAt,
      reopenedAt: now,
      updatedAt: now,
    })
    .where(and(eq(sreIncidents.id, latest.id), eq(sreIncidents.status, "resolved")))
    .returning({ id: sreIncidents.id }))
    .catch((error: unknown) => {
      const e = error as { code?: string; cause?: { code?: string } } | null;
      if (e?.code === "23505" || e?.cause?.code === "23505") return null;
      throw error;
    });
  const updated = reopenedRows?.[0];
  if (!updated) return null;

  await tx.insert(sreIncidentTimelineEvents).values({
    incidentId: latest.id,
    eventType: "state_change",
    eventData: {
      state: "reopened",
      comment: "Failure returned within 30 minutes of automatic recovery",
      // Where the new open period's alert count starts (see recordRepeatAlert).
      previousResolvedAt: latest.resolvedAt.toISOString(),
    },
    actorType: "system",
    createdAt: now,
  });
  // A public outage posted while the incident was closed belongs to it now, so resolving it can close that post too.
  if (source.sourceType === "monitor") {
    await linkStatusPageIncidentsToSreIncident(tx, { sreIncidentId: latest.id, organizationId: source.organizationId, projectId: source.projectId, monitorId: source.sourceId });
  }
  // The incident is open again, so an owner who lost access while it was closed must not stay on it.
  const cleared = await clearUnassignableOwners(tx, { organizationId: source.organizationId, projectId: source.projectId, userIds: [latest.assigneeUserId, latest.commanderUserId] });
  return {
    incidentId: latest.id,
    incidentNumber: latest.incidentNumber,
    title: latest.title,
    assigneeUserId: latest.assigneeUserId && cleared.includes(latest.assigneeUserId) ? null : latest.assigneeUserId,
    alreadyTriaged: Boolean(latest.triageInvestigationRunId),
    stale: false as const,
  };
}

/** Audit + announce an alert-driven transition (best effort; never throws). */
export async function announceSystemTransition(
  organizationId: string,
  projectId: string,
  incidentId: string,
  event: "resolved" | "recovered" | "reopened",
  extra: { assigneeUserId?: string | null; discriminator: string; triggerAlertHistoryId?: string; triggerAlertType?: string; report?: { fallback?: IncidentFallback } },
) {
  await logAuditEvent({
    organizationId,
    action: `sre_incident_${event === "resolved" ? "auto_resolved" : event}`,
    resource: "sre_incident",
    resourceId: incidentId,
    metadata: { projectId },
    success: true,
  }).catch(() => undefined);
  await notifyIncidentEvent({
    organizationId,
    projectId,
    incidentId,
    event,
    automatic: event === "resolved" || event === "reopened",
    assigneeUserId: extra.assigneeUserId,
    dedupeDiscriminator: extra.discriminator,
    triggerAlertHistoryId: extra.triggerAlertHistoryId,
    triggerAlertType: extra.triggerAlertType,
    report: extra.report,
  }).catch(() => undefined);
}
