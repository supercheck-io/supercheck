import { and, desc, eq, gte, lte, sql } from "drizzle-orm";

import {
  externalConnectors,
  privateAgentJobs,
  sreEvidenceItems,
  sreIncidents,
  sreIncidentTimelineEvents,
  sreInvestigationRuns,
} from "@/db/schema";
import { getActualModelName } from "@/lib/ai/ai-provider";
import { describeEvidenceBrief, reportHeadline } from "@/lib/sre/evidence-brief-summary";
import { logAuditEvent } from "@/lib/audit-logger";
import { runStart } from "@/lib/sre/incident-open-period";
import { createLogger } from "@/lib/logger/index";
import { compactPrivateAgentLogs, parsePrivateAgentEvidenceSummaries } from "@/lib/sre/connector-job-evidence";
import { privateAgentEvidenceTitle } from "@/lib/sre/connectors/providers/knowledge-shared";
import {
  isLiveSearchConnectorType,
  SRE_CONNECTOR_TYPES,
} from "@/lib/sre/connectors";
import type {
  BriefEvidenceInput,
  EvidenceBrief,
} from "@/lib/sre/evidence-brief-generator";
import { redactStoredEvidence } from "@/lib/sre/connectors/output-sanitizer";
import {
  collectNativeEvidence,
  type NativeEvidenceCollection,
  type NativeEvidenceWindow,
} from "@/lib/sre/native-evidence-collector";
import { insertSreRun, SreOrgConcurrencyError } from "@/sre/lib/run-insert";
import { db } from "@/utils/db";
import {
  failStaleSreInvestigationRunsForIncident,
  isActiveIncidentRunConflict,
} from "@/sre/lib/stale-run-recovery";

const orchestratorLogger = createLogger({
  module: "sre-evidence-brief-orchestrator",
}) as {
  error: (data: unknown, msg?: string) => void;
};

/** One brief is written from at most this many items. */
const MAX_BRIEF_EVIDENCE = 20;
const RESERVED_CONNECTOR_EVIDENCE = 8;

/** The items a brief is written from. Connector evidence keeps places: native checks alone can fill the list. */
export function selectBriefEvidence<T extends { sourceType: string }>(rows: T[]): T[] {
  const connector = rows.filter((row) => row.sourceType !== "native");
  const native = rows
    .filter((row) => row.sourceType === "native")
    .slice(0, MAX_BRIEF_EVIDENCE - Math.min(connector.length, RESERVED_CONNECTOR_EVIDENCE));
  return [...native, ...connector.slice(0, MAX_BRIEF_EVIDENCE - native.length)];
}

// Derived from live capabilities so a connector type is accepted exactly when
// it can actually return evidence.
const connectorEvidenceSourceTypes = SRE_CONNECTOR_TYPES.filter(
  isLiveSearchConnectorType,
) as ConnectorEvidenceSourceType[];

type ConnectorEvidenceSourceType = Extract<
  (typeof SRE_CONNECTOR_TYPES)[number],
  (typeof sreEvidenceItems.$inferSelect)["sourceType"]
>;

const connectorEvidenceSourceTypeSet = new Set<string>(
  connectorEvidenceSourceTypes,
);

type EvidenceBriefGenerator = (input: {
  incidentTitle: string;
  incidentSeverity: string;
  evidence: BriefEvidenceInput[];
  userId: string;
  organizationId: string;
}) => Promise<EvidenceBrief>;

export type RunSreEvidenceBriefGenerationResult =
  | {
      success: true;
      message: string;
      brief: EvidenceBrief;
      evidenceCount: number;
      connectorEvidenceCount: number;
      investigationRunId: string;
    }
  | { success: false; error: string };

function truncate(value: string, maxLength: number) {
  return value.length > maxLength
    ? `${value.slice(0, maxLength - 3)}...`
    : value;
}

function connectorSourceType(value: string) {
  return connectorEvidenceSourceTypeSet.has(value)
    ? (value as ConnectorEvidenceSourceType)
    : null;
}

export async function importCompletedPrivateAgentConnectorEvidence(input: {
  organizationId: string;
  projectId: string;
  incidentId: string;
  serviceId: string | null;
  investigationRunId: string;
  window: NativeEvidenceWindow;
}) {
  if (!input.serviceId) {
    return [];
  }

  const completedJobs = await db
    .select({ job: privateAgentJobs, connector: externalConnectors })
    .from(privateAgentJobs)
    .innerJoin(
      externalConnectors,
      eq(privateAgentJobs.connectorId, externalConnectors.id),
    )
    .where(
      and(
        eq(privateAgentJobs.organizationId, input.organizationId),
        eq(privateAgentJobs.projectId, input.projectId),
        eq(privateAgentJobs.jobClass, "sre_connector_query"),
        eq(privateAgentJobs.status, "completed"),
        // Filter in SQL so the row cap applies to this service's jobs. A job
        // that finished before the window opened cannot hold in-window evidence.
        sql`${privateAgentJobs.jobSpec}->>'serviceId' = ${input.serviceId}`,
        gte(privateAgentJobs.completedAt, input.window.since),
        eq(externalConnectors.organizationId, input.organizationId),
        eq(externalConnectors.projectId, input.projectId),
      ),
    )
    .orderBy(
      desc(privateAgentJobs.completedAt),
      desc(privateAgentJobs.createdAt),
    )
    .limit(25);

  if (completedJobs.length === 0) {
    return [];
  }

  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${input.incidentId}))`,
    );
    // The live connector search (collectPrivateAgentEvidence) takes the same lock before its own dedupe.
    const imported = [];

    for (const { job, connector } of completedJobs) {
      const sourceType = connectorSourceType(connector.type);
      if (!sourceType) {
        continue;
      }

      // Filter to the window first, so a group's count covers only lines inside it.
      const summaries = compactPrivateAgentLogs(
        parsePrivateAgentEvidenceSummaries(job.resultSummary, 25).filter(
          (item) =>
            item.observedAtDate >= input.window.since &&
            item.observedAtDate <= input.window.until,
        ),
      );
      for (const item of summaries) {
        const [existing] = await tx
          .select()
          .from(sreEvidenceItems)
          .where(
            and(
              eq(sreEvidenceItems.incidentId, input.incidentId),
              eq(sreEvidenceItems.citationResultHash, item.resultHash),
            ),
          )
          .limit(1);

        if (existing) {
          // A repeat run can group more lines under the same representative: keep the fresh count.
          const [refreshed] =
            existing.summary === item.summary
              ? [existing]
              : await tx
                  .update(sreEvidenceItems)
                  .set({ summary: item.summary, rawContentExcerpt: truncate(item.summary, 1800) })
                  .where(eq(sreEvidenceItems.id, existing.id))
                  .returning();
          imported.push(refreshed);
          continue;
        }

        const [created] = await tx
          .insert(sreEvidenceItems)
          .values({
            organizationId: input.organizationId,
            projectId: input.projectId,
            incidentId: input.incidentId,
            investigationRunId: input.investigationRunId,
            sourceType,
            sourceConnectorId: connector.id,
            sourceUri: item.sourceUri,
            title: privateAgentEvidenceTitle(connector.type, item.title),
            summary: item.summary,
            rawContentExcerpt: truncate(item.summary, 1800),
            evidenceType: item.evidenceType,
            severity: null,
            confidence: "0.8000",
            tags: {
              source: "private_agent_connector",
              connectorType: connector.type,
            },
            metadata: {
              privateAgentJobId: job.id,
              privateAgentId: job.privateAgentId,
              connectorEvidenceId: item.id,
              connectorName: connector.name,
              jobSpecHash: job.jobSpecHash,
              resultHash: item.resultHash,
              importedAt: new Date().toISOString(),
            },
            citationQuery: `private_agent_jobs.id = ${job.id}; evidence.id = ${item.id}`,
            citationResultHash: item.resultHash,
            observedAt: item.observedAtDate,
            createdAt: new Date(),
          })
          .returning();

        imported.push(created);
      }
    }

    return imported;
  });
}

export async function persistNativeEvidence(input: {
  organizationId: string;
  projectId: string;
  incidentId: string;
  userId: string | null;
  /** Run that owns newly created rows; null when no run exists. */
  investigationRunId?: string | null;
  /** Pass an already collected result to avoid collecting twice. */
  collection?: NativeEvidenceCollection;
  /** Stops before further inserts once aborted. */
  signal?: AbortSignal;
}): Promise<{
  collection: NativeEvidenceCollection | null;
  rows: (typeof sreEvidenceItems.$inferSelect)[];
  createdCount: number;
}> {
  const collection =
    input.collection ??
    (await collectNativeEvidence({
      organizationId: input.organizationId,
      projectId: input.projectId,
      incidentId: input.incidentId,
    }));
  if (!collection) return { collection: null, rows: [], createdCount: 0 };

  const rows: (typeof sreEvidenceItems.$inferSelect)[] = [];
  let createdCount = 0;
  if (collection.evidence.length === 0) return { collection, rows, createdCount };

  // No unique index backs the dedupe, so serialise writers per incident.
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`sre-evidence:${input.incidentId}`}))`,
    );
    for (const item of collection.evidence) {
      if (input.signal?.aborted) break;
      const [existing] = await tx
        .select()
        .from(sreEvidenceItems)
        .where(
          and(
            eq(sreEvidenceItems.incidentId, input.incidentId),
            eq(sreEvidenceItems.citationResultHash, item.citationResultHash),
          ),
        )
        .limit(1);

      if (existing) {
        rows.push(existing);
        continue;
      }

      const [created] = await tx
        .insert(sreEvidenceItems)
        .values({
          organizationId: input.organizationId,
          projectId: input.projectId,
          incidentId: input.incidentId,
          investigationRunId: input.investigationRunId ?? null,
          sourceType: "native",
          sourceUri: item.sourceUri,
          title: item.title,
          summary: item.summary,
          rawContentExcerpt: item.rawContentExcerpt,
          evidenceType: item.evidenceType,
          severity: item.severity,
          confidence: String(item.confidence),
          tags: item.tags,
          metadata: item.metadata,
          citationQuery: item.citationQuery,
          citationResultHash: item.citationResultHash,
          observedAt: item.observedAt,
          createdAt: new Date(),
        })
        .returning();

      rows.push(created);
      createdCount += 1;
    }
  });
  return { collection, rows, createdCount };
}

type BriefScope = { userId: string; organizationId: string; projectId: string; incidentId: string };

export type StartedSreEvidenceBrief = {
  success: true;
  run: typeof sreInvestigationRuns.$inferSelect;
  collection: NonNullable<Awaited<ReturnType<typeof collectNativeEvidence>>>;
  startedAt: number;
};

/** Collects the evidence and takes the incident's one active-run slot; the caller finishes with completeSreEvidenceBrief. */
export async function startSreEvidenceBrief(input: BriefScope): Promise<StartedSreEvidenceBrief | { success: false; error: string; conflict?: true }> {
  const startedAt = Date.now();

  const collection = await collectNativeEvidence({
    organizationId: input.organizationId,
    projectId: input.projectId,
    incidentId: input.incidentId,
  });

  if (!collection) {
    return { success: false, error: "Incident not found or access denied" };
  }

  const modelId = getActualModelName();
  // A brief whose process died keeps the one-active-run slot; release it before taking the slot.
  await failStaleSreInvestigationRunsForIncident(input);
  let run: typeof sreInvestigationRuns.$inferSelect | undefined;
  try {
    // Admitted through the same per-organization in-flight cap as every other run.
    [run] = await insertSreRun(db, {
      organizationId: input.organizationId,
      projectId: input.projectId,
      incidentId: input.incidentId,
      agentType: "sre_ai",
      status: "running",
      modelId,
      promptInput: {
        mode: "native_evidence_brief",
        evidenceWindow: {
          since: collection.window.since.toISOString(),
          until: collection.window.until.toISOString(),
          source: collection.window.source,
          confidence: collection.window.confidence,
        },
        candidateEvidenceCount: collection.evidence.length,
      },
      createdByUserId: input.userId,
      startedAt: new Date(),
      // From before the evidence was collected, so a reopen during collection still counts as after this run began.
      createdAt: runStart(collection.incident, new Date(startedAt)),
    });
  } catch (error) {
    if (error instanceof SreOrgConcurrencyError) return { success: false, error: error.message, conflict: true };
    if (isActiveIncidentRunConflict(error)) {
      return {
        success: false,
        conflict: true,
        error:
          "An evidence brief is already being generated for this incident. Try again when it finishes.",
      };
    }
    throw error;
  }
  if (!run) throw new Error("Evidence brief run was not created");
  return { success: true, run, collection, startedAt };
}

export async function completeSreEvidenceBrief(
  started: StartedSreEvidenceBrief,
  input: BriefScope & { generateBrief: EvidenceBriefGenerator },
): Promise<RunSreEvidenceBriefGenerationResult> {
  const { run, collection, startedAt } = started;
  try {
    const { rows: evidenceRows } = await persistNativeEvidence({
      organizationId: input.organizationId,
      projectId: input.projectId,
      incidentId: input.incidentId,
      userId: input.userId,
      investigationRunId: run.id,
      collection,
    });

    const connectorEvidenceRows =
      await importCompletedPrivateAgentConnectorEvidence({
        organizationId: input.organizationId,
        projectId: input.projectId,
        incidentId: input.incidentId,
        serviceId: collection.incident.primaryServiceId,
        investigationRunId: run.id,
        window: collection.window,
      });
    // Reuse incident evidence from both direct and Private Agent queries.
    // Keep the incident time window: historical evidence is not current proof.
    const storedEvidenceRows = await db
      .select()
      .from(sreEvidenceItems)
      .where(
        and(
          eq(sreEvidenceItems.organizationId, input.organizationId),
          eq(sreEvidenceItems.projectId, input.projectId),
          eq(sreEvidenceItems.incidentId, input.incidentId),
          gte(sreEvidenceItems.observedAt, collection.window.since),
          lte(sreEvidenceItems.observedAt, collection.window.until),
        ),
      )
      .orderBy(desc(sreEvidenceItems.observedAt))
      .limit(100);
    const briefEvidenceRows = selectBriefEvidence(Array.from(
      new Map(
        [...evidenceRows, ...connectorEvidenceRows, ...storedEvidenceRows].map(
          (item) => [item.id, item],
        ),
      ).values(),
    ));
    const connectorEvidenceCount = briefEvidenceRows.filter(
      (item) => item.sourceType !== "native",
    ).length;

    const brief = await input.generateBrief({
      incidentTitle: collection.incident.title,
      incidentSeverity: collection.incident.severity,
      userId: input.userId,
      organizationId: input.organizationId,
      // Rows stored by older versions can hold credentials from alert text or run errors: clean them before the AI provider sees them.
      evidence: briefEvidenceRows.map(redactStoredEvidence).map((item) => ({
        id: item.id,
        title: item.title,
        summary: item.summary,
        evidenceType: item.evidenceType,
        severity: item.severity,
        confidence: item.confidence,
        sourceUri: item.sourceUri,
        rawContentExcerpt: item.rawContentExcerpt,
        observedAt: item.observedAt,
      })),
    });

    await db.transaction(async (tx) => {
      const [completed] = await tx
        .update(sreInvestigationRuns)
        .set({
          status: "completed",
          modelId: brief.modelId,
          confidenceScore: brief.confidenceScore === null ? null : String(brief.confidenceScore),
          rootCauseHypothesis: brief.suspectedFailureDomain,
          agentStateSnapshot: {
            provider: brief.provider,
            summary: brief.summary,
            citedEvidenceIds: brief.citedEvidenceIds,
            evidenceCount: briefEvidenceRows.length,
            connectorEvidenceCount,
            evidenceWindow: {
              since: collection.window.since.toISOString(),
              until: collection.window.until.toISOString(),
            },
          },
          completedAt: new Date(),
          durationMs: Date.now() - startedAt,
        })
        .where(
          and(
            eq(sreInvestigationRuns.id, run.id),
            // A run the stale sweep already failed stays failed.
            eq(sreInvestigationRuns.status, "running"),
            eq(sreInvestigationRuns.organizationId, input.organizationId),
            eq(sreInvestigationRuns.projectId, input.projectId),
          ),
        )
        .returning({ id: sreInvestigationRuns.id });
      // The sweep failed this run while it was generating: roll back so no headline or timeline entry is written.
      if (!completed) throw new Error("Evidence brief run is no longer running");

      // Lock the incident in its own statement first: the guarded update below then takes a fresh snapshot, so an
      // investigation that committed while this waited is seen and its result is kept.
      const [locked] = await tx
        .select({ reopenedAt: sreIncidents.reopenedAt })
        .from(sreIncidents)
        .where(
          and(
            eq(sreIncidents.id, input.incidentId),
            eq(sreIncidents.organizationId, input.organizationId),
            eq(sreIncidents.projectId, input.projectId),
          ),
        )
        .for("update");

      // Reopened since this brief started: it describes the closed outage, so it changes nothing on the open one.
      const stale = locked?.reopenedAt?.getTime() !== collection.incident.reopenedAt?.getTime();

      // The incident keeps a one-paragraph headline (the full brief and its score stay on the run). Only an
      // investigation rates the incident, and a brief never replaces the conclusion of one. A run without a score published
      // none (plain text, or its step limit was reached). One started before the incident was reopened does not count: it
      // is about the closed outage.
      if (!stale) await tx
        .update(sreIncidents)
        .set({
          rootCauseSummary: reportHeadline(brief.summary, 2000),
          confidenceScore: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(sreIncidents.id, input.incidentId),
            eq(sreIncidents.organizationId, input.organizationId),
            eq(sreIncidents.projectId, input.projectId),
            sql`not exists (select 1 from ${sreInvestigationRuns} where ${sreInvestigationRuns.organizationId} = ${input.organizationId} and ${sreInvestigationRuns.projectId} = ${input.projectId} and ${sreInvestigationRuns.incidentId} = ${input.incidentId} and ${sreInvestigationRuns.agentType} = 'investigation' and ${sreInvestigationRuns.status} = 'completed' and ${sreInvestigationRuns.confidenceScore} is not null and (${sreIncidents.reopenedAt} is null or ${sreInvestigationRuns.createdAt} >= ${sreIncidents.reopenedAt}))`,
          ),
        );

      // Guarded: the incident may have been resolved while the brief was generating.
      const movedToInvestigating = stale ? [] : await tx
        .update(sreIncidents)
        .set({ status: "investigating" as const })
        .where(
          and(
            eq(sreIncidents.id, input.incidentId),
            eq(sreIncidents.organizationId, input.organizationId),
            eq(sreIncidents.projectId, input.projectId),
            eq(sreIncidents.status, "triggered"),
          ),
        )
        .returning({ id: sreIncidents.id });
      // The Activity feed must explain every status change.
      if (movedToInvestigating.length > 0) {
        await tx.insert(sreIncidentTimelineEvents).values({
          incidentId: input.incidentId,
          eventType: "state_change",
          eventData: {
            state: "incident_updated",
            previous: { status: "triggered" },
            current: { status: "investigating" },
            comment: "Status set to Investigating by the evidence brief",
          },
          actorType: "system",
          createdAt: new Date(),
        });
      }

      await tx.insert(sreIncidentTimelineEvents).values({
        incidentId: input.incidentId,
        eventType: "ai_finding",
        eventData: {
          type: "native_evidence_brief",
          summary: describeEvidenceBrief({
            suspectedFailureDomain: brief.suspectedFailureDomain,
            evidenceCount: briefEvidenceRows.length,
            confidenceScore: brief.confidenceScore,
          }),
          provider: brief.provider,
          suspectedFailureDomain: brief.suspectedFailureDomain,
          confidenceScore: brief.confidenceScore,
          citedEvidenceIds: brief.citedEvidenceIds,
          evidenceCount: briefEvidenceRows.length,
          connectorEvidenceCount,
          ...(stale ? { beforeReopen: true } : {}),
        },
        actorType: "agent",
        agentRunId: run.id,
        createdAt: new Date(),
      });
    });

    await logAuditEvent({
      userId: input.userId,
      organizationId: input.organizationId,
      action: "sre_native_evidence_brief_generated",
      resource: "sre_incident",
      resourceId: input.incidentId,
      metadata: {
        projectId: input.projectId,
        investigationRunId: run.id,
        evidenceCount: briefEvidenceRows.length,
        connectorEvidenceCount,
        provider: brief.provider,
      },
      success: true,
    });

    return {
      success: true,
      message:
        brief.provider === "ai"
          ? "Native evidence brief generated"
          : "Native evidence gathered with fallback brief",
      brief,
      evidenceCount: briefEvidenceRows.length,
      connectorEvidenceCount,
      investigationRunId: run.id,
    };
  } catch (error) {
    // Raw errors can embed provider or evidence detail; they stay in server logs.
    const errorMessage = "Evidence brief generation failed";
    orchestratorLogger.error(
      { err: error },
      "Failed to generate SRE evidence brief",
    );

    try {
      const [failedRun] = await db
        .update(sreInvestigationRuns)
        .set({
          status: "failed",
          agentStateSnapshot: {
            mode: "native_evidence_brief",
            error: truncate(errorMessage, 1000),
          },
          completedAt: new Date(),
          durationMs: Date.now() - startedAt,
        })
        .where(
          and(
            eq(sreInvestigationRuns.id, run.id),
            eq(sreInvestigationRuns.status, "running"),
            eq(sreInvestigationRuns.organizationId, input.organizationId),
            eq(sreInvestigationRuns.projectId, input.projectId),
          ),
        )
        .returning({ id: sreInvestigationRuns.id });
      // Already failed by the stale sweep (or finished): keep its record and write nothing more.
      if (!failedRun) return { success: false, error: "Failed to generate evidence brief" };

      await db.insert(sreIncidentTimelineEvents).values({
        incidentId: input.incidentId,
        eventType: "ai_finding",
        eventData: {
          type: "native_evidence_brief_failed",
          investigationRunId: run.id,
          error: truncate(errorMessage, 1000),
        },
        actorType: "agent",
        agentRunId: run.id,
        createdAt: new Date(),
      });

      await logAuditEvent({
        userId: input.userId,
        organizationId: input.organizationId,
        action: "sre_native_evidence_brief_generated",
        resource: "sre_incident",
        resourceId: input.incidentId,
        metadata: {
          projectId: input.projectId,
          investigationRunId: run.id,
          error: truncate(errorMessage, 1000),
        },
        success: false,
      });
    } catch (failureRecordError) {
      orchestratorLogger.error(
        { err: failureRecordError },
        "Failed to record SRE evidence brief failure",
      );
    }

    return { success: false, error: "Failed to generate evidence brief" };
  }
}

export async function runSreEvidenceBriefGeneration(input: BriefScope & { generateBrief: EvidenceBriefGenerator }): Promise<RunSreEvidenceBriefGenerationResult> {
  const started = await startSreEvidenceBrief(input);
  return started.success ? completeSreEvidenceBrief(started, input) : started;
}
