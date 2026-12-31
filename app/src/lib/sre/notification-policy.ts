import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { notificationPolicies, notificationProviders, sreIncidents, type PlainNotificationProviderConfig } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { decryptNotificationProviderConfig } from "@/lib/notification-providers/crypto";
import { unchangedSince } from "@/lib/unchanged-since";
import { db } from "@/utils/db";

import { isPagingWebhook } from "./paging-webhook";

export type NotificationPolicy = {
  channelIds: string[];
  emailServiceOwnersOnSev12: boolean;
  /** Minutes before the first reminder of an unacknowledged incident; null is off. */
  renotifyUnackedMinutes: number | null;
  /** Minutes between later reminders; null reminds once. */
  renotifyRepeatMinutes: number | null;
  /** Total reminders per open period, counting the first. */
  renotifyMax: number;
  /** Minutes unacknowledged before the one escalation step; null is off. */
  escalateAfterMinutes: number | null;
  escalateChannelId: string | null;
  escalateUserId: string | null;
  autoInvestigateOnOpen: boolean;
  /** When auto-investigate was last switched on; null while it is off. */
  autoInvestigateEnabledAt: Date | null;
  /** When the policy was last saved; null while the project has none. */
  updatedAt: Date | null;
};

/** A project with no saved policy behaves like this: nothing extra is sent or spent. */
export const DEFAULT_NOTIFICATION_POLICY: NotificationPolicy = {
  channelIds: [],
  emailServiceOwnersOnSev12: false,
  renotifyUnackedMinutes: null,
  renotifyRepeatMinutes: null,
  renotifyMax: 3,
  escalateAfterMinutes: null,
  escalateChannelId: null,
  escalateUserId: null,
  autoInvestigateOnOpen: false,
  autoInvestigateEnabledAt: null,
  updatedAt: null,
};

/** The reminder tick never wakes incidents older than this, so a schedule must finish inside it. */
export const MAX_REMINDER_SCHEDULE_MINUTES = 2 * 24 * 60;

const minutes = z.number().int().min(5).max(1440).nullable();

export const notificationPolicyInputSchema = z
  .object({
    channelIds: z.array(z.string().guid()).max(10),
    emailServiceOwnersOnSev12: z.boolean(),
    renotifyUnackedMinutes: minutes,
    // Optional so clients that predate repeat and escalation keep saving (defaults below).
    renotifyRepeatMinutes: minutes.optional().default(null),
    renotifyMax: z.number().int().min(1).max(10).optional().default(3),
    escalateAfterMinutes: minutes.optional().default(null),
    escalateChannelId: z.string().guid().nullable().optional().default(null),
    escalateUserId: z.string().guid().nullable().optional().default(null),
    autoInvestigateOnOpen: z.boolean(),
  })
  .strict();

export type NotificationPolicyInput = z.input<typeof notificationPolicyInputSchema>;

const POLICY_COLUMNS = {
  channelIds: notificationPolicies.channelIds,
  emailServiceOwnersOnSev12: notificationPolicies.emailServiceOwnersOnSev12,
  renotifyUnackedMinutes: notificationPolicies.renotifyUnackedMinutes,
  renotifyRepeatMinutes: notificationPolicies.renotifyRepeatMinutes,
  renotifyMax: notificationPolicies.renotifyMax,
  escalateAfterMinutes: notificationPolicies.escalateAfterMinutes,
  escalateChannelId: notificationPolicies.escalateChannelId,
  escalateUserId: notificationPolicies.escalateUserId,
  autoInvestigateOnOpen: notificationPolicies.autoInvestigateOnOpen,
  autoInvestigateEnabledAt: notificationPolicies.autoInvestigateEnabledAt,
  updatedAt: notificationPolicies.updatedAt,
};

export async function getNotificationPolicy(projectId: string): Promise<NotificationPolicy> {
  const [row] = await db.select(POLICY_COLUMNS).from(notificationPolicies).where(eq(notificationPolicies.projectId, projectId)).limit(1);
  return row ?? DEFAULT_NOTIFICATION_POLICY;
}

export { isPagingWebhook };

/** Enabled providers of this project that the policy names; ids of other projects or deleted channels drop out. */
export async function listPolicyProviders(organizationId: string, projectId: string, channelIds: string[], executor: Pick<typeof db, "select"> = db) {
  if (channelIds.length === 0) return [];
  return executor
    .select({
      id: notificationProviders.id,
      type: notificationProviders.type,
      config: notificationProviders.config,
      projectId: notificationProviders.projectId,
    })
    .from(notificationProviders)
    .where(
      and(
        inArray(notificationProviders.id, channelIds),
        eq(notificationProviders.isEnabled, true),
        eq(notificationProviders.organizationId, organizationId),
        eq(notificationProviders.projectId, projectId),
      ),
    )
    .limit(10);
}

type SaveResult = { success: true } | { success: false; error: string; conflict?: true };

/**
 * Validates and saves a project's policy. The caller has already proved the project is in `organizationId` and
 * that the user holds project:update; this checks everything the input names against the same project.
 * With `expectedUpdatedAt` (the version the caller read, null for none), a policy saved since is kept: `conflict`.
 */
export async function saveNotificationPolicy(
  scope: { organizationId: string; projectId: string; userId?: string },
  input: unknown,
  expectedUpdatedAt?: string | null,
): Promise<SaveResult> {
  const parsed = notificationPolicyInputSchema.safeParse(input);
  if (!parsed.success) {
    const { path, message } = parsed.error.issues[0]!;
    return { success: false, error: `Invalid notification policy: ${[path.join("."), message].filter(Boolean).join(": ")}` };
  }
  const { organizationId, projectId } = scope;
  // A client that predates repeat and escalation (an open tab during a deploy) omits these fields: keep the stored
  // values, and validate the schedule that will actually be saved.
  const provided = (input ?? {}) as Record<string, unknown>;
  const omitted = (["renotifyRepeatMinutes", "renotifyMax", "escalateAfterMinutes", "escalateChannelId", "escalateUserId"] as const).filter(
    (key) => !(key in provided),
  );
  const conflict: SaveResult = { success: false, conflict: true, error: "The incident policy changed after it was read. Try again." };
  const stored = await getNotificationPolicy(projectId);
  // Before the checks below, which compare with a policy this client has not seen. The save itself checks again.
  if (expectedUpdatedAt !== undefined && (stored.updatedAt?.getTime() ?? null) !== (expectedUpdatedAt && Date.parse(expectedUpdatedAt))) return conflict;
  const data = { ...parsed.data };
  for (const key of omitted) Object.assign(data, { [key]: stored[key] });
  // Turning reminders off in an older tab also turns off the stored repeat it does not know about.
  const derived = new Set<string>();
  if (data.renotifyUnackedMinutes === null && omitted.includes("renotifyRepeatMinutes")) {
    data.renotifyRepeatMinutes = null;
    derived.add("renotifyRepeatMinutes");
  }
  // An unchanged target is not re-checked: a target that has since been disabled or lost access must not block
  // saving other settings (the reminder tick treats it as removed and notes that on the incident).
  const channelChanged = data.escalateChannelId !== stored.escalateChannelId;
  const userChanged = data.escalateUserId !== stored.escalateUserId;

  if (data.renotifyRepeatMinutes !== null && data.renotifyUnackedMinutes === null) {
    return { success: false, error: "Set the first reminder before repeating it" };
  }
  if (data.renotifyRepeatMinutes !== null && data.renotifyMax < 2) {
    return { success: false, error: "Repeating needs 2 or more reminders in total" };
  }
  if (
    data.renotifyUnackedMinutes !== null &&
    data.renotifyRepeatMinutes !== null &&
    data.renotifyUnackedMinutes + (data.renotifyMax - 1) * data.renotifyRepeatMinutes > MAX_REMINDER_SCHEDULE_MINUTES
  ) {
    return { success: false, error: "Reminders must finish within 2 days" };
  }
  if (data.escalateChannelId && data.escalateUserId) return { success: false, error: "Escalate to a channel or a member, not both" };
  // A target deleted since (its id was set to null) is accepted while the escalation is unchanged, so an older
  // client's unrelated save still works; the tick notes on each incident that nobody was escalated to.
  const deletedTargetUnchanged =
    stored.escalateAfterMinutes !== null && !stored.escalateChannelId && !stored.escalateUserId && data.escalateAfterMinutes === stored.escalateAfterMinutes;
  if (data.escalateAfterMinutes !== null && !data.escalateChannelId && !data.escalateUserId && !deletedTargetUnchanged) {
    return { success: false, error: "Choose who to escalate to" };
  }

  const channelIds = [...new Set(data.channelIds.map((id) => id.toLowerCase()))];
  if (data.escalateChannelId && channelChanged) {
    const [channel] = await db
      .select({ type: notificationProviders.type, config: notificationProviders.config, isEnabled: notificationProviders.isEnabled, projectId: notificationProviders.projectId })
      .from(notificationProviders)
      .where(and(eq(notificationProviders.id, data.escalateChannelId), eq(notificationProviders.organizationId, organizationId), eq(notificationProviders.projectId, projectId)))
      .limit(1);
    if (!channel || !channel.isEnabled) return { success: false, error: "The escalation channel is not an enabled channel of this project" };
    let config: PlainNotificationProviderConfig;
    try {
      config = decryptNotificationProviderConfig(channel.config, channel.projectId ?? undefined);
    } catch {
      return { success: false, error: "The escalation channel is not an enabled channel of this project" };
    }
    if (isPagingWebhook(channel.type, config as Record<string, unknown>)) {
      return { success: false, error: "A paging service cannot be the escalation target" };
    }
  }
  if (data.escalateUserId && userChanged) {
    // Lazy import: incident-lifecycle imports the notifier, which imports this module.
    const { isAssignableUser } = await import("./incident-lifecycle");
    if (!(await isAssignableUser(organizationId, projectId, data.escalateUserId))) {
      return { success: false, error: "The escalation member is not a member of this project" };
    }
  }

  const values = { ...data, channelIds, updatedAt: new Date() };
  // Omitted fields are left out of the update, so an older tab cannot write back stale copies over another admin's
  // change made in the meantime (the copies above are only for validation and for a first insert).
  const updates: Partial<typeof values> = { ...values };
  for (const key of omitted) if (!derived.has(key)) delete updates[key];
  // Stamped when auto-investigate turns on (kept while it stays on, cleared when off), so unrelated saves
  // never move the cut-off that keeps older incidents from being auto-run.
  const outcome = await db.transaction(async (tx) => {
    const held = [...new Set([...channelIds, ...(data.escalateChannelId && channelChanged ? [data.escalateChannelId] : [])].map((id) => id.toLowerCase()))];
    if (held.length > 0) {
      // Only this project's own channels may be named. Held until the save, so one deleted meanwhile cannot end up in the policy.
      const owned = await tx
        .select({ id: notificationProviders.id })
        .from(notificationProviders)
        .where(and(inArray(notificationProviders.id, held), eq(notificationProviders.organizationId, organizationId), eq(notificationProviders.projectId, projectId)))
        .for("share");
      if (owned.length !== held.length) return "unknown channel";
    }
    // One save at a time, also for the first one, which has no row to lock: the second must see that the first already switched escalation on.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`notification-policy:${projectId.toLowerCase()}`}))`);
    const [before] = await tx
      .select({ escalateAfterMinutes: notificationPolicies.escalateAfterMinutes })
      .from(notificationPolicies)
      .where(eq(notificationPolicies.projectId, projectId));
    const saved = await tx
      .insert(notificationPolicies)
      .values({ organizationId, projectId, ...values, autoInvestigateEnabledAt: values.autoInvestigateOnOpen ? new Date() : null })
      .onConflictDoUpdate({
        target: notificationPolicies.projectId,
        set: {
          ...updates,
          // Always newer than the stored version, also when another server's clock is ahead: a client that read the stored one must conflict.
          updatedAt: sql`greatest(now(), date_trunc('milliseconds', ${notificationPolicies.updatedAt}) + interval '1 millisecond')`,
          autoInvestigateEnabledAt: values.autoInvestigateOnOpen ? sql`coalesce(${notificationPolicies.autoInvestigateEnabledAt}, now())` : null,
        },
        setWhere: unchangedSince(notificationPolicies.updatedAt, expectedUpdatedAt),
      })
      .returning({ id: notificationPolicies.id });
    if (saved.length === 0) return "conflict";
    if ((before?.escalateAfterMinutes ?? null) === null && data.escalateAfterMinutes !== null && !omitted.includes("escalateAfterMinutes")) {
      // Switched on: incidents already past the limit count as escalated, or every old one would be sent at once.
      await tx
        .update(sreIncidents)
        .set({ escalatedAt: sql`now()` })
        .where(
          and(
            eq(sreIncidents.projectId, projectId),
            ne(sreIncidents.status, "resolved"),
            isNull(sreIncidents.acknowledgedAt),
            isNull(sreIncidents.escalatedAt),
            sql`coalesce(${sreIncidents.reopenedAt}, ${sreIncidents.createdAt}) <= now() - make_interval(mins => ${data.escalateAfterMinutes})`,
          ),
        );
    }
    return "saved";
  });
  if (outcome === "unknown channel") return { success: false, error: "Some channels do not belong to this project" };
  if (outcome === "conflict") return conflict;
  await logAuditEvent({
    userId: scope.userId,
    organizationId,
    action: "incident_policy_updated",
    resource: "project",
    resourceId: projectId,
    // Settings only: ids and numbers, never addresses.
    metadata: {
      channelCount: channelIds.length,
      renotifyUnackedMinutes: data.renotifyUnackedMinutes,
      renotifyRepeatMinutes: data.renotifyRepeatMinutes,
      renotifyMax: data.renotifyMax,
      escalateAfterMinutes: data.escalateAfterMinutes,
      escalateTarget: data.escalateChannelId ? "channel" : data.escalateUserId ? "member" : null,
    },
    success: true,
  });
  return { success: true };
}
