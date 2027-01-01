import { and, count, desc, eq, inArray, or, sql } from "drizzle-orm";

import {
  sreEvidenceItems,
  sreIncidents,
  sreInvestigationRecommendations,
  sreInvestigationRuns,
  sreInvestigationToolCalls,
  sreServices,
} from "@/db/schema";
import {
  buildSreInvestigationReportExport,
} from "@/lib/sre/investigation-report-export";
import { redactStoredEvidence } from "@/lib/sre/connectors/output-sanitizer";
import { readStoredHypotheses } from "@/sre/lib/investigation-output";
import { isUuid } from "@/lib/uuid";
import { db } from "@/utils/db";

/** Evidence ids a finished run cites: an investigation in its hypotheses, a brief in its snapshot. */
function citedEvidenceIds(run: { hypotheses: unknown; agentStateSnapshot: Record<string, unknown> | null }) {
  const brief = run.agentStateSnapshot?.citedEvidenceIds;
  return [
    ...readStoredHypotheses(run.hypotheses).flatMap((hypothesis) => hypothesis.evidenceIds),
    ...(Array.isArray(brief) ? brief : []),
  ].filter((id) => isUuid(id));
}

export async function getSreInvestigationReportExportForRun(input: {
  organizationId: string;
  projectId: string;
  investigationRunId: string;
}) {
  const rows = await db
    .select({
      id: sreInvestigationRuns.id,
      incidentId: sreInvestigationRuns.incidentId,
      incidentNumber: sreIncidents.incidentNumber,
      incidentTitle: sreIncidents.title,
      serviceName: sreServices.name,
      severity: sreIncidents.severity,
      incidentStatus: sreIncidents.status,
      agentType: sreInvestigationRuns.agentType,
      status: sreInvestigationRuns.status,
      modelId: sreInvestigationRuns.modelId,
      rootCauseHypothesis: sreInvestigationRuns.rootCauseHypothesis,
      confidenceScore: sreInvestigationRuns.confidenceScore,
      estimatedCostCents: sreInvestigationRuns.estimatedCostCents,
      durationMs: sreInvestigationRuns.durationMs,
      createdAt: sreInvestigationRuns.createdAt,
      completedAt: sreInvestigationRuns.completedAt,
      hypotheses: sreInvestigationRuns.hypotheses,
      agentStateSnapshot: sreInvestigationRuns.agentStateSnapshot,
    })
    .from(sreInvestigationRuns)
    .leftJoin(sreIncidents, eq(sreInvestigationRuns.incidentId, sreIncidents.id))
    .leftJoin(sreServices, eq(sreIncidents.primaryServiceId, sreServices.id))
    .where(
      and(
        eq(sreInvestigationRuns.id, input.investigationRunId),
        eq(sreInvestigationRuns.organizationId, input.organizationId),
        eq(sreInvestigationRuns.projectId, input.projectId)
      )
    )
    .limit(1);

  if (!rows[0]) {
    return null;
  }
  const { hypotheses, agentStateSnapshot, ...row } = rows[0];

  // An evidence row names only the run that stored it first. A later run of the incident reuses it, so the report also
  // takes what this run cites and what its searches returned.
  const cited = citedEvidenceIds({ hypotheses, agentStateSnapshot });
  const usedByRun = or(
    cited.length > 0 ? inArray(sreEvidenceItems.id, cited) : undefined,
    sql`${sreEvidenceItems.id} in (select ${sreInvestigationToolCalls.evidenceItemId} from ${sreInvestigationToolCalls} where ${sreInvestigationToolCalls.investigationRunId} = ${input.investigationRunId})`,
  );
  const reportEvidence = and(
    eq(sreEvidenceItems.organizationId, input.organizationId),
    eq(sreEvidenceItems.projectId, input.projectId),
    or(
      eq(sreEvidenceItems.investigationRunId, input.investigationRunId),
      row.incidentId ? and(eq(sreEvidenceItems.incidentId, row.incidentId), usedByRun) : undefined,
    ),
  );

  const [storedEvidence, toolCalls, recommendations, evidenceTotal, toolCallTotal, recommendationTotal] = await Promise.all([
    db
      .select({
        id: sreEvidenceItems.id,
        investigationRunId: sreEvidenceItems.investigationRunId,
        title: sreEvidenceItems.title,
        summary: sreEvidenceItems.summary,
        sourceType: sreEvidenceItems.sourceType,
        evidenceType: sreEvidenceItems.evidenceType,
        severity: sreEvidenceItems.severity,
        citationResultHash: sreEvidenceItems.citationResultHash,
        observedAt: sreEvidenceItems.observedAt,
        createdAt: sreEvidenceItems.createdAt,
      })
      .from(sreEvidenceItems)
      .where(reportEvidence)
      // Cited evidence first: the cap must not leave out what the conclusion rests on.
      .orderBy(...(cited.length > 0 ? [sql`${inArray(sreEvidenceItems.id, cited)} desc`] : []), desc(sreEvidenceItems.createdAt))
      .limit(50),
    db
      .select({
        id: sreInvestigationToolCalls.id,
        investigationRunId: sreInvestigationToolCalls.investigationRunId,
        connectorType: sreInvestigationToolCalls.connectorType,
        toolName: sreInvestigationToolCalls.toolName,
        status: sreInvestigationToolCalls.status,
        inputHash: sreInvestigationToolCalls.inputHash,
        outputHash: sreInvestigationToolCalls.outputHash,
        evidenceItemId: sreInvestigationToolCalls.evidenceItemId,
        durationMs: sreInvestigationToolCalls.durationMs,
        executedAt: sreInvestigationToolCalls.executedAt,
      })
      .from(sreInvestigationToolCalls)
      .where(eq(sreInvestigationToolCalls.investigationRunId, input.investigationRunId))
      .orderBy(desc(sreInvestigationToolCalls.executedAt))
      .limit(80),
    db
      .select({
        id: sreInvestigationRecommendations.id,
        investigationRunId: sreInvestigationRecommendations.investigationRunId,
        recommendationText: sreInvestigationRecommendations.recommendationText,
        stepCount: sreInvestigationRecommendations.stepCount,
        confidenceScore: sreInvestigationRecommendations.confidenceScore,
        applicationStatus: sreInvestigationRecommendations.applicationStatus,
        createdAt: sreInvestigationRecommendations.createdAt,
      })
      .from(sreInvestigationRecommendations)
      .innerJoin(sreInvestigationRuns, eq(sreInvestigationRecommendations.investigationRunId, sreInvestigationRuns.id))
      .where(
        and(
          eq(sreInvestigationRuns.organizationId, input.organizationId),
          eq(sreInvestigationRuns.projectId, input.projectId),
          eq(sreInvestigationRecommendations.investigationRunId, input.investigationRunId)
        )
      )
      .orderBy(desc(sreInvestigationRecommendations.createdAt))
      .limit(25),
    db
      .select({ total: count() })
      .from(sreEvidenceItems)
      .where(reportEvidence),
    db
      .select({ total: count() })
      .from(sreInvestigationToolCalls)
      .innerJoin(sreInvestigationRuns, eq(sreInvestigationToolCalls.investigationRunId, sreInvestigationRuns.id))
      .where(
        and(
          eq(sreInvestigationRuns.organizationId, input.organizationId),
          eq(sreInvestigationRuns.projectId, input.projectId),
          eq(sreInvestigationToolCalls.investigationRunId, input.investigationRunId),
        ),
      ),
    db
      .select({ total: count() })
      .from(sreInvestigationRecommendations)
      .innerJoin(sreInvestigationRuns, eq(sreInvestigationRecommendations.investigationRunId, sreInvestigationRuns.id))
      .where(
        and(
          eq(sreInvestigationRuns.organizationId, input.organizationId),
          eq(sreInvestigationRuns.projectId, input.projectId),
          eq(sreInvestigationRecommendations.investigationRunId, input.investigationRunId),
        ),
      ),
  ]);

  const evidence = storedEvidence.map(redactStoredEvidence);
  const totals = {
    evidence: evidenceTotal[0]?.total ?? 0,
    toolCalls: toolCallTotal[0]?.total ?? 0,
    recommendations: recommendationTotal[0]?.total ?? 0,
  };

  const reportExport = buildSreInvestigationReportExport({
    item: {
      ...row,
      evidenceCount: totals.evidence,
      toolCallCount: totals.toolCalls,
      recommendationCount: totals.recommendations,
    },
    evidence,
    toolCalls,
    recommendations,
    totals,
  });

  return { row, evidence, toolCalls, recommendations, reportExport };
}
