import { isActiveIncidentRunConflict } from "@/sre/lib/investigation-runner";
import { and, eq, isNull, sql } from "drizzle-orm";

import { sreEvidenceItems, sreIncidentTimelineEvents, sreIncidents, sreInvestigationRuns, sreServices } from "@/db/schema";
import { getActualModelName } from "@/lib/ai/ai-provider";
import { buildSreTriagePrompt, buildSreTriageSystemPrompt } from "@/sre/agents/triage";
import { runSreAgent, type SreAgentUsage } from "@/sre/lib/agent-runner";
import { createSreEvidenceTools } from "@/sre/tools/evidence-tools";
import { countStoredIncidentEvidence, persistNativeEvidenceWithin } from "@/lib/sre/native-evidence-bounded";
import { db } from "@/utils/db";
import { failStaleSreInvestigationRunsForIncident } from "@/sre/lib/stale-run-recovery";
import { insertSreRun, SreOrgConcurrencyError } from "@/sre/lib/run-insert";
import { sreBillingErrorMessage } from "@/lib/sre/billing-error-messages";
import { withSreTriageAdmission, SreInvestigationBillingError } from "@/lib/sre/investigation-billing";
import { notifyIncidentEvent } from "@/lib/sre/incident-notifier";
import { nativeEvidenceMissing, runStart } from "@/lib/sre/incident-open-period";
import { createLogger } from "@/lib/logger/index";
import { logAuditEvent } from "@/lib/audit-logger";

const triageLogger = createLogger({ module: "sre-triage-runner" }) as {
  error: (data: unknown, message?: string) => void;
};

export type RunSreIncidentTriageInput = {
  organizationId: string;
  projectId: string;
  userId: string | null;
  incidentId: string;
  /** Set by the auto-investigate-on-open path; such a run is capped per organization. */
  origin?: "auto";
};

export type RunSreIncidentTriageResult =
  | {
      success: true;
      investigationRunId: string;
      summary: string;
      modelId: string;
      finishReason: string;
    }
  | {
      success: false;
      status: 402 | 404 | 409 | 502;
      error: string;
      investigationRunId?: string;
      reason?: "org_concurrency_limit" | "resolved_incident";
    };

type TriageIncident = {
  id: string;
  title: string;
  severity: string;
  primaryServiceName: string | null;
  evidenceCount: number;
  connectorEvidenceCount: number;
  latestNativeEvidenceAt: Date | string | null;
  reopenedAt: Date | null;
};

export type StartedSreIncidentTriage = {
  success: true;
  investigationRunId: string;
  run: typeof sreInvestigationRuns.$inferSelect;
  incident: TriageIncident;
  startedAt: number;
};

export type StartSreIncidentTriageResult =
  | StartedSreIncidentTriage
  | Extract<RunSreIncidentTriageResult, { success: false }>;

export async function startSreIncidentTriage(input: RunSreIncidentTriageInput): Promise<StartSreIncidentTriageResult> {
  // Taken before the incident is read, so a reopen while this starts leaves the run on the old outage.
  const requestedAt = new Date();
  const [incident] = await db
    .select({
      id: sreIncidents.id,
      title: sreIncidents.title,
      severity: sreIncidents.severity,
      status: sreIncidents.status,
      primaryServiceId: sreIncidents.primaryServiceId,
      reopenedAt: sreIncidents.reopenedAt,
      primaryServiceName: sreServices.name,
      evidenceCount: sql<number>`count(${sreEvidenceItems.id})::int`,
      connectorEvidenceCount: sql<number>`count(${sreEvidenceItems.id}) filter (where ${sreEvidenceItems.sourceType} != 'native')::int`,
      latestNativeEvidenceAt: sql<string | null>`max(${sreEvidenceItems.createdAt}) filter (where ${sreEvidenceItems.sourceType} = 'native')`,
    })
    .from(sreIncidents)
    .leftJoin(sreServices, eq(sreIncidents.primaryServiceId, sreServices.id))
    .leftJoin(sreEvidenceItems, eq(sreEvidenceItems.incidentId, sreIncidents.id))
    .where(
      and(
        eq(sreIncidents.id, input.incidentId),
        eq(sreIncidents.organizationId, input.organizationId),
        eq(sreIncidents.projectId, input.projectId)
      )
    )
    .groupBy(
      sreIncidents.id,
      sreIncidents.title,
      sreIncidents.severity,
      sreIncidents.status,
      sreIncidents.primaryServiceId,
      sreIncidents.reopenedAt,
      sreServices.name
    )
    .limit(1);

  if (!incident) {
    return { success: false, status: 404, error: "Incident not found or access denied" };
  }
  // It can be resolved between the alert and this start. A person may still ask for one.
  if (input.origin === "auto" && incident.status === "resolved") {
    return { success: false, status: 409, error: "Incident is already resolved", reason: "resolved_incident" };
  }

  await failStaleSreInvestigationRunsForIncident(input);

  const startedAt = Date.now();
  const initialModelId = getActualModelName();
  let run: typeof sreInvestigationRuns.$inferSelect;
  try {
    [run] = await withSreTriageAdmission(input.organizationId, async (database, billingTier) => insertSreRun(database, {
        origin: input.origin ?? "manual",
        organizationId: input.organizationId,
        projectId: input.projectId,
        incidentId: incident.id,
        agentType: "triage",
        billingTier,
        status: "running",
        modelId: initialModelId,
        promptInput: {
          mode: "sre_triage_api",
          incidentId: incident.id,
          evidenceCount: Number(incident.evidenceCount ?? 0),
          connectorEvidenceCount: Number(incident.connectorEvidenceCount ?? 0),
        },
        createdByUserId: input.userId,
        startedAt: new Date(startedAt),
        createdAt: runStart(incident, requestedAt),
      }));
  } catch (error) {
    if (error instanceof SreInvestigationBillingError) {
      return { success: false, status: 402, error: sreBillingErrorMessage(error.code) };
    }
    if (error instanceof SreOrgConcurrencyError) {
      return { success: false, status: 409, error: error.message, reason: "org_concurrency_limit" };
    }
    if (isActiveIncidentRunConflict(error)) {
      return { success: false, status: 409, error: "An investigation is already running for this incident" };
    }
    throw error;
  }

  await logAuditEvent({
    userId: input.userId ?? undefined,
    organizationId: input.organizationId,
    action: "sre_triage_started",
    resource: "sre_incident",
    resourceId: incident.id,
    metadata: { projectId: input.projectId, investigationRunId: run.id, origin: input.origin ?? "manual" },
    success: true,
  });
  return { success: true, investigationRunId: run.id, run, incident, startedAt };
}

const NATIVE_EVIDENCE_TIMEOUT_MS = 15_000;

/**
 * A new incident has no stored evidence until an investigation or brief collects it, so triage would
 * see nothing. Collect monitor, run and alert evidence first when none is stored for the open outage. Best effort and bounded.
 */
async function collectNativeEvidenceIfMissing(
  started: StartedSreIncidentTriage,
  input: RunSreIncidentTriageInput,
): Promise<number> {
  const stored = Number(started.incident.evidenceCount ?? 0);
  if (!nativeEvidenceMissing(started.incident, started.incident.latestNativeEvidenceAt)) return stored;
  const scope = { organizationId: input.organizationId, projectId: input.projectId, incidentId: started.incident.id };
  try {
    await persistNativeEvidenceWithin({ ...scope, userId: input.userId ?? null, investigationRunId: started.run.id }, NATIVE_EVIDENCE_TIMEOUT_MS);
  } catch (error) {
    triageLogger.error({ err: error, incidentId: started.incident.id }, "Native evidence collection for triage failed; continuing without it");
  }
  // Recount: rows written before a timeout still commit.
  try {
    return (await countStoredIncidentEvidence(scope)).total;
  } catch (error) {
    triageLogger.error({ err: error, incidentId: started.incident.id }, "Counting triage evidence failed");
    return stored;
  }
}

export async function completeSreIncidentTriage(
  started: StartedSreIncidentTriage,
  input: RunSreIncidentTriageInput,
): Promise<RunSreIncidentTriageResult> {
  const { run, incident, startedAt } = started;
  const evidenceCount = await collectNativeEvidenceIfMissing(started, input);
  try {
    const result = await runSreAgent({
      organizationId: input.organizationId,
      system: buildSreTriageSystemPrompt(),
      prompt: buildSreTriagePrompt({
        incidentTitle: incident.title,
        severity: incident.severity,
        serviceName: incident.primaryServiceName,
        evidenceCount,
        connectorEvidenceCount: Number(incident.connectorEvidenceCount ?? 0),
      }),
      tools: createSreEvidenceTools({
        organizationId: input.organizationId,
        projectId: input.projectId,
        incidentId: incident.id,
      }),
      budget: { maxSteps: 4, maxOutputTokens: 1200, timeoutMs: 45_000 },
      finalStepWithoutTools: true,
      finalStepNotice:
        "The tool budget is spent. Answer now from the evidence gathered so far, and name what was not checked.",
    });
    // As in an investigation: an answer forced by the step limit says so.
    const partial = result.stepLimitReached === true;
    // A heading is one only at the start of a line, so the first one makes way for the notice.
    const summary = partial
      ? `Partial: step limit reached. ${result.text.replace(/^#{1,6} .*\n+/, "")}`
      : result.text;

    const completed = await db.transaction(async (tx) => {
      const updated = await tx
        .update(sreInvestigationRuns)
        .set({
          status: "completed",
          modelId: result.modelId,
          promptTokens: result.usage.inputTokens,
          completionTokens: result.usage.outputTokens,
          totalTokens: result.usage.totalTokens,
          // The full answer stays in agentStateSnapshot.summary; mark the clip so readers know there is more.
          rootCauseHypothesis: summary.length > 2000 ? `${summary.slice(0, 1985)}… [truncated]` : summary,
          agentStateSnapshot: {
            mode: "sre_triage_api",
            summary,
            finishReason: result.finishReason,
            stepLimitReached: partial,
            evidenceCount,
            connectorEvidenceCount: Number(incident.connectorEvidenceCount ?? 0),
          },
          completedAt: new Date(),
          durationMs: Date.now() - startedAt,
        })
        .where(and(eq(sreInvestigationRuns.id, run.id), eq(sreInvestigationRuns.status, "running")))
        .returning({ id: sreInvestigationRuns.id });
      // Stale recovery or a cancel already closed this run: write no finding and send no notification.
      if (updated.length === 0) return null;

      // Matches nothing when the incident was reopened since this run started: the result is about the closed outage.
      const [published] = await tx
        .update(sreIncidents)
        .set({
          triageInvestigationRunId: run.id,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(sreIncidents.id, incident.id),
            eq(sreIncidents.organizationId, input.organizationId),
            eq(sreIncidents.projectId, input.projectId),
            incident.reopenedAt ? eq(sreIncidents.reopenedAt, incident.reopenedAt) : isNull(sreIncidents.reopenedAt),
          )
        )
        .returning({ id: sreIncidents.id });

      await tx.insert(sreIncidentTimelineEvents).values({
        incidentId: incident.id,
        eventType: "ai_finding",
        eventData: {
          type: "sre_triage",
          investigationRunId: run.id,
          summary,
          modelId: result.modelId,
          finishReason: result.finishReason,
          partial,
          ...(published ? {} : { beforeReopen: true }),
        },
        actorType: "agent",
        agentRunId: run.id,
        createdAt: new Date(),
      });
      return { current: Boolean(published) };
    });
    if (!completed) {
      return { success: false, status: 409, error: "Triage run is no longer active", investigationRunId: run.id };
    }

    if (completed.current) void notifyIncidentEvent({
      organizationId: input.organizationId,
      projectId: input.projectId,
      incidentId: incident.id,
      event: "ai_finding",
      dedupeDiscriminator: run.id,
    });

    return {
      success: true,
      investigationRunId: run.id,
      summary,
      modelId: result.modelId,
      finishReason: result.finishReason,
    };
  } catch (error) {
    // Raw provider errors may contain credentials or sensitive evidence; log only the error class.
    triageLogger.error(
      {
        investigationRunId: run.id,
        errorName: error instanceof Error ? error.name : typeof error,
        // Agent errors carry the model's finish reason (length, content-filter); it holds no evidence text.
        finishReason:
          typeof error === "object" && error && "finishReason" in error ? String(error.finishReason) : undefined,
      },
      "SRE triage failed",
    );
    const errorMessage = "SRE triage failed";
    // A run that ended early (token limit, empty report) still used tokens; an aborted one has no usage to report.
    const usage =
      typeof error === "object" && error && "usage" in error ? (error.usage as SreAgentUsage | undefined) : undefined;
    try {
      await db
        .update(sreInvestigationRuns)
        .set({
          status: "failed",
          ...(usage
            ? { promptTokens: usage.inputTokens, completionTokens: usage.outputTokens, totalTokens: usage.totalTokens }
            : {}),
          agentStateSnapshot: { mode: "sre_triage_api", error: errorMessage },
          completedAt: new Date(),
          durationMs: Date.now() - startedAt,
        })
        .where(and(eq(sreInvestigationRuns.id, run.id), eq(sreInvestigationRuns.status, "running")));
    } catch {
      // Stale-run recovery fails the run later; the caller still gets a clean 502.
      triageLogger.error({ investigationRunId: run.id }, "Could not mark SRE triage run failed");
    }

    // Leave a trace so the incident shows why it has no AI finding. The code is the model's finish reason or the error class, never provider text.
    const errorCode =
      typeof error === "object" && error && "finishReason" in error && error.finishReason
        ? String(error.finishReason)
        : "agent_error";
    try {
      await db.insert(sreIncidentTimelineEvents).values({
        incidentId: incident.id,
        eventType: "state_change",
        eventData: {
          state: "triage_failed",
          errorCode,
          comment: `AI triage did not complete (${errorCode}).`,
          investigationRunId: run.id,
        },
        actorType: "agent",
        agentRunId: run.id,
        createdAt: new Date(),
      });
    } catch {
      triageLogger.error({ investigationRunId: run.id }, "Could not record SRE triage failure on the incident timeline");
    }

    return { success: false, status: 502, error: "SRE triage failed", investigationRunId: run.id };
  }
}

/** Starts and finishes triage in one call, for callers that need the result. */
export async function runSreIncidentTriage(input: RunSreIncidentTriageInput): Promise<RunSreIncidentTriageResult> {
  const started = await startSreIncidentTriage(input);
  if (!started.success) return started;
  return completeSreIncidentTriage(started, input);
}
