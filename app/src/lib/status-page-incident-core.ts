import { db } from "@/utils/db";
import {
  incidents,
  incidentUpdates,
  statusPageNotificationEvents,
  incidentComponents,
  statusPageComponents,
  statusPages,
  sreIncidents,
} from "@/db/schema";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { apiKeyRateLimiter, type ApiKeyRateLimitResult } from "@/lib/api-key-rate-limiter";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { logAuditEvent } from "@/lib/audit-logger";
import {
  formatSystemMessage,
  getSystemMessages,
} from "@/lib/status-page-system-messages";
import { eq, and, inArray, notInArray, sql } from "drizzle-orm";
import { hasPendingMaintenanceNotices, writeStatusPageIncidentUpdate, type LockedIncident } from "@/lib/status-page-incident-update";
import { lockStatusPageComponents, statusToSaveForMaintenance } from "@/lib/status-page-reconciliation";
import {
  INCIDENT_MESSAGE_MAX_LENGTH,
  INCIDENT_TITLE_MAX_LENGTH,
  updateIncidentStatusSchema,
  type UpdateIncidentStatusData,
} from "@/lib/validations/incident-status";

/** A Date, or an ISO 8601 string that carries its own offset or Z: a string without one would be read in the server's zone. */
export const isoInstant = z.union([z.date(), z.string().datetime({ offset: true }).transform((value) => new Date(value))]);

export const createIncidentSchema = z.object({
  sreIncidentId: z.string().guid().optional(),
  scheduledFor: z.coerce.date().optional(),
  scheduledUntil: z.coerce.date().optional(),
  statusPageId: z.string().guid(),
  name: z
    .string()
    .min(1, "Title is required")
    .max(INCIDENT_TITLE_MAX_LENGTH, "Title is too long")
    .trim(),
  status: z
    .enum([
      "investigating",
      "identified",
      "monitoring",
      "resolved",
      "scheduled",
    ])
    .default("investigating"),
  impact: z.enum(["none", "minor", "major", "critical"]).default("minor"),
  body: z.string().max(INCIDENT_MESSAGE_MAX_LENGTH, "Message is too long").optional(),
  affectedComponentIds: z
    .array(z.string().guid())
    .min(1, "Select at least one affected component")
    .max(100, "Select at most 100 affected components")
    // One row per component: a repeated id would store the new status as the "old" one and break restore.
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
  componentStatus: z
    .enum([
      "operational",
      "degraded_performance",
      "partial_outage",
      "major_outage",
      "under_maintenance",
    ])
    .default("partial_outage"),
  deliverNotifications: z.boolean().default(false),
  // Retrospective: an incident that already ended. Both or neither; see retrospectiveError.
  startedAt: isoInstant.optional(),
  resolvedAt: isoInstant.optional(),
});

/** How far back a retrospective incident may start. */
export const RETROSPECTIVE_MAX_AGE_DAYS = 90;

/** Why a retrospective window is not acceptable, or null (also null when the incident is not retrospective). */
export function retrospectiveError(
  data: Pick<CreateIncidentData, "startedAt" | "resolvedAt" | "status" | "deliverNotifications">,
  now = new Date(),
): string | null {
  const { startedAt, resolvedAt } = data;
  if (!startedAt && !resolvedAt) return null;
  if (!startedAt || !resolvedAt) return "startedAt and resolvedAt must be sent together";
  if (data.status !== "resolved") return "A retrospective incident must have status resolved";
  if (data.deliverNotifications) return "A retrospective incident never notifies subscribers";
  // Uptime bars read an interval under a minute as "never open", so a shorter outage would not show.
  if (resolvedAt.getTime() - startedAt.getTime() < 60_000) return "A retrospective incident must last at least one minute";
  if (resolvedAt > now) return "resolvedAt cannot be in the future";
  if (startedAt.getTime() < now.getTime() - RETROSPECTIVE_MAX_AGE_DAYS * 86_400_000)
    return `startedAt cannot be more than ${RETROSPECTIVE_MAX_AGE_DAYS} days ago`;
  return null;
}

// Safe to show as is: the message names no data beyond what the caller already sent.
class IncidentLinkError extends Error {}

export type CreateIncidentData = z.infer<typeof createIncidentSchema>;

/** Who is posting: a session, CLI token or MCP client already resolved to one project and its live role. */
export type StatusPageIncidentActor = {
  userId: string;
  organizationId: string;
  orgPendingDeletion: boolean;
  project: { id: string; name?: string; userRole: string };
};

type IncidentFailure = { success: false; message: string; forbidden?: boolean; limit?: ApiKeyRateLimitResult };

/** Rolls the write back when the page's allowance refuses it. */
class NotifyLimitError extends Error {
  constructor(readonly failure: IncidentFailure) {
    super(failure.message);
  }
}

export type CreateStatusPageIncidentResult =
  | { success: true; message: string; incident: typeof incidents.$inferSelect }
  | IncidentFailure;

const NEWER_AUTOMATIC_OPEN = "A newer automatic incident is already open for this component. Update that one instead.";
/** Posts per status page that may notify its subscribers, across every member and token. */
const NOTIFY_RATE_LIMIT = { enabled: true, timeWindow: 600, maxRequests: 20 };

const notifyKey = (statusPageId: string) => `status-page-notify:${statusPageId.toLowerCase()}`;

/** Gives back what notifyLimitFailure took, for a post that turned out not to be made (it changed meanwhile). */
export const refundNotifyAllowance = (statusPageId: string) => apiKeyRateLimiter.refund(notifyKey(statusPageId));

/**
 * Takes one notifying post from the page's allowance; the failure to return when none is left. Call right before the write.
 * Several pages are charged together, all or none, so a refused request costs no page anything.
 * Ids are lowercased: Postgres accepts any case, and each case would otherwise get its own allowance.
 */
export async function notifyLimitFailure(statusPageIds: string | string[], advice = "Try again later, or post without notifying subscribers."): Promise<IncidentFailure | null> {
  const keys = [statusPageIds].flat().map(notifyKey);
  if (keys.length === 0) return null;
  const limit = await apiKeyRateLimiter.checkAndIncrement(keys.length === 1 ? keys[0]! : keys, NOTIFY_RATE_LIMIT);
  if (limit.allowed) return null;
  const reason = limit.unavailable ? "Subscribers cannot be notified right now." : "Too many subscriber notifications for this status page.";
  return { success: false, limit, message: `${reason} ${advice}` };
}

/**
 * Checks a status page and its components belong to this project before anything is written, so a typo
 * fails the whole request instead of after an incident was declared and its team paged.
 */
export async function findStatusPageTargetError(
  scope: { organizationId: string; projectId: string },
  statusPageId: string,
  componentIds: string[],
): Promise<string | null> {
  const page = await db.query.statusPages.findFirst({
    columns: { id: true },
    where: and(eq(statusPages.id, statusPageId), eq(statusPages.organizationId, scope.organizationId), eq(statusPages.projectId, scope.projectId)),
  });
  if (!page) return "Status page not found or access denied";
  const found = await db
    .select({ id: statusPageComponents.id })
    .from(statusPageComponents)
    .where(and(eq(statusPageComponents.statusPageId, statusPageId), inArray(statusPageComponents.id, componentIds)));
  return found.length === new Set(componentIds).size ? null : "A selected component is not on this status page.";
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * The rows of one posted incident (incident, first update, subscriber event, component links) inside `tx`. The
 * actor path above and the maintenance-series tick both call it, so a post looks the same either way. The caller
 * has already checked permission and that the page and components belong to the project; `extra` adds incident
 * columns (a maintenance window link, reminder settings) to the insert. `beforeWrite` runs once the SRE link is
 * accepted, before anything is written; it throws to refuse.
 */
export async function insertStatusPageIncident(
  tx: Tx,
  scope: { userId: string | null; organizationId: string; projectId: string },
  statusPage: { language: string },
  validatedData: CreateIncidentData,
  extra: Partial<typeof incidents.$inferInsert> = {},
  beforeWrite?: () => Promise<void>,
) {
  const { userId, organizationId, projectId } = scope;
  let linkedSource: { statusPageIncidentId: string | null } | null = null;
      await tx
        .select({ id: statusPages.id })
        .from(statusPages)
        .where(
          and(
            eq(statusPages.id, validatedData.statusPageId),
            eq(statusPages.organizationId, organizationId),
            eq(statusPages.projectId, projectId),
          ),
        )
        .for("update");
      if (validatedData.sreIncidentId) {
        const linked = await tx.query.incidents.findFirst({
          where: and(
            eq(incidents.statusPageId, validatedData.statusPageId),
            eq(incidents.sreIncidentId, validatedData.sreIncidentId),
          ),
        });
        if (linked)
          throw new IncidentLinkError(
            "This incident already has a public incident on this status page.",
          );
      }
      // Lock order everywhere (monitor deletion, public resolve, reconcile): status page, components, SRE incident. The
      // components are locked in the status page tick's order, before any SRE incident they may be resolved under.
      if (validatedData.affectedComponentIds.length > 0)
        await lockStatusPageComponents(tx, and(inArray(statusPageComponents.id, validatedData.affectedComponentIds), eq(statusPageComponents.statusPageId, validatedData.statusPageId)));
      if (validatedData.sreIncidentId) {
        const [source] = await tx
          .select()
          .from(sreIncidents)
          .where(
            and(
              eq(sreIncidents.id, validatedData.sreIncidentId),
              eq(sreIncidents.organizationId, organizationId),
              eq(sreIncidents.projectId, projectId),
            ),
          )
          .for("update");
        if (!source) throw new Error("SRE incident not found or access denied");
        // Checked under the SRE incident's lock, which its resolve also takes: an open post attached after the
        // resolve would be missed by the resolve's publish and stay open.
        if (source.status === "resolved" && validatedData.status !== "resolved")
          throw new IncidentLinkError("This incident is resolved. Post a resolved update or reopen the incident first.");
        linkedSource = source;
      }
      await beforeWrite?.();
      // Create the incident
      const [incident] = await tx
        .insert(incidents)
        .values({
          statusPageId: validatedData.statusPageId,
          createdByUserId: userId,
          name: validatedData.name,
          sreIncidentId: validatedData.sreIncidentId,
          scheduledFor: validatedData.status === "scheduled" ? validatedData.scheduledFor : null,
          scheduledUntil: validatedData.status === "scheduled" ? validatedData.scheduledUntil : null,
          scheduledRemindPrior: false,
          autoTransitionDeliverNotificationsAtStart: validatedData.deliverNotifications,
          autoTransitionDeliverNotificationsAtEnd: validatedData.deliverNotifications,
          status: validatedData.status,
          impact: validatedData.impact,
          body: validatedData.body || null,
          deliverNotifications: validatedData.deliverNotifications,
          ...extra,
          // Posted already resolved (a retrospective): it is over, so uptime and bars never treat it as open.
          resolvedAt: validatedData.status === "resolved" ? (validatedData.resolvedAt ?? new Date()) : null,
          createdAt: validatedData.startedAt ?? new Date(),
          updatedAt: validatedData.resolvedAt ?? new Date(),
        })
        .returning();

      // One SRE incident may have a post on several pages (incidents.sre_incident_id is the link); the SRE incident's
      // single status_page_incident_id is a legacy pointer that keeps the first one.
      if (validatedData.sreIncidentId && !linkedSource?.statusPageIncidentId)
        await tx
          .update(sreIncidents)
          .set({ statusPageIncidentId: incident.id, updatedAt: new Date() })
          .where(
            and(
              eq(sreIncidents.id, validatedData.sreIncidentId),
              eq(sreIncidents.organizationId, organizationId),
              eq(sreIncidents.projectId, projectId),
            ),
          );
      // Create initial incident update
      const [update] = await tx
        .insert(incidentUpdates)
        .values({
          incidentId: incident.id,
          createdByUserId: userId,
          body:
            validatedData.body ||
            formatSystemMessage(
              getSystemMessages(statusPage.language).incidentCreatedBody,
              { name: validatedData.name },
            ),
          status: validatedData.status,
          deliverNotifications: validatedData.deliverNotifications,
          // A retrospective has one update, dated when it ended.
          displayAt: validatedData.resolvedAt ?? new Date(),
          createdAt: validatedData.resolvedAt ?? new Date(),
          updatedAt: validatedData.resolvedAt ?? new Date(),
        })
        .returning();

      if (validatedData.deliverNotifications) {
        await tx
          .insert(statusPageNotificationEvents)
          .values({
            incidentId: incident.id,
            updateId: update.id,
            isCreation: true,
          });
      }

      // Link affected components and update their status
      if (validatedData.affectedComponentIds.length > 0) {
        for (const componentId of validatedData.affectedComponentIds) {
          // Get current component status - verify it belongs to this status page
          const component = await tx.query.statusPageComponents.findFirst({
            where: and(
              eq(statusPageComponents.id, componentId),
              eq(statusPageComponents.statusPageId, validatedData.statusPageId),
            ),
          });

          if (component) {
            // Create incident-component link
            await tx.insert(incidentComponents).values({
              incidentId: incident.id,
              componentId,
              oldStatus: await statusToSaveForMaintenance(tx, componentId, component.status),
              newStatus:
                validatedData.status === "scheduled"
                  ? "under_maintenance"
                  : validatedData.componentStatus,
              createdAt: new Date(),
            });

            // Future maintenance and an already resolved post do not change current health.
            if (validatedData.status !== "scheduled" && validatedData.status !== "resolved")
              await tx
                .update(statusPageComponents)
                .set({
                  status: validatedData.componentStatus,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(statusPageComponents.id, componentId),
                    eq(
                      statusPageComponents.statusPageId,
                      validatedData.statusPageId,
                    ),
                  ),
                );
          }
        }
      }

  return incident;
}

/**
 * The one path that posts a public status-page incident. Server action, manual incident declare and
 * maintenance publishing all call it, so the row lock, link checks and subscriber fan-out stay in one place.
 */
export async function createStatusPageIncident(
  actor: StatusPageIncidentActor,
  data: CreateIncidentData,
  /** Set only by server code that already took the allowance itself. */
  options?: { skipNotifyLimit?: boolean },
): Promise<CreateStatusPageIncidentResult> {
  const { userId, organizationId, project } = actor;
  const can = (resource: "status_page" | "sre_incident", action: string) =>
    checkPermissionWithContext(resource, action, actor);
  try {
    if (!can("status_page", "update")) {
      return { success: false, forbidden: true, message: "Insufficient permissions to post to status pages" };
    }
    // Validate the data
    const validatedData = createIncidentSchema.parse(data);

    const retrospective = retrospectiveError(validatedData);
    if (retrospective) return { success: false, message: retrospective };

    if (validatedData.sreIncidentId && !can("sre_incident", "view")) {
      return { success: false, message: "SRE incident not found or access denied" };
    }

    // SECURITY: Verify status page belongs to this organization and project
    const statusPage = await db.query.statusPages.findFirst({
      where: and(
        eq(statusPages.id, validatedData.statusPageId),
        eq(statusPages.organizationId, organizationId),
        eq(statusPages.projectId, project.id),
      ),
    });

    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to create incident for status page ${validatedData.statusPageId} without ownership`,
      );
      return {
        success: false,
        message: "Status page not found or access denied",
      };
    }

    if (
      validatedData.status === "scheduled" &&
      (!validatedData.scheduledFor ||
        !validatedData.scheduledUntil ||
        validatedData.scheduledFor >= validatedData.scheduledUntil ||
        validatedData.scheduledUntil <= new Date())
    ) {
      return {
        success: false,
        message: "Choose a future maintenance end after its start.",
      };
    }
    if (validatedData.sreIncidentId) {
      const source = await db.query.sreIncidents.findFirst({
        where: and(
          eq(sreIncidents.id, validatedData.sreIncidentId),
          eq(sreIncidents.organizationId, organizationId),
          eq(sreIncidents.projectId, project.id),
        ),
      });
      if (!source)
        return {
          success: false,
          message: "SRE incident not found or access denied",
        };
    }

    if (validatedData.affectedComponentIds.length) {
      const selected = await db
        .select({ id: statusPageComponents.id })
        .from(statusPageComponents)
        .where(
          and(
            eq(statusPageComponents.statusPageId, validatedData.statusPageId),
            inArray(
              statusPageComponents.id,
              validatedData.affectedComponentIds,
            ),
          ),
        );
      if (selected.length !== new Set(validatedData.affectedComponentIds).size)
        return {
          success: false,
          message: "A selected component is not on this status page.",
        };
    }
    // Runs after the SRE link is checked under its lock, so a post refused as a duplicate costs nothing.
    const takeAllowance = async () => {
      const limited = await notifyLimitFailure(validatedData.statusPageId);
      if (limited) throw new NotifyLimitError(limited);
    };

    // Create the incident and initial update in a transaction
    const result = await db.transaction((tx) =>
      insertStatusPageIncident(tx, { userId, organizationId, projectId: project.id }, statusPage, validatedData, {},
        validatedData.deliverNotifications && !options?.skipNotifyLimit ? takeAllowance : undefined),
    );

    // Log the audit event
    await logAuditEvent({
      userId,
      action: "incident_created",
      resource: "incident",
      resourceId: result.id,
      metadata: {
        organizationId,
        incidentName: validatedData.name,
        statusPageId: validatedData.statusPageId,
        projectId: project.id,
        projectName: project.name,
        affectedComponents: validatedData.affectedComponentIds.length,
      },
      success: true,
    });

    // Revalidate the status page
    revalidatePath(`/status-pages/${validatedData.statusPageId}`);
    revalidatePath(`/status-pages/${validatedData.statusPageId}/public`);

    return {
      success: true,
      message: "Incident created successfully",
      incident: result,
    };
  } catch (error) {
    if (error instanceof NotifyLimitError) return error.failure;
    console.error("Error creating incident:", error);

    if (error instanceof z.ZodError) {
      return {
        success: false,
        message: error.issues[0]?.message || "Invalid data provided",
      };
    }

    if (error instanceof IncidentLinkError) {
      return { success: false, message: error.message };
    }

    return {
      success: false,
      message: "Failed to create incident. Please try again.",
    };
  }
}

export type UpdateStatusPageIncidentResult =
  | { success: true; message: string; incident: typeof incidents.$inferSelect; reopened: boolean }
  | IncidentFailure;

/**
 * The one path that changes a public incident's status. The status-page action and the SRE incident (timeline post,
 * resolve fan-out) call it, so permission, ownership and the expected-status guard stay in one place.
 * `expectedStatus` is set by callers that decided from a possibly stale read: the update only applies while the
 * incident still has this status, so a late post cannot reopen a resolved incident or overwrite a newer status.
 */
export async function updateStatusPageIncident(
  actor: StatusPageIncidentActor,
  data: UpdateIncidentStatusData,
  options?: { expectedStatus?: string; restoreWhenOpen?: boolean; skipNotifyLimit?: boolean },
): Promise<UpdateStatusPageIncidentResult> {
  const { userId, organizationId, project } = actor;
  try {
    if (!checkPermissionWithContext("status_page", "update", actor)) {
      return { success: false, forbidden: true, message: "Insufficient permissions to update incidents" };
    }
    const validatedData = updateIncidentStatusSchema.parse(data);

    // SECURITY: Verify status page belongs to this organization and project
    const statusPage = await db.query.statusPages.findFirst({
      columns: { id: true },
      where: and(
        eq(statusPages.id, validatedData.statusPageId),
        eq(statusPages.organizationId, organizationId),
        eq(statusPages.projectId, project.id),
      ),
    });
    if (!statusPage) {
      console.warn(
        `[SECURITY] User ${userId} attempted to update incident for status page ${validatedData.statusPageId} without ownership`,
      );
      return { success: false, message: "Status page not found or access denied" };
    }

    const existingIncident = await db.query.incidents.findFirst({
      where: and(eq(incidents.id, validatedData.incidentId), eq(incidents.statusPageId, validatedData.statusPageId)),
    });
    if (!existingIncident) {
      return { success: false, message: "Incident not found or access denied" };
    }
    // The notices must still be to come before and after this update: moving out of maintenance drops them.
    if (validatedData.maintenanceNotifications !== undefined && (!hasPendingMaintenanceNotices(existingIncident) || (validatedData.status !== "scheduled" && validatedData.status !== "monitoring"))) {
      return { success: false, message: "Only scheduled or in-progress maintenance has start and end notices to change" };
    }

    // Runs under the incident's lock, so a concurrent change of its notice settings cannot slip past, and a conflict costs nothing.
    let tookAllowance = false;
    const takeAllowance = async (current: LockedIncident) => {
      // Turning the later start and end notices on counts too, as it does on a maintenance window.
      const turnsNoticesOn = validatedData.maintenanceNotifications === true &&
        [current.deliverNotifications, current.autoTransitionDeliverNotificationsAtStart, current.autoTransitionDeliverNotificationsAtEnd].includes(false);
      // So does moving a post into Scheduled with them already on: its start and end notices are to come (again).
      const schedulesNotices = validatedData.status === "scheduled" && current.status !== "scheduled" &&
        (validatedData.maintenanceNotifications ?? (current.autoTransitionDeliverNotificationsAtStart !== false || current.autoTransitionDeliverNotificationsAtEnd !== false));
      if (!validatedData.deliverNotifications && !turnsNoticesOn && !schedulesNotices) return;
      // "Post without notifying" is no way out when only the stored choice notifies.
      const advice = schedulesNotices && !validatedData.deliverNotifications ? "This post's start and end notices are on, so try again later." : undefined;
      const limited = await notifyLimitFailure(validatedData.statusPageId, advice);
      if (limited) throw new NotifyLimitError(limited);
      tookAllowance = true;
    };

    // A caller that sent no explicit choice restores components only when this update first resolves the incident.
    const toWrite = options?.restoreWhenOpen && existingIncident.status !== "resolved" ? { ...validatedData, restoreComponentStatus: true } : validatedData;
    const result = await db.transaction((tx) =>
      writeStatusPageIncidentUpdate(tx, existingIncident, toWrite, userId, options?.expectedStatus, options?.skipNotifyLimit ? undefined : takeAllowance),
    ).catch(async (error) => {
      // Nothing was posted, so nobody was notified.
      if (tookAllowance) await refundNotifyAllowance(validatedData.statusPageId);
      throw error;
    });
    if (!result) {
      return { success: false, message: "The public incident changed since it was read; refresh and try again" };
    }

    // Allowed on purpose, but said out loud: an update that moves a resolved incident back to an open status reopens it.
    const { reopened } = result;
    await logAuditEvent({
      userId,
      action: reopened ? "incident_reopened" : "incident_updated",
      resource: "incident",
      resourceId: result.incident.id,
      metadata: {
        organizationId,
        incidentName: result.incident.name,
        newStatus: validatedData.status,
        ...(reopened ? { previousStatus: "resolved" } : {}),
        ...(validatedData.maintenanceNotifications !== undefined ? { maintenanceNotifications: validatedData.maintenanceNotifications } : {}),
        statusPageId: validatedData.statusPageId,
        projectId: project.id,
        projectName: project.name,
      },
      success: true,
    });

    revalidatePath(`/status-pages/${validatedData.statusPageId}`);
    revalidatePath(`/status-pages/${validatedData.statusPageId}/public`);

    return { success: true, message: reopened ? "Incident reopened" : "Incident updated successfully", incident: result.incident, reopened };
  } catch (error) {
    if (error instanceof NotifyLimitError) return error.failure;
    // One open automatic incident per component: this one was resolved, and a newer outage has opened its own.
    const pg = [error, (error as { cause?: unknown } | null)?.cause].find((x) => (x as { code?: string } | null)?.code === "23505") as { constraint_name?: string } | undefined;
    if (pg?.constraint_name === "incidents_open_automatic_component_idx") return { success: false, message: NEWER_AUTOMATIC_OPEN };
    console.error("Error updating incident status:", error);
    if (error instanceof z.ZodError) {
      return { success: false, message: error.issues[0]?.message || "Invalid data provided" };
    }
    return { success: false, message: "Failed to update incident. Please try again." };
  }
}

/** Open public incidents linked to an SRE incident, only on this project's status pages. */
export async function listOpenLinkedStatusPageIncidents(
  scope: { organizationId: string; projectId: string },
  sreIncidentId: string,
) {
  return db
    .select({
      id: incidents.id,
      statusPageId: incidents.statusPageId,
      statusPageName: statusPages.name,
      status: incidents.status,
      // Null means the column default: notify.
      deliverNotifications: sql<boolean>`coalesce(${incidents.deliverNotifications}, true)`,
    })
    .from(incidents)
    .innerJoin(statusPages, eq(statusPages.id, incidents.statusPageId))
    .where(
      and(
        eq(incidents.sreIncidentId, sreIncidentId),
        eq(statusPages.organizationId, scope.organizationId),
        eq(statusPages.projectId, scope.projectId),
        notInArray(incidents.status, ["resolved", "scheduled"]),
      ),
    )
    .orderBy(incidents.createdAt);
}

export type StatusPagePublishResult = {
  published: string[];
  failed: string[];
  forbidden: boolean;
  /** Posted without the subscriber notice, because the page's allowance was used up. */
  notNotified?: string[];
  /** Posted without the subscriber notice, because the allowance could not be checked. */
  notifyUnavailable?: string[];
};

/**
 * Posts an SRE incident's resolution to every open linked public incident, each with its own notify setting.
 * Runs after the SRE resolve committed: a failed post is reported, never rolled back.
 */
export async function publishSreResolutionToStatusPages(
  actor: StatusPageIncidentActor,
  sreIncidentId: string,
  summary: string,
): Promise<StatusPagePublishResult> {
  if (!checkPermissionWithContext("status_page", "update", actor)) return { published: [], failed: [], forbidden: true };
  // The resolve already committed, so a failed lookup is reported as a failed post, never as a failed resolve.
  const rows = await listOpenLinkedStatusPageIncidents({ organizationId: actor.organizationId, projectId: actor.project.id }, sreIncidentId).catch((error) => {
    console.error("Error listing linked status page incidents:", error);
    return null;
  });
  if (!rows) return { published: [], failed: ["the linked status pages"], forbidden: false };
  const result: StatusPagePublishResult = { published: [], failed: [], forbidden: false };
  for (const row of rows) {
    // The resolve already committed, so a used-up allowance drops the notice, never the post: the page must not keep showing an outage that is over.
    const refused = row.deliverNotifications ? await notifyLimitFailure(row.statusPageId) : null;
    const notify = row.deliverNotifications && !refused;
    const posted = await updateStatusPageIncident(
      actor,
      {
        incidentId: row.id,
        statusPageId: row.statusPageId,
        status: "resolved",
        body: summary,
        deliverNotifications: notify,
        restoreComponentStatus: true,
      },
      { expectedStatus: row.status, skipNotifyLimit: true },
    ).catch(() => null);
    (posted?.success ? result.published : result.failed).push(row.statusPageName);
    if (!posted?.success && notify) await refundNotifyAllowance(row.statusPageId);
    if (posted?.success && refused) (result[refused.limit?.unavailable ? "notifyUnavailable" : "notNotified"] ??= []).push(row.statusPageName);
  }
  return result;
}

/** What a resolve published, for the response message; `warning` is set when something was not published. */
export function describeStatusPagePublish(result: StatusPagePublishResult): { note: string; warning?: string } {
  if (result.forbidden) return { note: "", warning: "You cannot post to status pages, so nothing was published." };
  const note = result.published.length ? `Resolution posted to ${result.published.join(", ")}` : "";
  const warnings = [
    ...(result.failed.length ? [`The resolution could not be posted to ${result.failed.join(", ")}. Post it from the status page.`] : []),
    ...(result.notNotified?.length ? [`Subscribers of ${result.notNotified.join(", ")} were not notified: too many recent notifications.`] : []),
    ...(result.notifyUnavailable?.length ? [`Subscribers of ${result.notifyUnavailable.join(", ")} were not notified: notifications are unavailable right now.`] : []),
  ];
  return warnings.length ? { note, warning: warnings.join(" ") } : { note };
}

/** HTTP status for a failed create/update result, so every route reports the same failure the same way. */
export function httpStatusForIncidentFailure(result: { forbidden?: boolean; message: string; limit?: ApiKeyRateLimitResult }): number {
  if (result.forbidden) return 403;
  if (result.limit) return result.limit.unavailable ? 503 : 429;
  if (/not found/i.test(result.message)) return 404;
  if (/changed since/i.test(result.message) || result.message === NEWER_AUTOMATIC_OPEN) return 409;
  return /^Failed to/.test(result.message) ? 500 : 400;
}
