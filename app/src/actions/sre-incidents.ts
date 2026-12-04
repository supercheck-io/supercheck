"use server";

import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { createHash } from "crypto";
import { revalidatePath } from "next/cache";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { isActionableAlertForIncident } from "@/lib/alert-escalation";
import type { SrePostmortem } from "@/db/schema";
import { z } from "zod";
import { supportedLiveConnectorTypes } from "@/sre/tools/connector-tools";

import {
  alertHistory,
  externalConnectors,
  incidents as statusPageIncidents,
  statusPages,
  jobs,
  monitors,
  sreAlertEvents,
  sreIncidentAlerts,
  sreIncidents,
  sreIncidentTimelineEvents,
  sreEvidenceItems,
  sreInvestigationRuns,
  sreInvestigationReports,
  sreInvestigationToolCalls,
  sreServiceDependencies,
  sreServiceResources,
  sreServices,
  user,
} from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { alertIncidentTitle } from "@/lib/sre/alert-labels";
import { alertSeverity } from "@/lib/sre/alert-severity";
import { createLogger } from "@/lib/logger/index";
import {
  ALERT_CORRELATION_LIMITS,
  selectAlertCorrelationMatch,
} from "@/lib/sre/alert-correlation";
import { requireProjectContext } from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";
import {
  listSreConversations,
  listSreMessages,
} from "@/sre/lib/session-store";
import {
  maybeRunAutomaticSreTriage,
  type AutomaticSreTriageResult,
} from "@/sre/lib/triage-automation";
import {
  isSreAlertCorrelationEnabled,
  isSreInvestigationAgentEnabled,
} from "@/sre/lib/feature-gates";
import {
  announceSystemTransition,
  findOpenIncidentForSource,
  getDefaultAssigneeId,
  getSourceRecoveredAt,
  noteFailureReturned,
  recordRepeatAlert,
  INCIDENT_REOPEN_WINDOW_MS,
  RECOVERABLE_ALERT_TYPES,
  reopenRecentlyAutoResolved,
} from "@/lib/sre/incident-lifecycle";
import { linkedAlertFields } from "@/lib/sre/incident-alert-snapshot";
import { notifyIncidentEvent } from "@/lib/sre/incident-notifier";
import { checkSreIncidentUpdateRateLimit } from "@/lib/sre/sre-rate-limiter";
import { isWatchingIncident, watchIncident } from "@/lib/sre/incident-watchers";
import { maybeAutoInvestigateOnOpen } from "@/sre/lib/auto-investigate";
import { lapsedWriteBlock } from "@/lib/sre/lapsed-org-gate";
import { createManualIncident, type ManualIncidentInput } from "@/lib/sre/manual-incident";
import { listIncidentResources, type IncidentResourceView } from "@/lib/sre/incident-resources";
import { listMyFeedbackForRun, type MyFeedback } from "@/lib/sre/investigation-feedback";
import { readStoredHypotheses, type SreInvestigationHypothesis } from "@/sre/lib/investigation-output";
import { readStoredSteps, type SreInvestigationStep } from "@/sre/lib/investigation-trace";
import { db } from "@/utils/db";
import { failStaleSreInvestigationRunsForIncident } from "@/sre/lib/stale-run-recovery";

import { permissionDeniedResult } from "@/lib/deletion/org-state";
const logger = createLogger({ module: "sre-incidents" }) as {
  error: (data: unknown, message?: string) => void;
  warn: (data: unknown, message?: string) => void;
};

const createIncidentFromAlertSchema = z.object({
  alertHistoryId: z.string().uuid(),
});


const updateIncidentSchema = z.object({
  id: z.string().uuid(),
  title: z
    .string()
    .trim()
    .min(1, "Incident title is required")
    .max(500, "Incident title is too long"),
  severity: z.enum(["sev1", "sev2", "sev3", "sev4"]),
  status: z.enum([
    "triggered",
    "investigating",
    "identified",
    "recommendations_ready",
    "user_applying_fix",
    "verifying",
    "resolved",
  ]).optional(),
  primaryServiceId: z.string().uuid().nullable(),
  // What the editor loaded; a save from a stale tab is refused instead of overwriting another edit.
  expected: z
    .object({
      title: z.string(),
      severity: z.enum(["sev1", "sev2", "sev3", "sev4"]),
      primaryServiceId: z.string().uuid().nullable(),
    })
    .optional(),
});

type SreSeverity = "sev1" | "sev2" | "sev3" | "sev4";
type SreAlertStatus = "firing" | "resolved";
type SreAlertSourceType = "monitor" | "job";
type SreInvestigationStatus =
  | "running"
  | "completed"
  | "failed"
  | "aborted"
  | "timed_out";


/** sev1 is the most urgent; a higher number is lower urgency. */
function severityLowered(from: string | null | undefined, to: string) {
  const rank = (severity: string | null | undefined) => Number(String(severity).replace("sev", ""));
  return rank(to) > rank(from);
}

export type CreateSreIncidentFromAlertResult =
  | {
      success: true;
      incident: {
        id: string;
        incidentNumber: number;
        title: string;
      };
      triage?: AutomaticSreTriageResult;
      existing: boolean;
      message: string;
    }
  | { success: false; error: string };

export type CreateManualSreIncidentResult =
  | {
      success: true;
      incident: {
        id: string;
        incidentNumber: number;
        title: string;
      };
      warning?: "status_page_failed";
      message: string;
    }
  | { success: false; error: string; fieldErrors?: Record<string, string[]> };

export type UpdateSreIncidentResult =
  | {
      success: true;
      /** False when the edit matched the stored incident and nothing was written. */
      changed?: boolean;
      incident: {
        id: string;
        incidentNumber: number;
        title: string;
      };
      message: string;
    }
  | { success: false; error: string; fieldErrors?: Record<string, string[]>; stale?: true };

export type SreIncidentListItem = {
  id: string;
  incidentNumber: number;
  title: string;
  severity: SreSeverity;
  status:
    | "triggered"
    | "investigating"
    | "identified"
    | "recommendations_ready"
    | "user_applying_fix"
    | "verifying"
    | "resolved";
  primaryServiceId: string | null;
  primaryServiceName: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  assigneeImage: string | null;
  acknowledgedAt: Date | null;
  alertCount: number;
  lastAlertAt: Date | null;
  evidenceCount: number;
  investigationCount: number;
  latestInvestigationStatus: SreInvestigationStatus | null;
  latestInvestigationCompletedAt: Date | null;
  latestInvestigationCreatedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  resolvedAt: Date | null;
};

export type SreIncidentChatHistory = {
  conversationId: string;
  title: string | null;
  updatedAt: Date;
  messages: Array<{
    id: string;
    role: "user" | "assistant";
    content: string;
    modelId: string | null;
    interrupted?: boolean;
  }>;
};

export type SreIncidentDetail = {
  /** Whether the current user watches this incident. */
  watching?: boolean;
  /** Set when the source's checks passed again after the incident opened and no failure has returned since. */
  recoveredAt?: string | null;
  /** Public incidents linked to this incident, one per status page, oldest first. */
  publicIncidents?: Array<{ id: string; statusPageId: string; statusPageName: string; status: string; deliverNotifications: boolean }>;
  /** Services and monitors a person listed as affected (deleted ones left out). */
  affectedResources?: IncidentResourceView[];
  incident: SreIncidentListItem & {
    rootCauseSummary: string | null;
    confidenceScore: string | null;
    resolutionSummary: string | null;
    mitigatedAt: Date | null;
    acknowledgedByName: string | null;
    commanderUserId: string | null;
    commanderName: string | null;
    commanderImage: string | null;
    postmortem: SrePostmortem | null;
  };
  linkedAlerts: Array<{
    id: string;
    title: string;
    severity: SreSeverity;
    status: string;
    role: string;
    firedAt: Date;
  }>;
  currentUserId: string;
  /** The automatic triage finding, shown when no full investigation exists yet. */
  triageSummary?: string | null;
  latestBrief: {
    id: string;
    modelId: string;
    status: "running" | "completed" | "failed" | "aborted" | "timed_out";
    rootCauseHypothesis: string | null;
    confidenceScore: string | null;
    agentStateSnapshot: Record<string, unknown> | null;
    completedAt: Date | null;
    createdAt: Date;
  } | null;
  latestInvestigation: {
    id: string;
    modelId: string;
    status: "running" | "completed" | "failed" | "aborted" | "timed_out";
    summary: string | null;
    completedAt: Date | null;
    createdAt: Date;
    /** Null when the run predates structured output or the model output failed validation. */
    structured: {
      outcome: "identified" | "inconclusive";
      confidence: number;
      conclusion: string;
      nextChecks: string[];
      topEvidenceIds: string[];
      downgraded: boolean;
    } | null;
    hypotheses: SreInvestigationHypothesis[];
    steps: SreInvestigationStep[];
    myFeedback: MyFeedback[];
  } | null;
  latestReportSnapshot: {
    id: string;
    title: string | null;
    createdAt: Date;
    reportHash: string;
    investigationRunId: string;
  } | null;
  evidence: Array<{
    id: string;
    /** Where the evidence came from: "native" or a connector type such as "loki". */
    sourceType: string;
    title: string;
    summary: string | null;
    sourceUri: string;
    evidenceType: string;
    severity: string | null;
    confidence: string | null;
    rawContentExcerpt: string | null;
    citationQuery: string | null;
    observedAt: Date | null;
    createdAt: Date;
  }>;
  chatHistory: SreIncidentChatHistory | null;
  chatHistories: SreIncidentChatHistory[];
  toolMetrics: {
    total: number;
    errors: number;
    averageDurationMs: number;
  };
  permissions: {
    canUpdate: boolean;
    canInvestigate: boolean;
    canUseLiveConnectors: boolean;
    /** May publish an incident note to the linked status page incident. */
    canPostToStatusPage?: boolean;
  };
  capabilities: {
    investigationEnabled: boolean;
    /** The project has at least one validated connector, so live sources are worth defaulting on. */
    hasValidConnector: boolean;
  };
};

export type SreIncidentAnalytics = {
  windowDays: number;
  summary: {
    created: number;
    resolved: number;
    resolutionRate: number;
    averageResolutionMinutes: number | null;
  };
  daily: Array<{
    date: string;
    created: number;
    resolved: number;
  }>;
  severities: Array<{ severity: SreSeverity; count: number }>;
  topServices: Array<{
    serviceId: string | null;
    serviceName: string;
    count: number;
  }>;
};

function readStructuredSnapshot(
  snapshot: Record<string, unknown> | null,
): NonNullable<SreIncidentDetail["latestInvestigation"]>["structured"] {
  const value = snapshot?.structured;
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    (record.outcome !== "identified" && record.outcome !== "inconclusive") ||
    typeof record.confidence !== "number" ||
    typeof record.conclusion !== "string"
  ) {
    return null;
  }
  const strings = (input: unknown) =>
    Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : [];
  return {
    outcome: record.outcome,
    confidence: record.confidence,
    conclusion: record.conclusion,
    nextChecks: strings(record.nextChecks),
    topEvidenceIds: strings(record.topEvidenceIds),
    downgraded: record.downgraded === true,
  };
}


export async function getSreIncidentAnalytics(): Promise<
  | { success: true; analytics: SreIncidentAnalytics }
  | { success: false; error: string; analytics: null }
> {
  try {
    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canView = checkPermissionWithContext("sre_incident", "view", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });
    if (!canView) {
      return {
        success: false,
        error: "Insufficient permissions to view incident analytics",
        analytics: null,
      };
    }

    const windowDays = 30;
    const now = new Date();
    const windowStart = new Date(now);
    windowStart.setUTCHours(0, 0, 0, 0);
    windowStart.setUTCDate(windowStart.getUTCDate() - (windowDays - 1));
    const scope = and(
      eq(sreIncidents.organizationId, organizationId),
      eq(sreIncidents.projectId, project.id),
    );

    const [summaryRows, createdRows, resolvedRows, severityRows, serviceRows] =
      await Promise.all([
        db
          .select({
            created: sql<number>`count(${sreIncidents.id})::int`,
            resolved: sql<number>`count(${sreIncidents.id}) filter (where ${sreIncidents.resolvedAt} is not null)::int`,
            averageResolutionMinutes: sql<
              number | null
            >`avg(extract(epoch from (${sreIncidents.resolvedAt} - ${sreIncidents.createdAt})) / 60) filter (where ${sreIncidents.resolvedAt} is not null)`,
          })
          .from(sreIncidents)
          .where(and(scope, gte(sreIncidents.createdAt, windowStart))),
        db
          .select({
            date: sql<string>`to_char(date_trunc('day', ${sreIncidents.createdAt}), 'YYYY-MM-DD')`,
            count: sql<number>`count(${sreIncidents.id})::int`,
          })
          .from(sreIncidents)
          .where(and(scope, gte(sreIncidents.createdAt, windowStart)))
          .groupBy(sql`date_trunc('day', ${sreIncidents.createdAt})`),
        db
          .select({
            date: sql<string>`to_char(date_trunc('day', ${sreIncidents.resolvedAt}), 'YYYY-MM-DD')`,
            count: sql<number>`count(${sreIncidents.id})::int`,
          })
          .from(sreIncidents)
          .where(
            and(
              scope,
              isNotNull(sreIncidents.resolvedAt),
              gte(sreIncidents.resolvedAt, windowStart),
            ),
          )
          .groupBy(sql`date_trunc('day', ${sreIncidents.resolvedAt})`),
        db
          .select({
            severity: sreIncidents.severity,
            count: sql<number>`count(${sreIncidents.id})::int`,
          })
          .from(sreIncidents)
          .where(and(scope, gte(sreIncidents.createdAt, windowStart)))
          .groupBy(sreIncidents.severity),
        db
          .select({
            serviceId: sreIncidents.primaryServiceId,
            serviceName: sql<string>`coalesce(${sreServices.name}, 'Unmapped')`,
            count: sql<number>`count(${sreIncidents.id})::int`,
          })
          .from(sreIncidents)
          .leftJoin(
            sreServices,
            eq(sreIncidents.primaryServiceId, sreServices.id),
          )
          .where(and(scope, gte(sreIncidents.createdAt, windowStart)))
          .groupBy(sreIncidents.primaryServiceId, sreServices.name)
          .orderBy(desc(sql`count(${sreIncidents.id})`))
          .limit(5),
      ]);

    const createdByDate = new Map(
      createdRows.map((row) => [row.date, row.count]),
    );
    const resolvedByDate = new Map(
      resolvedRows.map((row) => [row.date, row.count]),
    );
    const daily = Array.from({ length: windowDays }, (_, index) => {
      const date = new Date(windowStart);
      date.setUTCDate(date.getUTCDate() + index);
      const key = date.toISOString().slice(0, 10);
      return {
        date: key,
        created: createdByDate.get(key) ?? 0,
        resolved: resolvedByDate.get(key) ?? 0,
      };
    });
    const summary = summaryRows[0] ?? {
      created: 0,
      resolved: 0,
      averageResolutionMinutes: null,
    };

    return {
      success: true,
      analytics: {
        windowDays,
        summary: {
          created: summary.created,
          resolved: summary.resolved,
          resolutionRate:
            summary.created > 0
              ? Math.round((summary.resolved / summary.created) * 100)
              : 0,
          averageResolutionMinutes:
            summary.averageResolutionMinutes === null
              ? null
              : Math.round(Number(summary.averageResolutionMinutes)),
        },
        daily,
        severities: severityRows,
        topServices: serviceRows,
      },
    };
  } catch (error) {
    logger.error({ error }, "Error fetching SRE incident analytics");
    return {
      success: false,
      error: "Failed to fetch incident analytics",
      analytics: null,
    };
  }
}

function deriveAlertStatus(type: string): SreAlertStatus {
  const normalizedType = type.toLowerCase();
  return normalizedType.includes("recovery") ||
    normalizedType.includes("success")
    ? "resolved"
    : "firing";
}

function sha256(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function truncate(value: string, maxLength: number) {
  return value.length > maxLength
    ? `${value.slice(0, maxLength - 3)}...`
    : value;
}

function formatValidationErrors(error: z.ZodError) {
  const flattened = error.flatten().fieldErrors;
  return Object.fromEntries(
    Object.entries(flattened).filter(
      ([, errors]) => Array.isArray(errors) && errors.length > 0,
    ),
  ) as Record<string, string[]>;
}

async function getConversationHistory(input: {
  organizationId: string;
  projectId: string;
  userId: string;
  conversationId: string;
  title: string | null;
  updatedAt: Date;
}): Promise<SreIncidentChatHistory> {
  const messages = await listSreMessages({
    organizationId: input.organizationId,
    projectId: input.projectId,
    userId: input.userId,
    conversationId: input.conversationId,
  });

  return {
    conversationId: input.conversationId,
    title: input.title,
    updatedAt: input.updatedAt,
    messages: messages.flatMap((message) => {
      if (
        (message.role !== "user" && message.role !== "assistant") ||
        !message.content
      ) {
        return [];
      }

      return [
        {
          id: message.id,
          role: message.role,
          content: message.content,
          modelId: message.modelId,
          interrupted: message.attachments?.some((item) => item.type === "interrupted") || undefined,
        },
      ];
    }),
  };
}

const SRE_INCIDENT_LIST_LIMIT = 500;

export async function getSreIncidents(
  options: { scope?: "active" | "all" } = {},
): Promise<
  | {
      success: true;
      incidents: SreIncidentListItem[];
      currentUserId: string;
      truncated: boolean;
      /** False only for a project with no incidents at all, resolved or not. */
      hasIncidents: boolean;
    }
  | { success: false; error: string; incidents: [] }
> {
  const scope = options.scope ?? "all";
  try {
    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canView = checkPermissionWithContext("sre_incident", "view", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });

    if (!canView) {
      return {
        success: false,
        error: "Insufficient permissions to view SRE incidents",
        incidents: [],
      };
    }

    const assignee = alias(user, "assignee");
    const allRows = await db
      .select({
        id: sreIncidents.id,
        incidentNumber: sreIncidents.incidentNumber,
        title: sreIncidents.title,
        severity: sreIncidents.severity,
        status: sreIncidents.status,
        primaryServiceId: sreIncidents.primaryServiceId,
        primaryServiceName: sreServices.name,
        assigneeUserId: sreIncidents.assigneeUserId,
        assigneeName: assignee.name,
        assigneeImage: assignee.image,
        acknowledgedAt: sreIncidents.acknowledgedAt,
        createdAt: sreIncidents.createdAt,
        updatedAt: sreIncidents.updatedAt,
        resolvedAt: sreIncidents.resolvedAt,
        alertCount: sreIncidents.alertCount,
        lastAlertAt: sreIncidents.lastAlertAt,
      })
      .from(sreIncidents)
      .leftJoin(sreServices, eq(sreIncidents.primaryServiceId, sreServices.id))
      .leftJoin(assignee, eq(assignee.id, sreIncidents.assigneeUserId))
      .where(
        and(
          eq(sreIncidents.organizationId, organizationId),
          eq(sreIncidents.projectId, project.id),
          scope === "active" ? ne(sreIncidents.status, "resolved") : undefined,
        ),
      )
      .groupBy(
        sreIncidents.id,
        sreIncidents.incidentNumber,
        sreIncidents.title,
        sreIncidents.severity,
        sreIncidents.status,
        sreIncidents.primaryServiceId,
        sreServices.name,
        sreIncidents.assigneeUserId,
        assignee.name,
        assignee.image,
        sreIncidents.acknowledgedAt,
        sreIncidents.createdAt,
        sreIncidents.updatedAt,
        sreIncidents.resolvedAt,
      )
      .orderBy(desc(sreIncidents.updatedAt), desc(sreIncidents.id))
      // One extra row tells us the list was cut off.
      .limit(SRE_INCIDENT_LIST_LIMIT + 1);

    const truncated = allRows.length > SRE_INCIDENT_LIST_LIMIT;
    const rows = allRows.slice(0, SRE_INCIDENT_LIST_LIMIT);
    const incidentIds = rows.map((row) => row.id);

    if (incidentIds.length === 0) {
      // Active scope hides resolved rows, so an empty list may still be a used project.
      const [any] =
        scope === "active"
          ? await db
              .select({ id: sreIncidents.id })
              .from(sreIncidents)
              .where(
                and(
                  eq(sreIncidents.organizationId, organizationId),
                  eq(sreIncidents.projectId, project.id),
                ),
              )
              .limit(1)
          : [];
      return {
        success: true,
        incidents: [],
        currentUserId: userId,
        truncated: false,
        hasIncidents: Boolean(any),
      };
    }

    const [evidenceCounts, investigationCounts, investigationRows] =
      await Promise.all([
        db
          .select({
            incidentId: sreEvidenceItems.incidentId,
            count: sql<number>`count(${sreEvidenceItems.id})::int`,
          })
          .from(sreEvidenceItems)
          .where(
            and(
              eq(sreEvidenceItems.organizationId, organizationId),
              eq(sreEvidenceItems.projectId, project.id),
              inArray(sreEvidenceItems.incidentId, incidentIds),
            ),
          )
          .groupBy(sreEvidenceItems.incidentId),
        db
          .select({
            incidentId: sreInvestigationRuns.incidentId,
            count: sql<number>`count(${sreInvestigationRuns.id})::int`,
          })
          .from(sreInvestigationRuns)
          .where(
            and(
              eq(sreInvestigationRuns.organizationId, organizationId),
              eq(sreInvestigationRuns.projectId, project.id),
              inArray(sreInvestigationRuns.incidentId, incidentIds),
            ),
          )
          .groupBy(sreInvestigationRuns.incidentId),
        db
          .select({
            incidentId: sreInvestigationRuns.incidentId,
            status: sreInvestigationRuns.status,
            completedAt: sreInvestigationRuns.completedAt,
            createdAt: sreInvestigationRuns.createdAt,
          })
          .from(sreInvestigationRuns)
          .where(
            and(
              eq(sreInvestigationRuns.organizationId, organizationId),
              eq(sreInvestigationRuns.projectId, project.id),
              inArray(sreInvestigationRuns.incidentId, incidentIds),
            ),
          )
          .orderBy(desc(sreInvestigationRuns.createdAt)),
      ]);

    const evidenceCountByIncidentId = new Map(
      evidenceCounts.flatMap((row) =>
        row.incidentId ? [[row.incidentId, row.count] as const] : [],
      ),
    );
    const investigationCountByIncidentId = new Map(
      investigationCounts.flatMap((row) =>
        row.incidentId ? [[row.incidentId, row.count] as const] : [],
      ),
    );
    const latestInvestigationByIncidentId = new Map<
      string,
      {
        status: SreInvestigationStatus;
        completedAt: Date | null;
        createdAt: Date;
      }
    >();

    for (const investigation of investigationRows) {
      if (
        investigation.incidentId &&
        !latestInvestigationByIncidentId.has(investigation.incidentId)
      ) {
        latestInvestigationByIncidentId.set(investigation.incidentId, {
          status: investigation.status,
          completedAt: investigation.completedAt,
          createdAt: investigation.createdAt,
        });
      }
    }

    return {
      success: true,
      currentUserId: userId,
      truncated,
      hasIncidents: true,
      incidents: rows.map((row) => {
        const latestInvestigation = latestInvestigationByIncidentId.get(row.id);

        return {
          ...row,
          evidenceCount: evidenceCountByIncidentId.get(row.id) ?? 0,
          investigationCount: investigationCountByIncidentId.get(row.id) ?? 0,
          latestInvestigationStatus: latestInvestigation?.status ?? null,
          latestInvestigationCompletedAt:
            latestInvestigation?.completedAt ?? null,
          latestInvestigationCreatedAt: latestInvestigation?.createdAt ?? null,
        };
      }),
    };
  } catch (error) {
    logger.error({ error }, "Error fetching SRE incidents");
    return {
      success: false,
      error: "Failed to fetch SRE incidents",
      incidents: [],
    };
  }
}

export async function getSreIncidentDetails(
  incidentId: string,
): Promise<
  | { success: true; detail: SreIncidentDetail }
  | { success: false; error: string; detail: null }
> {
  if (!isUuid(incidentId)) {
    return { success: false, error: "Incident not found or access denied", detail: null };
  }
  try {
    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canView = checkPermissionWithContext("sre_incident", "view", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });
    const canUpdate = checkPermissionWithContext("sre_incident", "update", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });
    const canInvestigate =
      checkPermissionWithContext("sre_incident", "investigate", {
        userId,
        organizationId,
        orgPendingDeletion,
        project,
      }) &&
      checkPermissionWithContext("sre_investigation", "investigate", {
        userId,
        organizationId,
        orgPendingDeletion,
        project,
      });
    const canUseLiveConnectors =
      canInvestigate &&
      checkPermissionWithContext("sre_connector", "investigate", {
        userId,
        organizationId,
        orgPendingDeletion,
        project,
      });

    const canPostToStatusPage = checkPermissionWithContext("status_page", "update", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });

    if (!canView) {
      return {
        success: false,
        error: "Insufficient permissions to view SRE incidents",
        detail: null,
      };
    }

    const assignee = alias(user, "assignee");
    const acker = alias(user, "acker");
    const commander = alias(user, "commander");
    const [incident] = await db
      .select({
        id: sreIncidents.id,
        incidentNumber: sreIncidents.incidentNumber,
        title: sreIncidents.title,
        severity: sreIncidents.severity,
        status: sreIncidents.status,
        statusPageIncidentId: sreIncidents.statusPageIncidentId,
        primaryServiceId: sreIncidents.primaryServiceId,
        primaryServiceName: sreServices.name,
        assigneeUserId: sreIncidents.assigneeUserId,
        assigneeName: assignee.name,
        assigneeImage: assignee.image,
        acknowledgedAt: sreIncidents.acknowledgedAt,
        acknowledgedByName: acker.name,
        commanderUserId: sreIncidents.commanderUserId,
        commanderName: commander.name,
        commanderImage: commander.image,
        mitigatedAt: sreIncidents.mitigatedAt,
        resolutionSummary: sreIncidents.resolutionSummary,
        createdAt: sreIncidents.createdAt,
        updatedAt: sreIncidents.updatedAt,
        resolvedAt: sreIncidents.resolvedAt,
        rootCauseSummary: sreIncidents.rootCauseSummary,
        confidenceScore: sreIncidents.confidenceScore,
        postmortem: sreIncidents.postmortem,
        alertCount: sreIncidents.alertCount,
        lastAlertAt: sreIncidents.lastAlertAt,
      })
      .from(sreIncidents)
      .leftJoin(sreServices, eq(sreIncidents.primaryServiceId, sreServices.id))
      .leftJoin(assignee, eq(assignee.id, sreIncidents.assigneeUserId))
      .leftJoin(acker, eq(acker.id, sreIncidents.acknowledgedByUserId))
      .leftJoin(commander, eq(commander.id, sreIncidents.commanderUserId))
      .where(
        and(
          eq(sreIncidents.id, incidentId),
          eq(sreIncidents.organizationId, organizationId),
          eq(sreIncidents.projectId, project.id),
        ),
      )
      .groupBy(
        sreIncidents.id,
        sreIncidents.incidentNumber,
        sreIncidents.title,
        sreIncidents.severity,
        sreIncidents.status,
        sreIncidents.primaryServiceId,
        sreServices.name,
        sreIncidents.createdAt,
        sreIncidents.updatedAt,
        sreIncidents.resolvedAt,
        sreIncidents.rootCauseSummary,
        sreIncidents.confidenceScore,
        sreIncidents.assigneeUserId,
        assignee.name,
        assignee.image,
        sreIncidents.acknowledgedAt,
        acker.name,
        sreIncidents.commanderUserId,
        commander.name,
        commander.image,
        sreIncidents.mitigatedAt,
        sreIncidents.resolutionSummary,
      )
      .limit(1);

    if (!incident) {
      return {
        success: false,
        error: "Incident not found or access denied",
        detail: null,
      };
    }

    // A run whose process died stays "running" and would lock the Investigate button; release it on read.
    await failStaleSreInvestigationRunsForIncident({ organizationId, projectId: project.id, incidentId }).catch(() => undefined);

    const [latestBrief] = await db
      .select({
        id: sreInvestigationRuns.id,
        modelId: sreInvestigationRuns.modelId,
        status: sreInvestigationRuns.status,
        rootCauseHypothesis: sreInvestigationRuns.rootCauseHypothesis,
        confidenceScore: sreInvestigationRuns.confidenceScore,
        agentStateSnapshot: sreInvestigationRuns.agentStateSnapshot,
        completedAt: sreInvestigationRuns.completedAt,
        createdAt: sreInvestigationRuns.createdAt,
      })
      .from(sreInvestigationRuns)
      .where(
        and(
          eq(sreInvestigationRuns.incidentId, incidentId),
          eq(sreInvestigationRuns.organizationId, organizationId),
          eq(sreInvestigationRuns.projectId, project.id),
          eq(sreInvestigationRuns.agentType, "sre_ai"),
        ),
      )
      .orderBy(desc(sreInvestigationRuns.createdAt))
      .limit(1);

    const [latestInvestigation] = await db
      .select({
        id: sreInvestigationRuns.id,
        modelId: sreInvestigationRuns.modelId,
        status: sreInvestigationRuns.status,
        rootCauseHypothesis: sreInvestigationRuns.rootCauseHypothesis,
        agentStateSnapshot: sreInvestigationRuns.agentStateSnapshot,
        hypotheses: sreInvestigationRuns.hypotheses,
        steps: sreInvestigationRuns.steps,
        completedAt: sreInvestigationRuns.completedAt,
        createdAt: sreInvestigationRuns.createdAt,
      })
      .from(sreInvestigationRuns)
      .where(
        and(
          eq(sreInvestigationRuns.incidentId, incidentId),
          eq(sreInvestigationRuns.organizationId, organizationId),
          eq(sreInvestigationRuns.projectId, project.id),
          eq(sreInvestigationRuns.agentType, "investigation"),
        ),
      )
      .orderBy(desc(sreInvestigationRuns.createdAt))
      .limit(1);

    const [triageRun] = latestInvestigation
      ? []
      : await db
          .select({
            rootCauseHypothesis: sreInvestigationRuns.rootCauseHypothesis,
            agentStateSnapshot: sreInvestigationRuns.agentStateSnapshot,
          })
          .from(sreIncidents)
          .innerJoin(sreInvestigationRuns, eq(sreInvestigationRuns.id, sreIncidents.triageInvestigationRunId))
          .where(
            and(
              eq(sreIncidents.id, incidentId),
              eq(sreIncidents.organizationId, organizationId),
              eq(sreIncidents.projectId, project.id),
              eq(sreInvestigationRuns.status, "completed"),
            ),
          )
          .limit(1);
    const triageSummary =
      typeof triageRun?.agentStateSnapshot?.summary === "string"
        ? triageRun.agentStateSnapshot.summary
        : (triageRun?.rootCauseHypothesis ?? null);

    const myFeedback = latestInvestigation
      ? await listMyFeedbackForRun({ userId, organizationId, projectId: project.id }, latestInvestigation.id)
      : ([] as MyFeedback[]);

    const latestReportSnapshot = latestInvestigation
      ? await db.query.sreInvestigationReports.findFirst({
          where: and(
            eq(sreInvestigationReports.organizationId, organizationId),
            eq(sreInvestigationReports.projectId, project.id),
            eq(
              sreInvestigationReports.investigationRunId,
              latestInvestigation.id,
            ),
            eq(sreInvestigationReports.status, "active"),
          ),
          columns: {
            id: true,
            title: true,
            createdAt: true,
            reportHash: true,
            investigationRunId: true,
          },
          orderBy: desc(sreInvestigationReports.createdAt),
        })
      : null;

    const [evidence, investigationCountRow, toolMetricsRow, validConnectorRow] = await Promise.all(
      [
        db
          .select({
            id: sreEvidenceItems.id,
            sourceType: sreEvidenceItems.sourceType,
            title: sreEvidenceItems.title,
            summary: sreEvidenceItems.summary,
            sourceUri: sreEvidenceItems.sourceUri,
            evidenceType: sreEvidenceItems.evidenceType,
            severity: sreEvidenceItems.severity,
            confidence: sreEvidenceItems.confidence,
            rawContentExcerpt: sreEvidenceItems.rawContentExcerpt,
            citationQuery: sreEvidenceItems.citationQuery,
            observedAt: sreEvidenceItems.observedAt,
            createdAt: sreEvidenceItems.createdAt,
          })
          .from(sreEvidenceItems)
          .where(
            and(
              eq(sreEvidenceItems.incidentId, incidentId),
              eq(sreEvidenceItems.organizationId, organizationId),
              eq(sreEvidenceItems.projectId, project.id),
            ),
          )
          .orderBy(
            desc(sreEvidenceItems.observedAt),
            desc(sreEvidenceItems.createdAt),
          ),
        db
          .select({
            count: sql<number>`count(${sreInvestigationRuns.id})::int`,
          })
          .from(sreInvestigationRuns)
          .where(
            and(
              eq(sreInvestigationRuns.incidentId, incidentId),
              eq(sreInvestigationRuns.organizationId, organizationId),
              eq(sreInvestigationRuns.projectId, project.id),
              eq(sreInvestigationRuns.agentType, "investigation"),
            ),
          )
          .limit(1),
        db
          .select({
            total: sql<number>`count(${sreInvestigationToolCalls.id})::int`,
            errors: sql<number>`count(${sreInvestigationToolCalls.id}) filter (where ${sreInvestigationToolCalls.status} = 'error')::int`,
            averageDurationMs: sql<number>`coalesce(avg(${sreInvestigationToolCalls.durationMs}), 0)::int`,
          })
          .from(sreInvestigationRuns)
          .leftJoin(
            sreInvestigationToolCalls,
            eq(
              sreInvestigationToolCalls.investigationRunId,
              sreInvestigationRuns.id,
            ),
          )
          .where(
            and(
              eq(sreInvestigationRuns.incidentId, incidentId),
              eq(sreInvestigationRuns.organizationId, organizationId),
              eq(sreInvestigationRuns.projectId, project.id),
              eq(sreInvestigationRuns.agentType, "investigation"),
            ),
          )
          .limit(1),
        db
          .select({ id: externalConnectors.id })
          .from(externalConnectors)
          .where(
            and(
              eq(externalConnectors.organizationId, organizationId),
              eq(externalConnectors.projectId, project.id),
              eq(externalConnectors.status, "valid"),
              inArray(externalConnectors.type, supportedLiveConnectorTypes),
            ),
          )
          .limit(1),
      ],
    );

    const recentConversations = await listSreConversations({
      organizationId,
      projectId: project.id,
      userId,
      incidentId,
      limit: 5,
    });

    const chatHistories = await Promise.all(
      recentConversations.map((conversation) =>
        getConversationHistory({
          organizationId,
          projectId: project.id,
          userId,
          conversationId: conversation.id,
          title: conversation.title,
          updatedAt: conversation.updatedAt,
        }),
      ),
    );
    const chatHistory = chatHistories[0] ?? null;
    const linkedAlerts = await db
      .select({
        id: sreAlertEvents.id,
        title: linkedAlertFields.title,
        severity: linkedAlertFields.severity,
        status: sreAlertEvents.status,
        role: sreIncidentAlerts.role,
        firedAt: linkedAlertFields.firedAt,
      })
      .from(sreIncidentAlerts)
      .innerJoin(sreAlertEvents, eq(sreAlertEvents.id, sreIncidentAlerts.alertEventId))
      .where(
        and(
          eq(sreIncidentAlerts.incidentId, incidentId),
          eq(sreAlertEvents.organizationId, organizationId),
          eq(sreAlertEvents.projectId, project.id),
        ),
      )
      .orderBy(desc(linkedAlertFields.firedAt))
      .limit(20);
    const publicIncidents = await db
      .select({ id: statusPageIncidents.id, statusPageId: statusPageIncidents.statusPageId, statusPageName: statusPages.name, status: statusPageIncidents.status, deliverNotifications: sql<boolean>`coalesce(${statusPageIncidents.deliverNotifications}, true)` })
      .from(statusPageIncidents)
      .innerJoin(statusPages, eq(statusPages.id, statusPageIncidents.statusPageId))
      .where(and(eq(statusPageIncidents.sreIncidentId, incident.id), eq(statusPages.organizationId, organizationId), eq(statusPages.projectId, project.id)))
      .orderBy(asc(statusPageIncidents.createdAt));

    const watching = await isWatchingIncident(incident.id, userId);
    const recoveredAt = await getSourceRecoveredAt(incident.id);
    const affectedResources = await listIncidentResources({ organizationId, projectId: project.id }, incident.id);

    return {
      success: true,
      detail: {
        watching,
        recoveredAt,
        publicIncidents,
        affectedResources,
        linkedAlerts,
        currentUserId: userId,
        incident: {
          ...incident,
          evidenceCount: evidence.length,
          investigationCount: investigationCountRow[0]?.count ?? 0,
          latestInvestigationStatus: latestInvestigation?.status ?? null,
          latestInvestigationCompletedAt:
            latestInvestigation?.completedAt ?? null,
          latestInvestigationCreatedAt: latestInvestigation?.createdAt ?? null,
        },
        triageSummary,
        latestBrief: latestBrief ?? null,
        latestInvestigation: latestInvestigation
          ? {
              id: latestInvestigation.id,
              modelId: latestInvestigation.modelId,
              status: latestInvestigation.status,
              summary:
                ["failed", "aborted", "timed_out"].includes(latestInvestigation.status)
                  ? typeof latestInvestigation.agentStateSnapshot?.error === "string"
                    ? latestInvestigation.agentStateSnapshot.error
                    : "SRE investigation did not complete. Please try again."
                  : typeof latestInvestigation.agentStateSnapshot?.summary === "string"
                    ? latestInvestigation.agentStateSnapshot.summary
                    : latestInvestigation.rootCauseHypothesis,
              completedAt: latestInvestigation.completedAt,
              createdAt: latestInvestigation.createdAt,
              structured: readStructuredSnapshot(latestInvestigation.agentStateSnapshot),
              hypotheses: readStoredHypotheses(latestInvestigation.hypotheses),
              steps: readStoredSteps(latestInvestigation.steps),
              myFeedback,
            }
          : null,
        latestReportSnapshot: latestReportSnapshot ?? null,
        evidence,
        chatHistory,
        chatHistories,
        toolMetrics: {
          total: toolMetricsRow[0]?.total ?? 0,
          errors: toolMetricsRow[0]?.errors ?? 0,
          averageDurationMs: toolMetricsRow[0]?.averageDurationMs ?? 0,
        },
        permissions: {
          canUpdate,
          canInvestigate,
          canUseLiveConnectors,
          canPostToStatusPage,
        },
        capabilities: {
          investigationEnabled: isSreInvestigationAgentEnabled(),
          hasValidConnector: validConnectorRow.length > 0,
        },
      },
    };
  } catch (error) {
    logger.error({ error }, "Error fetching SRE incident details");
    return {
      success: false,
      error: "Failed to fetch SRE incident",
      detail: null,
    };
  }
}

export async function createManualSreIncident(
  input: ManualIncidentInput,
): Promise<CreateManualSreIncidentResult> {
  try {
    const context = await requireProjectContext();
    const result = await createManualIncident(context, input, "ui");
    if (!result.ok) {
      if (result.code === "forbidden") {
        return await permissionDeniedResult(context.organizationId, "Insufficient permissions to create incidents");
      }
      return {
        success: false,
        error: result.code === "invalid" ? "Invalid incident details" : result.error,
        ...(result.code === "invalid" && result.fieldErrors ? { fieldErrors: result.fieldErrors } : {}),
      };
    }
    return {
      success: true,
      incident: result.incident,
      ...(result.warning ? { warning: result.warning } : {}),
      message: `Incident #${result.incident.incidentNumber} created`,
    };
  } catch (error) {
    logger.error({ error }, "Error creating manual SRE incident");
    return { success: false, error: "Failed to create incident" };
  }
}

export async function updateSreIncident(
  input: z.infer<typeof updateIncidentSchema>,
): Promise<UpdateSreIncidentResult> {
  try {
    const parsed = updateIncidentSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: "Invalid incident details",
        fieldErrors: formatValidationErrors(parsed.error),
      };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canUpdate = checkPermissionWithContext("sre_incident", "update", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });

    if (!canUpdate) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to update incidents");
    }

    const limit = await checkSreIncidentUpdateRateLimit(userId, parsed.data.id);
    if (!limit.allowed) {
      return { success: false, error: "Too many incident updates. Try again in a minute." };
    }

    const current = await db.query.sreIncidents.findFirst({
      where: and(
        eq(sreIncidents.id, parsed.data.id),
        eq(sreIncidents.organizationId, organizationId),
        eq(sreIncidents.projectId, project.id),
      ),
    });

    if (!current) {
      return { success: false, error: "Incident not found or access denied" };
    }

    const { expected } = parsed.data;
    if (
      expected &&
      (expected.title !== current.title ||
        expected.severity !== current.severity ||
        expected.primaryServiceId !== current.primaryServiceId)
    ) {
      return { success: false, error: "This incident was changed by someone else. Refresh and try again.", stale: true };
    }

    // Omitted when the caller did not change it, so an edit never overwrites a concurrent status change.
    const nextStatus = parsed.data.status ?? current.status;

    if (nextStatus === "resolved" && current.status !== "resolved") {
      return {
        success: false,
        error: "Use Resolve to close an incident with a resolution summary",
        fieldErrors: { status: ["Use Resolve to close an incident"] },
      };
    }

    if (parsed.data.primaryServiceId) {
      const service = await db.query.sreServices.findFirst({
        where: and(
          eq(sreServices.id, parsed.data.primaryServiceId),
          eq(sreServices.organizationId, organizationId),
          eq(sreServices.projectId, project.id),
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
      truncate(parsed.data.title, 500) === current.title &&
      parsed.data.severity === current.severity &&
      nextStatus === current.status &&
      parsed.data.primaryServiceId === current.primaryServiceId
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
      const [updatedIncident] = await tx
        .update(sreIncidents)
        .set({
          title: truncate(parsed.data.title, 500),
          severity: parsed.data.severity,
          status: nextStatus,
          primaryServiceId: parsed.data.primaryServiceId,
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
              }
            : {}),
          // After the reopen reset, so reopening straight to Monitoring still records mitigation.
          ...(nextStatus === "verifying" && (reopening || !current.mitigatedAt)
            ? { mitigatedAt: now }
            : {}),
          // A person lowering the severity (sev1 to sev3) has seen it: no more reminders or escalation this
          // open period. Raising it never clears the stop.
          ...(severityLowered(current.severity, parsed.data.severity) ? { renotifyStoppedAt: now } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(sreIncidents.id, parsed.data.id),
            eq(sreIncidents.organizationId, organizationId),
            eq(sreIncidents.projectId, project.id),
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
        incidentId: parsed.data.id,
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
            title: parsed.data.title,
            severity: parsed.data.severity,
            status: nextStatus,
            primaryServiceId: parsed.data.primaryServiceId,
          },
        },
        actorType: "user",
        actorUserId: userId,
        createdAt: now,
      });
      if (reopening) {
        await tx.insert(sreIncidentTimelineEvents).values({
          incidentId: parsed.data.id,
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
      // Reopening an automatic incident whose source already has another open one (one open incident per source).
      const e = error as { code?: string; cause?: { code?: string } } | null;
      if (reopening && (e?.code === "23505" || e?.cause?.code === "23505")) return "source_open" as const;
      throw error;
    });

    if (incident === "source_open") {
      return { success: false, error: "Another incident is already open for the same source. Resolve or use that one instead." };
    }
    if (!incident) {
      return { success: false, error: "This incident was changed by someone else. Refresh and try again.", stale: true };
    }

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_incident_updated",
      resource: "sre_incident",
      resourceId: parsed.data.id,
      metadata: {
        projectId: project.id,
        incidentNumber: incident.incidentNumber,
        severity: parsed.data.severity,
        status: nextStatus,
        primaryServiceId: parsed.data.primaryServiceId,
      },
      success: true,
    });

    if (reopening) {
      void notifyIncidentEvent({
        organizationId,
        projectId: project.id,
        incidentId: parsed.data.id,
        event: "reopened",
        actorUserId: userId,
        dedupeDiscriminator: String(now.getTime()),
      }).catch(() => undefined);
    }
    if (parsed.data.severity !== current.severity) {
      void notifyIncidentEvent({
        organizationId,
        projectId: project.id,
        incidentId: parsed.data.id,
        event: "severity_changed",
        actorUserId: userId,
        detail: `${current.severity.toUpperCase()} to ${parsed.data.severity.toUpperCase()}`,
        dedupeDiscriminator: String(now.getTime()),
      }).catch(() => undefined);
    }

    revalidatePath("/incidents");
    revalidatePath(`/incidents/${parsed.data.id}`);

    return {
      success: true,
      incident,
      message: `Incident #${incident.incidentNumber} updated`,
    };
  } catch (error) {
    logger.error({ error }, "Error updating SRE incident");
    return { success: false, error: "Failed to update incident" };
  }
}

export async function createSreIncidentFromAlert(
  input: z.infer<typeof createIncidentFromAlertSchema>,
): Promise<CreateSreIncidentFromAlertResult> {
  try {
    const parsed = createIncidentFromAlertSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid alert ID" };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canCreate = checkPermissionWithContext("sre_incident", "create", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });

    if (!canCreate) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to create SRE incidents");
    }

    // Same plan check as declaring an incident by hand.
    const lapsed = await lapsedWriteBlock(organizationId);
    if (lapsed) return { success: false, error: lapsed.error };

    const [alert] = await db
      .select({
        id: alertHistory.id,
        targetType: alertHistory.targetType,
        target: alertHistory.target,
        monitorId: alertHistory.monitorId,
        jobId: alertHistory.jobId,
        type: alertHistory.type,
        message: alertHistory.message,
        status: alertHistory.status,
        provider: alertHistory.provider,
        sentAt: alertHistory.sentAt,
        monitorName: monitors.name,
        jobName: jobs.name,
        monitorAlertConfig: monitors.alertConfig,
        jobAlertConfig: jobs.alertConfig,
      })
      .from(alertHistory)
      .leftJoin(monitors, eq(alertHistory.monitorId, monitors.id))
      .leftJoin(jobs, eq(alertHistory.jobId, jobs.id))
      .where(
        and(
          eq(alertHistory.id, parsed.data.alertHistoryId),
          or(
            and(
              eq(monitors.organizationId, organizationId),
              eq(monitors.projectId, project.id),
              liveMonitor(),
            ),
            and(
              eq(jobs.organizationId, organizationId),
              eq(jobs.projectId, project.id),
              liveJob(),
            ),
          ),
        ),
      )
      .limit(1);

    if (!alert) {
      return { success: false, error: "Alert not found or access denied" };
    }

    if (
      !isActionableAlertForIncident(alert.status, alert.type, alert.message)
    ) {
      return {
        success: false,
        error: "Only failure alerts can create incidents",
      };
    }

    const sourceType: SreAlertSourceType = alert.monitorId ? "monitor" : "job";
    const sourceId = alert.monitorId ?? alert.jobId;
    const targetName = alert.monitorName ?? alert.jobName ?? alert.target;
    const configuredSeverity = (alert.monitorId ? alert.monitorAlertConfig : alert.jobAlertConfig)?.incidentSeverity;
    const severity =
      configuredSeverity && ["sev1", "sev2", "sev3", "sev4"].includes(configuredSeverity)
        ? configuredSeverity
        : alertSeverity(alert.type);
    const alertStatus = deriveAlertStatus(alert.type);
    const firedAt = alert.sentAt ?? new Date();
    // Same identity as automatic incidents: source plus alert type (not the per-channel key).
    const dedupKey = [project.id, sourceType, sourceId ?? targetName, alert.type].join(":");
    const fingerprintHash = sha256(`${organizationId}:${dedupKey}`);
    const title = alertIncidentTitle(targetName, alert.type);

    const result = await db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${organizationId}))`,
      );

      const [mappedService] = sourceId
        ? await tx
            .select({ id: sreServices.id })
            .from(sreServiceResources)
            .innerJoin(
              sreServices,
              eq(sreServiceResources.serviceId, sreServices.id),
            )
            .where(
              and(
                eq(sreServiceResources.resourceType, sourceType),
                eq(sreServiceResources.resourceId, sourceId),
                eq(sreServices.organizationId, organizationId),
                eq(sreServices.projectId, project.id),
                eq(sreServices.status, "active"),
              ),
            )
            .limit(1)
        : [];

      const [existingAlertEvent] = await tx
        .select({ id: sreAlertEvents.id })
        .from(sreAlertEvents)
        .where(
          and(
            eq(sreAlertEvents.organizationId, organizationId),
            eq(sreAlertEvents.projectId, project.id),
            eq(sreAlertEvents.fingerprintHash, fingerprintHash),
          ),
        )
        .limit(1)
        // Lock the reused row so a concurrent retention purge cannot delete it before it is linked.
        .for("update");

      // Reused per org+fingerprint: refresh to the latest failure so correlation and evidence are current.
      if (existingAlertEvent) {
        await tx
          .update(sreAlertEvents)
          .set({
            severity,
            status: alertStatus,
            serviceId: mappedService?.id ?? null,
            title,
            description: alert.message,
            firedAt,
            resolvedAt: alertStatus === "resolved" ? firedAt : null,
          })
          .where(
            and(
              eq(sreAlertEvents.id, existingAlertEvent.id),
              lt(sreAlertEvents.firedAt, firedAt),
            ),
          );
      }

      const alertEvent = existingAlertEvent
        ? existingAlertEvent
        : (
            await tx
              .insert(sreAlertEvents)
              .values({
                organizationId,
                projectId: project.id,
                fingerprintHash,
                dedupKey,
                severity,
                status: alertStatus,
                sourceType,
                sourceId,
                serviceId: mappedService?.id ?? null,
                title,
                description: alert.message,
                firedAt,
                resolvedAt: alertStatus === "resolved" ? firedAt : null,
                createdAt: new Date(),
              })
              .returning({ id: sreAlertEvents.id })
          )[0];

      const [existingIncident] = await tx
        .select({
          id: sreIncidents.id,
          incidentNumber: sreIncidents.incidentNumber,
          title: sreIncidents.title,
        })
        .from(sreIncidentAlerts)
        .innerJoin(
          sreIncidents,
          eq(sreIncidentAlerts.incidentId, sreIncidents.id),
        )
        .where(
          and(
            eq(sreIncidentAlerts.alertEventId, alertEvent.id),
            // Resolved incidents only stop absorbing the alert when they were resolved
            // before this firing; a queued retry must not open a second incident.
            or(
              ne(sreIncidents.status, "resolved"),
              gte(sreIncidents.resolvedAt, firedAt),
            ),
          ),
        )
        .orderBy(desc(sreIncidents.createdAt))
        .limit(1);

      if (existingIncident) {
        // A repeat of the failure that is already linked still counts as the failure returning after a recovery note.
        await recordRepeatAlert(tx, existingIncident.id, firedAt);
        await noteFailureReturned(tx, existingIncident.id, firedAt);
        return { incident: existingIncident, existing: true };
      }

      // Same rules as background triage: a recoverable failure re-opens a recently auto-resolved
      // incident or joins the source's open one instead of creating a duplicate.
      if (sourceId && (RECOVERABLE_ALERT_TYPES as string[]).includes(alert.type)) {
        const source = { organizationId, projectId: project.id, sourceType, sourceId };
        // An old alert opened by hand must not reopen a resolved incident; it may still join the
        // incident it fired before, and any open one.
        const reopened = await reopenRecentlyAutoResolved(tx, {
          ...source,
          firedAt,
          allowReopen: Date.now() - firedAt.getTime() <= INCIDENT_REOPEN_WINDOW_MS,
        });
        const joined = reopened
          ? { id: reopened.incidentId, incidentNumber: reopened.incidentNumber, title: reopened.title }
          : await findOpenIncidentForSource(tx, source);
        if (joined) {
          if (!reopened || reopened.stale) {
            await tx
              .insert(sreIncidentAlerts)
              .values({
                incidentId: joined.id,
                alertEventId: alertEvent.id,
                role: "related",
                alertTitle: title,
                alertDescription: alert.message,
                alertSeverity: severity,
                alertFiredAt: firedAt,
                createdAt: new Date(),
              })
              .onConflictDoNothing();
          }
          await recordRepeatAlert(tx, joined.id, firedAt);
          if (!reopened) await noteFailureReturned(tx, joined.id, firedAt);
          return {
            incident: { id: joined.id, incidentNumber: joined.incidentNumber, title: joined.title },
            existing: true,
            reopenedAssigneeUserId: reopened && !reopened.stale ? reopened.assigneeUserId : undefined,
            reopened: Boolean(reopened && !reopened.stale),
          };
        }
      }

      if (isSreAlertCorrelationEnabled()) {
        const correlatedIncident = await tx
          .transaction(async (correlationTx) => {
            const windowStart = new Date(
              firedAt.getTime() -
                ALERT_CORRELATION_LIMITS.windowMinutes * 60_000,
            );
            const [candidateRows, dependencyRows] = await Promise.all([
              correlationTx
                .select({
                  incidentId: sreIncidents.id,
                  incidentNumber: sreIncidents.incidentNumber,
                  incidentTitle: sreIncidents.title,
                  fingerprintHash: sreAlertEvents.fingerprintHash,
                  dedupKey: sreAlertEvents.dedupKey,
                  serviceId: sreAlertEvents.serviceId,
                  sourceType: sreAlertEvents.sourceType,
                  title: sreAlertEvents.title,
                  description: sreAlertEvents.description,
                  firedAt: sreAlertEvents.firedAt,
                })
                .from(sreIncidentAlerts)
                .innerJoin(
                  sreIncidents,
                  eq(sreIncidentAlerts.incidentId, sreIncidents.id),
                )
                .innerJoin(
                  sreAlertEvents,
                  eq(sreIncidentAlerts.alertEventId, sreAlertEvents.id),
                )
                .where(
                  and(
                    eq(sreIncidents.organizationId, organizationId),
                    eq(sreIncidents.projectId, project.id),
                    ne(sreIncidents.status, "resolved"),
                    ne(sreAlertEvents.id, alertEvent.id),
                    gte(sreAlertEvents.firedAt, windowStart),
                  ),
                )
                .orderBy(desc(sreAlertEvents.firedAt))
                .limit(ALERT_CORRELATION_LIMITS.candidateLimit),
              mappedService?.id
                ? correlationTx
                    .select({
                      sourceServiceId: sreServiceDependencies.sourceServiceId,
                      targetServiceId: sreServiceDependencies.targetServiceId,
                    })
                    .from(sreServiceDependencies)
                    .where(
                      and(
                        eq(
                          sreServiceDependencies.organizationId,
                          organizationId,
                        ),
                        eq(sreServiceDependencies.projectId, project.id),
                        eq(sreServiceDependencies.status, "active"),
                        isNotNull(sreServiceDependencies.approvedAt),
                        or(
                          eq(
                            sreServiceDependencies.sourceServiceId,
                            mappedService.id,
                          ),
                          eq(
                            sreServiceDependencies.targetServiceId,
                            mappedService.id,
                          ),
                        ),
                      ),
                    )
                : Promise.resolve([]),
            ]);
            const relatedServiceIds = new Set(
              dependencyRows
                .flatMap((dependency) => [
                  dependency.sourceServiceId,
                  dependency.targetServiceId,
                ])
                .filter((serviceId) => serviceId !== mappedService?.id),
            );
            const correlation = selectAlertCorrelationMatch({
              alert: {
                fingerprintHash,
                dedupKey,
                serviceId: mappedService?.id ?? null,
                sourceType,
                title,
                description: alert.message,
                firedAt,
              },
              candidates: candidateRows,
              approvedRelatedServiceIds: relatedServiceIds,
            });

            if (!correlation) return null;

            await correlationTx
              .insert(sreIncidentAlerts)
              .values({
                incidentId: correlation.candidate.incidentId,
                alertEventId: alertEvent.id,
                role: "related",
                alertTitle: title,
                alertDescription: alert.message,
                alertSeverity: severity,
                alertFiredAt: firedAt,
                createdAt: new Date(),
              })
              .onConflictDoNothing();
            await recordRepeatAlert(correlationTx, correlation.candidate.incidentId, firedAt);

            await correlationTx.insert(sreIncidentTimelineEvents).values({
              incidentId: correlation.candidate.incidentId,
              eventType: "state_change",
              eventData: {
                state: "alert_correlated",
                alertEventId: alertEvent.id,
                // Alert events are reused and retitled, so keep the name as it was when linked.
                alertTitle: title.slice(0, 200),
                alertHistoryId: alert.id,
                score: correlation.score,
                signals: correlation.signals,
                correlationVersion: 1,
              },
              actorType: "system",
              createdAt: new Date(),
            });

            return {
              incident: {
                id: correlation.candidate.incidentId,
                incidentNumber: correlation.candidate.incidentNumber,
                title: correlation.candidate.incidentTitle,
              },
              existing: true,
              correlation: {
                score: correlation.score,
                signals: correlation.signals,
              },
            };
          })
          .catch((error) => {
            logger.warn(
              { error },
              "SRE alert correlation failed; falling back to normal incident creation",
            );
            return null;
          });

        if (correlatedIncident) return correlatedIncident;
      }

      const [numberRow] = await tx
        .select({
          nextIncidentNumber: sql<number>`coalesce(max(${sreIncidents.incidentNumber}), 0) + 1`,
        })
        .from(sreIncidents)
        .where(eq(sreIncidents.organizationId, organizationId));

      const incidentNumber = Number(numberRow?.nextIncidentNumber ?? 1);

      const [incident] = await tx
        .insert(sreIncidents)
        .values({
          organizationId,
          projectId: project.id,
          incidentNumber,
          title,
          severity,
          status: alertStatus === "resolved" ? "resolved" : "triggered",
          alertCount: 1,
          lastAlertAt: firedAt,
          primaryServiceId: mappedService?.id ?? null,
          assigneeUserId: await getDefaultAssigneeId(tx, {
            organizationId,
            projectId: project.id,
            serviceId: mappedService?.id ?? null,
          }),
          resolvedAt: alertStatus === "resolved" ? firedAt : null,
          createdByUserId: userId,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning({
          id: sreIncidents.id,
          incidentNumber: sreIncidents.incidentNumber,
          title: sreIncidents.title,
          assigneeUserId: sreIncidents.assigneeUserId,
        });

      for (const watcherId of new Set([userId, incident.assigneeUserId])) {
        if (watcherId) await watchIncident(tx, incident.id, watcherId);
      }

      await tx.insert(sreIncidentAlerts).values({
        incidentId: incident.id,
        alertEventId: alertEvent.id,
        role: "trigger",
        alertTitle: title,
        alertDescription: alert.message,
        alertSeverity: severity,
        alertFiredAt: firedAt,
        createdAt: new Date(),
      });

      await tx.insert(sreIncidentTimelineEvents).values({
        incidentId: incident.id,
        eventType: "state_change",
        eventData: {
          state: "created_from_alert_history",
          alertHistoryId: alert.id,
          alertStatus: alert.status,
          alertProvider: alert.provider,
          alertType: alert.type,
          sourceType,
          sourceId,
          targetName,
          fingerprintHash,
        },
        actorType: "user",
        actorUserId: userId,
        createdAt: new Date(),
      });

      return { incident, existing: false };
    });

    const correlation = "correlation" in result ? result.correlation : null;

    await logAuditEvent({
      userId,
      organizationId,
      action: correlation
        ? "sre_alert_correlated_to_incident"
        : result.existing
          ? "sre_incident_reused_from_alert"
          : "sre_incident_created_from_alert",
      resource: "sre_incident",
      resourceId: result.incident.id,
      metadata: {
        projectId: project.id,
        alertHistoryId: alert.id,
        incidentNumber: result.incident.incidentNumber,
        fingerprintHash,
        ...(correlation
          ? {
              correlationScore: correlation.score,
              correlationSignals: correlation.signals,
              correlationVersion: 1,
            }
          : {}),
      },
      success: true,
    });

    if ("reopened" in result && result.reopened) {
      // Not awaited: provider sends can take seconds each and must not hold the request.
      void announceSystemTransition(organizationId, project.id, result.incident.id, "reopened", {
        assigneeUserId: result.reopenedAssigneeUserId,
        discriminator: alert.id,
      }).catch((error) => logger.warn({ error, incidentId: result.incident.id }, "Reopen announcement failed"));
    }

    if (!result.existing && !correlation && alertStatus !== "resolved") {
      void notifyIncidentEvent({
        organizationId,
        projectId: project.id,
        incidentId: result.incident.id,
        event: "created",
        actorUserId: userId,
        assigneeUserId: (result.incident as { assigneeUserId?: string | null }).assigneeUserId ?? null,
      });
    }

    // The project's opt-in runs first (as in the background path): SEV1-2 get a full investigation instead of triage.
    const auto =
      !result.existing && alertStatus !== "resolved"
        ? await maybeAutoInvestigateOnOpen({ organizationId, projectId: project.id, incidentId: result.incident.id, userId }).catch(() => ({ handled: false }))
        : { handled: false };
    const triage = auto.handled
      ? ({ attempted: false, reason: "auto_investigation" } as const)
      : await maybeRunAutomaticSreTriage({
      userId,
      organizationId,
      project: {
        id: project.id,
        userRole: project.userRole,
      },
      incidentId: result.incident.id,
      existingIncident: result.existing,
      alertStatus,
    });

    revalidatePath("/incidents");
    revalidatePath(`/incidents/${result.incident.id}`);

    return {
      success: true,
      incident: result.incident,
      triage,
      existing: result.existing,
      message: result.existing
        ? `Incident #${result.incident.incidentNumber} already tracks this alert`
        : `Incident #${result.incident.incidentNumber} created`,
    };
  } catch (error) {
    logger.error({ error }, "Error creating SRE incident from alert");
    return { success: false, error: "Failed to create SRE incident" };
  }
}
