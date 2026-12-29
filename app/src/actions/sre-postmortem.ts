"use server";

import { revalidatePath } from "next/cache";
import { and, asc, count, desc, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";

import {
  sreEvidenceItems,
  sreIncidentTimelineEvents,
  sreIncidents,
  sreInvestigationRuns,
  sreServices,
} from "@/db/schema";
import { requireSreSubscription } from "@/app/api/sre/_auth";
import { logAuditEvent } from "@/lib/audit-logger";
import { createLogger } from "@/lib/logger/index";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import {
  generatePostmortemDraft,
  postmortemTimeline,
  TIMELINE_GAP_EVENT,
  toStoredPostmortem,
  type PostmortemContext,
} from "@/lib/sre/postmortem";
import { redactStoredEvidence } from "@/lib/sre/connectors/output-sanitizer";
import { expectedUpdatedAtSchema, postmortemSaveSectionsSchema } from "@/lib/sre/postmortem-format";
import { POSTMORTEM_STALE_ERROR, postmortemAtToken, postmortemUnchanged, savePostmortem } from "@/lib/sre/postmortem-save";
import { checkSreIncidentUpdateRateLimit, checkSrePostmortemRateLimit } from "@/lib/sre/sre-rate-limiter";
import { beforeReopen } from "@/lib/sre/incident-open-period";
import { isNoEvidenceBrief, storedRootCause, withoutNoEvidenceNotice } from "@/lib/sre/evidence-brief-summary";
import { loadTimelineRefs } from "@/lib/sre/timeline-refs";
import { readStoredHypotheses } from "@/sre/lib/investigation-output";
import { db } from "@/utils/db";

const logger = createLogger({ module: "sre-postmortem" }) as {
  error: (data: unknown, message?: string) => void;
};

// Oldest and newest events loaded for the draft, so a long incident keeps both its start and its resolution.
const HEAD_EVENTS = 50;
const TAIL_EVENTS = 150;

const generateSchema = z.object({ incidentId: z.string().guid(), expectedUpdatedAt: expectedUpdatedAtSchema });
const saveSchema = z.object({ incidentId: z.string().guid(), sections: postmortemSaveSectionsSchema, expectedUpdatedAt: expectedUpdatedAtSchema });

export type SrePostmortemActionResult =
  | { success: true; postmortem: ReturnType<typeof toStoredPostmortem>; source?: "ai" | "template" }
  | { success: false; error: string; stale?: true };

async function guard() {
  const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
  const allowed = checkPermissionWithContext("sre_incident", "update", { userId, organizationId, orgPendingDeletion, project });
  return allowed ? { userId, organizationId, projectId: project.id } : null;
}

async function loadResolvedIncident(organizationId: string, projectId: string, incidentId: string) {
  const [incident] = await db
    .select({
      id: sreIncidents.id,
      incidentNumber: sreIncidents.incidentNumber,
      title: sreIncidents.title,
      severity: sreIncidents.severity,
      status: sreIncidents.status,
      createdAt: sreIncidents.createdAt,
      reopenedAt: sreIncidents.reopenedAt,
      resolvedAt: sreIncidents.resolvedAt,
      resolutionSummary: sreIncidents.resolutionSummary,
      rootCauseSummary: sreIncidents.rootCauseSummary,
      confidenceScore: sreIncidents.confidenceScore,
      postmortem: sreIncidents.postmortem,
      serviceName: sreServices.name,
    })
    .from(sreIncidents)
    .leftJoin(sreServices, eq(sreServices.id, sreIncidents.primaryServiceId))
    .where(
      and(
        eq(sreIncidents.id, incidentId),
        eq(sreIncidents.organizationId, organizationId),
        eq(sreIncidents.projectId, projectId),
      ),
    )
    .limit(1);
  return incident ?? null;
}

/**
 * Builds a draft from the timeline, resolution, hypotheses and evidence, and stores it. With `expectedUpdatedAt` (the version
 * the caller is looking at, null if none), a post-mortem changed since is kept and the call answers `stale`; without it the draft replaces it.
 */
export async function generateSrePostmortem(
  input: z.input<typeof generateSchema>,
): Promise<SrePostmortemActionResult> {
  try {
    const parsed = generateSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: "Invalid incident" };
    const auth = await guard();
    if (!auth) return { success: false, error: "Insufficient permissions to write a post-mortem" };

    const incident = await loadResolvedIncident(auth.organizationId, auth.projectId, parsed.data.incidentId);
    if (!incident) return { success: false, error: "Incident not found or access denied" };
    if (incident.status !== "resolved") return { success: false, error: "Resolve the incident before drafting a post-mortem" };

    const expected = parsed.data.expectedUpdatedAt;
    const stale = { success: false, stale: true, error: POSTMORTEM_STALE_ERROR } as const;
    // Checked before the model call, so a regenerate that cannot be stored costs neither a draft nor a rate-limit slot.
    if (expected !== undefined && (incident.postmortem?.updatedAt ?? null) !== expected) return stale;

    const limit = await checkSrePostmortemRateLimit(auth.userId, incident.id);
    if (!limit.allowed) {
      return {
        success: false,
        error: limit.unavailable
          ? "Post-mortem drafts are temporarily unavailable. Try again shortly."
          : "Too many drafts in a short time. Try again later.",
      };
    }

    const timelineQuery = (executor: Pick<typeof db, "select">) =>
      executor
        .select({ id: sreIncidentTimelineEvents.id, at: sreIncidentTimelineEvents.createdAt, eventType: sreIncidentTimelineEvents.eventType, data: sreIncidentTimelineEvents.eventData })
        .from(sreIncidentTimelineEvents)
        .where(eq(sreIncidentTimelineEvents.incidentId, incident.id));
    // Both windows and the count read one snapshot, so the gap counts exactly the events between them.
    const [tail, head, [total]] = await db.transaction(
        async (tx) => [
          // Newest 150 plus the first 50, so a long incident keeps both its start and its resolution.
          // Generous because postmortemTimeline drops briefs, edits and repeat investigations afterwards.
          await timelineQuery(tx).orderBy(desc(sreIncidentTimelineEvents.createdAt), desc(sreIncidentTimelineEvents.id)).limit(TAIL_EVENTS),
          // Same keys both ways, so the windows never overlap when events share a timestamp.
          await timelineQuery(tx).orderBy(asc(sreIncidentTimelineEvents.createdAt), asc(sreIncidentTimelineEvents.id)).limit(HEAD_EVENTS),
          await tx.select({ count: count() }).from(sreIncidentTimelineEvents).where(eq(sreIncidentTimelineEvents.incidentId, incident.id)),
        ] as const,
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    const [evidence, [run]] = await Promise.all([
      db
        .select({ id: sreEvidenceItems.id, title: sreEvidenceItems.title })
        .from(sreEvidenceItems)
        .where(
          and(
            eq(sreEvidenceItems.incidentId, incident.id),
            eq(sreEvidenceItems.organizationId, auth.organizationId),
            eq(sreEvidenceItems.projectId, auth.projectId),
          ),
        )
        .limit(15),
      db
        .select({ hypotheses: sreInvestigationRuns.hypotheses, snapshot: sreInvestigationRuns.agentStateSnapshot, createdAt: sreInvestigationRuns.createdAt, completedAt: sreInvestigationRuns.completedAt })
        .from(sreInvestigationRuns)
        .where(
          and(
            eq(sreInvestigationRuns.incidentId, incident.id),
            eq(sreInvestigationRuns.organizationId, auth.organizationId),
            eq(sreInvestigationRuns.projectId, auth.projectId),
            eq(sreInvestigationRuns.agentType, "investigation"),
            eq(sreInvestigationRuns.status, "completed"),
            // Only a run that set the incident's cause has a score; a later partial or plain-text run did not.
            isNotNull(sreInvestigationRuns.confidenceScore),
          ),
        )
        .orderBy(desc(sreInvestigationRuns.createdAt))
        .limit(1),
    ]);

    // Head rows, then one gap row for the events between the two windows, then the tail; the sort keeps this order on equal timestamps.
    const omitted = Number(total?.count ?? 0) - HEAD_EVENTS - TAIL_EVENTS;
    const tailIds = new Set(tail.map((event) => event.id));
    const rows = [
      ...head.filter((event) => !tailIds.has(event.id)),
      ...(omitted > 0 && head.length > 0 ? [{ at: head.at(-1)!.at, eventType: TIMELINE_GAP_EVENT, data: { count: omitted } }] : []),
      ...[...tail].reverse(),
    ].map((event) => ({ at: event.at, eventType: event.eventType, eventData: event.data as Record<string, unknown> | null }));

    // A reopen clears the root cause, so one found by an earlier investigation is not what the incident stores now.
    const investigated = Boolean(run) && !beforeReopen(incident, run);
    const structured = investigated && run?.snapshot && typeof run.snapshot === "object"
      ? (run.snapshot as { structured?: { nextChecks?: unknown; outcome?: string } | null }).structured
      : null;
    // Briefs store no score, and a plain-text or partial run never replaces their headline.
    const causeFromBrief = !investigated || (incident.confidenceScore === null && (!structured || (run?.snapshot as { stepLimitReached?: boolean }).stepLimitReached === true));
    // Only a completed investigation rates the root cause; older briefs also stored a score on the incident.
    const score = !investigated || incident.confidenceScore === null ? NaN : Number(incident.confidenceScore);
    const context: PostmortemContext = {
      incidentNumber: incident.incidentNumber,
      title: incident.title,
      severity: incident.severity,
      serviceName: incident.serviceName,
      createdAt: incident.createdAt,
      resolvedAt: incident.resolvedAt,
      // A resolution pre-filled from the no-evidence notice says nothing about how the incident ended.
      resolutionSummary: withoutNoEvidenceNotice(incident.resolutionSummary),
      // Without a completed investigation the stored root cause is only the evidence brief's headline.
      rootCauseSummary: isNoEvidenceBrief(incident.rootCauseSummary)
        ? null
        : !causeFromBrief
        ? storedRootCause(incident.rootCauseSummary)
        : incident.rootCauseSummary
          ? `Unverified, from the evidence brief: ${storedRootCause(incident.rootCauseSummary)}`
          : null,
      confidenceLabel: !Number.isFinite(score) ? null : score >= 0.75 ? "High" : score >= 0.5 ? "Medium" : score > 0 ? "Low" : "Inconclusive",
      hypotheses: readStoredHypotheses(causeFromBrief ? null : run?.hypotheses).map(({ title, state, rationale }) => ({ title, state, rationale })),
      nextChecks: !causeFromBrief && Array.isArray(structured?.nextChecks)
        ? structured.nextChecks.filter((check): check is string => typeof check === "string").slice(0, 5)
        : [],
      evidence: evidence.map(redactStoredEvidence),
      // Channel names stay out: this timeline goes into the model prompt, so notification rows keep counts only.
      timeline: postmortemTimeline(rows, {
        ...(await loadTimelineRefs(db, { organizationId: auth.organizationId, projectId: auth.projectId, rows })),
        providers: {},
      }),
    };

    // Same usage gate as chat; when it is closed the template still works, with no model call.
    const gate = await requireSreSubscription(auth.organizationId, { allowTrial: false });
    const draft = await generatePostmortemDraft(context, { useAi: gate === null, organizationId: auth.organizationId });
    // Compare-and-set on the version the token is derived from; if a save landed during generation, re-read and derive again.
    let previous = incident.postmortem;
    let postmortem = toStoredPostmortem(draft.sections, previous, true);
    for (let attempt = 0; ; attempt++) {
      const updated = await db
        .update(sreIncidents)
        .set({ postmortem, updatedAt: new Date() })
        .where(
          and(
            eq(sreIncidents.id, incident.id),
            eq(sreIncidents.organizationId, auth.organizationId),
            eq(sreIncidents.projectId, auth.projectId),
            // Like savePostmortem: a reopen during generation must not receive a draft.
            eq(sreIncidents.status, "resolved"),
            expected === undefined ? postmortemUnchanged(previous) : postmortemAtToken(expected),
          ),
        )
        .returning({ id: sreIncidents.id });
      if (updated.length > 0) break;
      const current = await loadResolvedIncident(auth.organizationId, auth.projectId, incident.id);
      if (!current) return { success: false, error: "Incident not found or access denied" };
      if (current.status !== "resolved") return { success: false, error: "Resolve the incident before drafting a post-mortem" };
      // The caller's version is gone: another save landed during generation, and re-reading would overwrite it.
      if (expected !== undefined) return stale;
      if (attempt >= 2) return { success: false, error: "The post-mortem changed while it was being generated. Try again." };
      previous = current.postmortem;
      postmortem = toStoredPostmortem(draft.sections, previous, true);
    }
    await logAuditEvent({
      userId: auth.userId,
      organizationId: auth.organizationId,
      action: "sre_postmortem_generated",
      resource: "sre_incident",
      resourceId: incident.id,
      metadata: { projectId: auth.projectId, incidentNumber: incident.incidentNumber, source: draft.source },
      success: true,
    });
    revalidatePath(`/incidents/${incident.id}`);
    return { success: true, postmortem, source: draft.source };
  } catch (error) {
    logger.error({ error }, "Error generating SRE post-mortem");
    return { success: false, error: "Failed to generate post-mortem draft" };
  }
}

/** Saves edited sections. */
export async function saveSrePostmortem(
  input: z.input<typeof saveSchema>,
): Promise<SrePostmortemActionResult> {
  try {
    const parsed = saveSchema.safeParse(input);
    if (!parsed.success) return { success: false, error: "Sections must use the known section names, each 4000 characters or fewer, and expectedUpdatedAt must be an ISO timestamp or null" };
    const auth = await guard();
    if (!auth) return { success: false, error: "Insufficient permissions to edit a post-mortem" };

    if (!(await checkSreIncidentUpdateRateLimit(auth.userId, parsed.data.incidentId)).allowed) return { success: false, error: "Too many incident updates. Try again in a minute." };

    const saved = await savePostmortem(auth, parsed.data.incidentId, parsed.data.sections, parsed.data.expectedUpdatedAt);
    if (!saved.ok) return { success: false, error: saved.error, ...(saved.stale && { stale: true as const }) };
    revalidatePath(`/incidents/${parsed.data.incidentId}`);
    return { success: true, postmortem: saved.postmortem };
  } catch (error) {
    logger.error({ error }, "Error saving SRE post-mortem");
    return { success: false, error: "Failed to save post-mortem" };
  }
}
