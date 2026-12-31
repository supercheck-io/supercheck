import "server-only";

import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import {
  externalConnectorCredentials,
  externalConnectors,
  externalConnectorServices,
  privateAgentJobs,
  privateAgents,
  sreInvestigationToolCalls,
  sreServices,
} from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import {
  PROJECT_MISMATCH_MESSAGE,
  requireProjectContext,
  type ProjectAuthContext,
} from "@/lib/project-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { normalizePrivateAgentEvidenceSummaries } from "@/lib/sre/connector-job-evidence";
import { connectorRequiresEndpoint } from "@/lib/sre/connectors/connector-capabilities";
import { describeConnectionError } from "@/lib/sre/connectors/connection-error";
import { ConnectorQueryRejectedError } from "@/lib/sre/connectors/providers/provider-query-guards";
import { isValidKubernetesLabelSelector } from "@/lib/sre/connectors/kubernetes-label-selector";
import {
  DEFAULT_CONNECTOR_OUTPUT_LIMITS,
  ConnectorCredentialUnreadableError,
  decryptConnectorCredential,
  encryptConnectorCredential,
  assertEndpointAllowedForExecution,
  HostResolutionError,
  redactEndpointQuery,
  mcpServerIdentity,
  summarizeJobSpec,
  createDirectConnector,
  connectorRequiresCredentials,
  enforceConnectorPolicy,
  ConnectorPolicyError,
  hashConnectorPayload,
  isDirectValidationConnectorType,
  isPrivateAgentConnectorType,
  connectorCredentialRequirementError,
  redactConnectorText,
  redactExactSecrets,
  sanitizeConnectorEvidence,
  connectorCredentialSecrets,
  SRE_CONNECTOR_TYPES,
  type ConnectorCredentialValue,
  type ConnectorDefinition,
  type SreConnectorType,
} from "@/lib/sre/connectors";
import { effectivePrivateAgentStatus, getPrivateAgentHealth } from "@/lib/private-agents/agent-registry";
import { routeSreConnectorQuery } from "@/lib/private-agents/job-router";
import { joinPrivateAgentJob } from "@/lib/sre/private-agent-job-cancel";
import {
  checkSreConnectorSearchRateLimit,
  checkSreConnectorValidationRateLimit,
} from "@/lib/sre/sre-rate-limiter";
import {
  FIXED_ENDPOINT_PROVIDER_TYPES,
  flatCredentialFields,
  providerEndpointRequirementError,
} from "@/lib/sre/connectors/providers/provider-credentials";
import {
  McpEndpointMissingError,
  currentMcpServer,
  readCarriedMcpEndpoint,
  readStoredCredential,
  urlHasQuery,
  withMcpEndpoint,
} from "@/lib/sre/connectors/mcp-endpoint-secret";
import { db } from "@/utils/db";

import { permissionDeniedResult } from "@/lib/deletion/org-state";
const credentialTypes = [
  "api_key",
  "oauth_token",
  "bearer_token",
  "basic_auth",
  "service_account",
] as const;
const riskLevels = ["low", "medium", "high", "critical"] as const;

const flatCredentialValueSchema = z
  .record(
    z.string(),
    z.union([z.string().max(5000), z.number(), z.boolean(), z.null()]),
  )
  // The MCP address has its own checked field; one hidden here would reach the agent unchecked.
  .refine((value) => !Object.hasOwn(value, "endpointUrl"), "Enter the endpoint URL in its own field");

const createConnectorSchema = z.object({
  name: z.string().trim().min(1, "Integration name is required").max(100),
  type: z.enum(SRE_CONNECTOR_TYPES),
  riskLevel: z.enum(riskLevels).default("low"),
  endpointUrl: z
    .string()
    .trim()
    .url("Enter a valid endpoint URL")
    .optional()
    .or(z.literal("")),
  privateAgentId: z.string().guid().optional().nullable(),
  serviceIds: z.array(z.string().guid()).max(50).default([]),
  defaultTimeWindowMinutes: z
    .number()
    .int()
    .min(1)
    .max(7 * 24 * 60)
    .default(60),
  outputLimits: z
    .object({
      maxRows: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(DEFAULT_CONNECTOR_OUTPUT_LIMITS.maxRows),
      maxBytes: z
        .number()
        .int()
        .min(1024)
        .max(5 * 1024 * 1024)
        .default(DEFAULT_CONNECTOR_OUTPUT_LIMITS.maxBytes),
      maxSeconds: z
        .number()
        .int()
        .min(1)
        .max(30)
        .default(DEFAULT_CONNECTOR_OUTPUT_LIMITS.maxSeconds),
    })
    .default(DEFAULT_CONNECTOR_OUTPUT_LIMITS),
  credential: z
    .object({
      credentialType: z.enum(credentialTypes),
      value: flatCredentialValueSchema,
      expiresAt: z.coerce.date().optional().nullable(),
    })
    .optional(),
});

const disableConnectorSchema = z.object({
  id: z.string().guid(),
});

const validateConnectorSchema = z.object({
  id: z.string().guid(),
});

const rotateConnectorCredentialSchema = z.object({
  id: z.string().guid(),
  credentialType: z.enum(credentialTypes),
  value: flatCredentialValueSchema,
  expiresAt: z.coerce.date().optional().nullable(),
  // MCP only: the full endpoint URL, required when it is no longer stored anywhere readable.
  endpointUrl: z.string().trim().url("Enter a valid endpoint URL").optional().or(z.literal("")),
});

const searchConnectorSchema = z.object({
  id: z.string().guid(),
  serviceId: z.string().guid(),
  query: z.string().trim().min(1).max(500),
  timeWindowMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(60),
  filters: z
    .object({
      index: z.string().trim().min(1).max(200).optional(),
      timestampField: z.string().trim().min(1).max(100).optional(),
      namespace: z
        .string()
        .trim()
        .min(1)
        .max(253)
        .regex(
          /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/,
          "Enter a valid Kubernetes namespace",
        )
        .optional(),
    })
    .optional()
    .default({}),
});

const privateAgentJobResultSchema = z.object({
  jobId: z.string().guid(),
});

export type SreConnectorListItem = {
  id: string;
  name: string;
  type: SreConnectorType;
  status:
    | "configured"
    | "valid"
    | "unreachable"
    | "missing_credentials"
    | "disabled";
  riskLevel: (typeof riskLevels)[number];
  executionMode: "direct" | "private_agent";
  privateAgent: {
    id: string;
    name: string;
    status: string;
    lastHeartbeatAt: Date | null;
  } | null;
  scopedServiceIds: string[];
  hasCredentials: boolean;
  defaultTimeWindowMinutes: number;
  outputLimits: { maxRows: number; maxBytes: number; maxSeconds: number };
  endpointUrl: string | null;
  latestPrivateAgentJob: {
    id: string;
    status:
      | "queued"
      | "leased"
      | "running"
      | "completed"
      | "failed"
      | "cancelled"
      | "timed_out";
    createdAt: Date;
    completedAt: Date | null;
    errorCode: string | null;
    resultHash: string | null;
    evidenceCount: number;
    truncated: boolean;
  } | null;
  lastValidatedAt: Date | null;
  lastValidationStatus: string | null;
  lastValidationError: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type SreConnectorActionResult =
  | { success: true; connector?: SreConnectorListItem; message: string }
  | { success: false; error: string; fieldErrors?: Record<string, string[]> };

export type SreConnectorSearchResult =
  | {
      success: true;
      evidence: Array<{
        id: string;
        sourceUri: string;
        title: string;
        summary: string;
        evidenceType: string;
        observedAt: string;
        resultHash: string;
      }>;
      truncated: boolean;
      message: string;
      privateAgentJobId?: string;
    }
  | { success: false; error: string; fieldErrors?: Record<string, string[]> };

export type SrePrivateAgentJobResult =
  | {
      success: true;
      job: {
        id: string;
        status:
          | "queued"
          | "leased"
          | "running"
          | "completed"
          | "failed"
          | "cancelled"
          | "timed_out";
        connectorId: string | null;
        connectorName: string | null;
        createdAt: string;
        startedAt: string | null;
        completedAt: string | null;
        durationMs: number | null;
        errorCode: string | null;
        resultHash: string | null;
        truncated: boolean;
        evidence: Array<{
          id: string;
          sourceUri: string;
          title: string;
          summary: string;
          evidenceType: string;
          observedAt: string;
          resultHash: string;
        }>;
      };
    }
  | { success: false; error: string; fieldErrors?: Record<string, string[]> };

export type SreConnectorSetupOptions = {
  services: Array<{
    id: string;
    name: string;
    otelServiceName?: string | null;
    environment: string | null;
    ownerTeam: string | null;
  }>;
  privateAgents: Array<{
    id: string;
    name: string;
    status: string;
    version: string | null;
    region: string | null;
    networkLabel: string | null;
    lastHeartbeatAt: Date | null;
  }>;
};

function formatValidationErrors(error: z.ZodError) {
  const flattened = error.flatten().fieldErrors;
  return Object.fromEntries(
    Object.entries(flattened).filter(
      ([, errors]) => Array.isArray(errors) && errors.length > 0,
    ),
  ) as Record<string, string[]>;
}

function normalizeOutputLimits(value: Record<string, unknown> | null) {
  return {
    maxRows:
      typeof value?.maxRows === "number"
        ? value.maxRows
        : DEFAULT_CONNECTOR_OUTPUT_LIMITS.maxRows,
    maxBytes:
      typeof value?.maxBytes === "number"
        ? value.maxBytes
        : DEFAULT_CONNECTOR_OUTPUT_LIMITS.maxBytes,
    maxSeconds:
      typeof value?.maxSeconds === "number"
        ? value.maxSeconds
        : DEFAULT_CONNECTOR_OUTPUT_LIMITS.maxSeconds,
  };
}

/** Endpoint validation failures that are safe to show to the admin. */
class EndpointInputError extends Error {}

function normalizeEndpointUrl(value: string | null | undefined, connectorType?: string) {
  const trimmed = value?.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new EndpointInputError("Enter a valid endpoint URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new EndpointInputError("Integration endpoint must use http or https");
  }
  // Connectors append their own paths and queries, so a query string is rejected, except for MCP:
  // some hosted MCP servers carry their key in the URL. That stored URL is treated as secret.
  if (url.hash || (url.search && connectorType !== "mcp")) {
    throw new EndpointInputError(
      connectorType === "mcp"
        ? "The endpoint URL must not include a fragment"
        : "The endpoint URL must not include a query string or fragment",
    );
  }

  // Dropping them silently would save a connector that then fails to authenticate; credentials go in their own field.
  if (url.username || url.password) {
    throw new EndpointInputError("The endpoint URL must not include a username or password; enter credentials in the credentials field");
  }
  return url.toString().replace(/\/$/, "");
}

function normalizePrivateAgentJobSummary(
  row: Pick<
    typeof privateAgentJobs.$inferSelect,
    "id" | "status" | "createdAt" | "completedAt" | "errorCode" | "resultHash" | "resultSummary"
  > | null,
): SreConnectorListItem["latestPrivateAgentJob"] {
  if (!row) return null;

  const resultSummary = row.resultSummary;
  const evidence = Array.isArray(resultSummary?.evidence)
    ? resultSummary.evidence
    : [];

  return {
    id: row.id,
    status: row.status,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
    errorCode: row.errorCode,
    resultHash: row.resultHash,
    evidenceCount: evidence.length,
    truncated: resultSummary?.truncated === true,
  };
}

function credentialSecret(value: ConnectorCredentialValue | null) {
  const secret = value?.secret;
  return typeof secret === "string" && secret.trim() ? secret.trim() : null;
}

function credentialString(
  value: ConnectorCredentialValue | null,
  keys: string[],
) {
  for (const key of keys) {
    const candidate = value?.[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }

  return null;
}

function directConnectorCredential(value: ConnectorCredentialValue | null) {
  if (!value) return null;

  return {
    secret: credentialSecret(value),
    apiKey: credentialString(value, [
      "apiKey",
      "api_key",
      "accessKeyId",
      "access_key_id",
      "secret",
    ]),
    applicationKey: credentialString(value, [
      "applicationKey",
      "application_key",
      "appKey",
      "app_key",
    ]),
    sessionToken: credentialString(value, [
      "sessionToken",
      "session_token",
      "awsSessionToken",
      "aws_session_token",
    ]),
    region: credentialString(value, ["region", "awsRegion", "aws_region"]),
    fields: flatCredentialFields(value),
    email: credentialString(value, ["email", "username"]),
  };
}

function buildConnectorDefinition(
  row: typeof externalConnectors.$inferSelect,
  scopedServiceIds: string[],
): ConnectorDefinition {
  return {
    id: row.id,
    type: row.type,
    riskLevel: row.riskLevel,
    permissionLevel: row.permissionLevel,
    sideEffectLevel: row.sideEffectLevel,
    surfaces: [],
    evidenceTypes: [],
    requires: [],
    status: row.status,
    scopedServiceIds,
    defaultTimeWindowMinutes: row.defaultTimeWindowMinutes,
    outputLimits: normalizeOutputLimits(row.outputLimits),
  };
}

async function getScopedServiceIds(
  connectorId: string,
  organizationId: string,
  projectId: string,
) {
  const rows = await db
    .select({ serviceId: externalConnectorServices.serviceId })
    .from(externalConnectorServices)
    .where(
      and(
        eq(externalConnectorServices.organizationId, organizationId),
        eq(externalConnectorServices.projectId, projectId),
        eq(externalConnectorServices.connectorId, connectorId),
      ),
    );

  return rows.map((row) => row.serviceId);
}

async function getConnectorListItem(
  connectorId: string,
  organizationId: string,
  projectId: string,
): Promise<SreConnectorListItem | null> {
  const [row] = await db
    .select({
      connector: externalConnectors,
      privateAgentId: privateAgents.id,
      privateAgentName: privateAgents.name,
      privateAgentStatus: privateAgents.status,
      privateAgentLastHeartbeatAt: privateAgents.lastHeartbeatAt,
      credentialId: externalConnectorCredentials.id,
    })
    .from(externalConnectors)
    .leftJoin(
      privateAgents,
      eq(externalConnectors.privateAgentId, privateAgents.id),
    )
    .leftJoin(
      externalConnectorCredentials,
      eq(externalConnectorCredentials.connectorId, externalConnectors.id),
    )
    .where(
      and(
        eq(externalConnectors.id, connectorId),
        eq(externalConnectors.organizationId, organizationId),
        eq(externalConnectors.projectId, projectId),
      ),
    )
    .limit(1);

  if (!row) {
    return null;
  }

  const serviceRows = await db
    .select({ serviceId: externalConnectorServices.serviceId })
    .from(externalConnectorServices)
    .where(
      and(
        eq(externalConnectorServices.organizationId, organizationId),
        eq(externalConnectorServices.projectId, projectId),
        eq(externalConnectorServices.connectorId, connectorId),
      ),
    );

  const latestJob = row.connector.privateAgentId
    ? await db.query.privateAgentJobs.findFirst({
        where: and(
          eq(privateAgentJobs.organizationId, organizationId),
          eq(privateAgentJobs.projectId, projectId),
          eq(privateAgentJobs.connectorId, connectorId),
          eq(privateAgentJobs.jobClass, "sre_connector_query"),
        ),
        orderBy: desc(privateAgentJobs.createdAt),
      })
    : null;

  return {
    id: row.connector.id,
    name: row.connector.name,
    type: row.connector.type,
    status: row.connector.status,
    riskLevel: row.connector.riskLevel,
    executionMode: row.connector.privateAgentId ? "private_agent" : "direct",
    privateAgent: row.privateAgentId
      ? {
          id: row.privateAgentId,
          name: row.privateAgentName ?? "Private Agent",
          status: row.privateAgentStatus ? effectivePrivateAgentStatus({ status: row.privateAgentStatus, lastHeartbeatAt: row.privateAgentLastHeartbeatAt }) : "unknown",
          lastHeartbeatAt: row.privateAgentLastHeartbeatAt,
        }
      : null,
    scopedServiceIds: serviceRows.map((service) => service.serviceId),
    hasCredentials: Boolean(row.credentialId),
    defaultTimeWindowMinutes: row.connector.defaultTimeWindowMinutes,
    outputLimits: normalizeOutputLimits(row.connector.outputLimits),
    endpointUrl: redactEndpointQuery(row.connector.config?.endpointUrl),
    latestPrivateAgentJob: normalizePrivateAgentJobSummary(latestJob ?? null),
    lastValidatedAt: row.connector.lastValidatedAt,
    lastValidationStatus: row.connector.lastValidationStatus,
    lastValidationError: row.connector.lastValidationError
      ? redactConnectorText(row.connector.lastValidationError)
      : null,
    createdAt: row.connector.createdAt,
    updatedAt: row.connector.updatedAt,
  };
}

export async function getSreConnectors(
  requestContext?: ProjectAuthContext,
  expectedProjectId?: string,
): Promise<
  | { success: true; connectors: SreConnectorListItem[] }
  | { success: false; error: string; connectors: [] }
> {
  try {
    const { userId, organizationId, orgPendingDeletion, project } =
      requestContext ?? (await requireProjectContext());
    if (expectedProjectId && expectedProjectId !== project.id) return { success: false, error: PROJECT_MISMATCH_MESSAGE, connectors: [] };
    const canView = checkPermissionWithContext("sre_connector", "view", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });

    if (!canView) {
      return {
        success: false,
        error: "Insufficient permissions to view integrations",
        connectors: [],
      };
    }

    const rows = await db
      .select({
        connector: externalConnectors,
        privateAgentId: privateAgents.id,
        privateAgentName: privateAgents.name,
        privateAgentStatus: privateAgents.status,
        privateAgentLastHeartbeatAt: privateAgents.lastHeartbeatAt,
      })
      .from(externalConnectors)
      .leftJoin(
        privateAgents,
        eq(externalConnectors.privateAgentId, privateAgents.id),
      )
      .where(
        and(
          eq(externalConnectors.organizationId, organizationId),
          eq(externalConnectors.projectId, project.id),
        ),
      )
      .orderBy(desc(externalConnectors.updatedAt));

    const connectorIds = rows.map((row) => row.connector.id);
    if (connectorIds.length === 0) {
      return { success: true, connectors: [] };
    }

    const [serviceRows, credentialRows, jobRows] = await Promise.all([
      db
        .select({
          connectorId: externalConnectorServices.connectorId,
          serviceId: externalConnectorServices.serviceId,
        })
        .from(externalConnectorServices)
        .where(
          and(
            eq(externalConnectorServices.organizationId, organizationId),
            eq(externalConnectorServices.projectId, project.id),
            inArray(externalConnectorServices.connectorId, connectorIds),
          ),
        ),
      db
        .select({
          connectorId: externalConnectorCredentials.connectorId,
          id: externalConnectorCredentials.id,
        })
        .from(externalConnectorCredentials)
        .where(inArray(externalConnectorCredentials.connectorId, connectorIds)),
      // Latest job per connector only, without job_spec or other heavy columns.
      db
        .selectDistinctOn([privateAgentJobs.connectorId], {
          connectorId: privateAgentJobs.connectorId,
          id: privateAgentJobs.id,
          status: privateAgentJobs.status,
          createdAt: privateAgentJobs.createdAt,
          completedAt: privateAgentJobs.completedAt,
          errorCode: privateAgentJobs.errorCode,
          resultHash: privateAgentJobs.resultHash,
          resultSummary: privateAgentJobs.resultSummary,
        })
        .from(privateAgentJobs)
        .where(
          and(
            eq(privateAgentJobs.organizationId, organizationId),
            eq(privateAgentJobs.projectId, project.id),
            eq(privateAgentJobs.jobClass, "sre_connector_query"),
            inArray(privateAgentJobs.connectorId, connectorIds),
          ),
        )
        .orderBy(privateAgentJobs.connectorId, desc(privateAgentJobs.createdAt), desc(privateAgentJobs.id)),
    ]);

    const servicesByConnectorId = new Map<string, string[]>();
    for (const row of serviceRows) {
      const services = servicesByConnectorId.get(row.connectorId) ?? [];
      services.push(row.serviceId);
      servicesByConnectorId.set(row.connectorId, services);
    }

    const credentialConnectorIds = new Set(
      credentialRows.map((row) => row.connectorId),
    );
    const latestJobByConnectorId = new Map<string, (typeof jobRows)[number]>();
    for (const row of jobRows) {
      if (row.connectorId && !latestJobByConnectorId.has(row.connectorId)) {
        latestJobByConnectorId.set(row.connectorId, row);
      }
    }

    const connectors = rows.map((row) => ({
      id: row.connector.id,
      name: row.connector.name,
      type: row.connector.type,
      status: row.connector.status,
      riskLevel: row.connector.riskLevel,
      executionMode: row.connector.privateAgentId
        ? ("private_agent" as const)
        : ("direct" as const),
      privateAgent: row.privateAgentId
        ? {
            id: row.privateAgentId,
            name: row.privateAgentName ?? "Private Agent",
            status: row.privateAgentStatus ? effectivePrivateAgentStatus({ status: row.privateAgentStatus, lastHeartbeatAt: row.privateAgentLastHeartbeatAt }) : "unknown",
            lastHeartbeatAt: row.privateAgentLastHeartbeatAt,
          }
        : null,
      scopedServiceIds: servicesByConnectorId.get(row.connector.id) ?? [],
      hasCredentials: credentialConnectorIds.has(row.connector.id),
      defaultTimeWindowMinutes: row.connector.defaultTimeWindowMinutes,
      outputLimits: normalizeOutputLimits(row.connector.outputLimits),
      endpointUrl: redactEndpointQuery(row.connector.config?.endpointUrl),
      latestPrivateAgentJob: normalizePrivateAgentJobSummary(
        latestJobByConnectorId.get(row.connector.id) ?? null,
      ),
      lastValidatedAt: row.connector.lastValidatedAt,
      lastValidationStatus: row.connector.lastValidationStatus,
      lastValidationError: row.connector.lastValidationError
      ? redactConnectorText(row.connector.lastValidationError)
      : null,
      createdAt: row.connector.createdAt,
      updatedAt: row.connector.updatedAt,
    }));

    return { success: true, connectors };
  } catch (error) {
    console.error("Error fetching SRE connectors:", error);
    return {
      success: false,
      error: "Failed to fetch integrations",
      connectors: [],
    };
  }
}

export async function getPrivateAgentConnectorJobResult(
  input: z.infer<typeof privateAgentJobResultSchema>,
): Promise<SrePrivateAgentJobResult> {
  try {
    const parsed = privateAgentJobResultSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: "Invalid Private Agent job",
        fieldErrors: formatValidationErrors(parsed.error),
      };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canView = checkPermissionWithContext("sre_connector", "view", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });

    if (!canView) {
      return { success: false, error: "Insufficient permissions to view Private Agent job results" };
    }

    const job = await db.query.privateAgentJobs.findFirst({
      where: and(
        eq(privateAgentJobs.id, parsed.data.jobId),
        eq(privateAgentJobs.organizationId, organizationId),
        eq(privateAgentJobs.projectId, project.id),
        eq(privateAgentJobs.jobClass, "sre_connector_query"),
      ),
    });

    if (!job) {
      return {
        success: false,
        error: "Private Agent job not found or access denied",
      };
    }

    const connector = job.connectorId
      ? await db.query.externalConnectors.findFirst({
          where: and(
            eq(externalConnectors.id, job.connectorId),
            eq(externalConnectors.organizationId, organizationId),
            eq(externalConnectors.projectId, project.id),
          ),
          columns: { id: true, name: true },
        })
      : null;

    return {
      success: true,
      job: {
        id: job.id,
        status: job.status,
        connectorId: job.connectorId,
        connectorName: connector?.name ?? null,
        createdAt: job.createdAt.toISOString(),
        startedAt: job.startedAt?.toISOString() ?? null,
        completedAt: job.completedAt?.toISOString() ?? null,
        durationMs: job.durationMs,
        errorCode: job.errorCode,
        resultHash: job.resultHash,
        truncated: job.resultSummary?.truncated === true,
        evidence: normalizePrivateAgentEvidenceSummaries(job.resultSummary).map(
          (item) => ({
            id: item.id,
            sourceUri: item.sourceUri,
            title: item.title,
            summary: item.summary,
            evidenceType: item.evidenceType,
            observedAt: item.observedAt,
            resultHash: item.resultHash,
          }),
        ),
      },
    };
  } catch (error) {
    console.error("Error fetching Private Agent connector job result:", error);
    return {
      success: false,
      error: "Failed to fetch Private Agent job result",
    };
  }
}

export async function getSreConnectorSetupOptions(
  requestContext?: ProjectAuthContext,
): Promise<
  | { success: true; options: SreConnectorSetupOptions }
  | { success: false; error: string; options: SreConnectorSetupOptions }
> {
  const emptyOptions: SreConnectorSetupOptions = {
    services: [],
    privateAgents: [],
  };

  try {
    const { userId, organizationId, orgPendingDeletion, project } =
      requestContext ?? (await requireProjectContext());
    const canView = checkPermissionWithContext("sre_connector", "view", {
      userId,
      organizationId,
      orgPendingDeletion,
      project,
    });

    if (!canView) {
      return {
        success: false,
        error: "Insufficient permissions to view integration setup options",
        options: emptyOptions,
      };
    }

    const [services, agents] = await Promise.all([
      db
        .select({
          id: sreServices.id,
          name: sreServices.name,
          otelServiceName: sreServices.otelServiceName,
          environment: sreServices.environment,
          ownerTeam: sreServices.ownerTeam,
        })
        .from(sreServices)
        .where(
          and(
            eq(sreServices.organizationId, organizationId),
            eq(sreServices.projectId, project.id),
            eq(sreServices.status, "active"),
          ),
        )
        .orderBy(sreServices.name),
      db
        .select({
          id: privateAgents.id,
          name: privateAgents.name,
          status: privateAgents.status,
          version: privateAgents.version,
          region: privateAgents.region,
          networkLabel: privateAgents.networkLabel,
          lastHeartbeatAt: privateAgents.lastHeartbeatAt,
        })
        .from(privateAgents)
        .where(
          and(
            eq(privateAgents.organizationId, organizationId),
            or(
              eq(privateAgents.projectId, project.id),
              isNull(privateAgents.projectId),
            ),
            eq(privateAgents.supportsSreConnectors, true),
          ),
        )
        .orderBy(desc(privateAgents.lastHeartbeatAt)),
    ]);

    return {
      success: true,
      options: {
        services,
        privateAgents: agents.map((agent) => ({
          ...agent,
          status: effectivePrivateAgentStatus(agent),
        })),
      },
    };
  } catch (error) {
    console.error("Error fetching SRE connector setup options:", error);
    return {
      success: false,
      error: "Failed to fetch integration setup options",
      options: emptyOptions,
    };
  }
}

export async function createSreConnector(
  input: z.infer<typeof createConnectorSchema>,
  expectedProjectId?: string,
): Promise<SreConnectorActionResult> {
  try {
    const parsed = createConnectorSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: "Invalid integration data",
        fieldErrors: formatValidationErrors(parsed.error),
      };
    }
    // Native evidence is read directly from Supercheck; the catalog marks it not addable.
    if (parsed.data.type === "supercheck_native") {
      return { success: false, error: "Supercheck evidence is built in and cannot be added as an integration" };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    if (expectedProjectId && expectedProjectId !== project.id) return { success: false, error: PROJECT_MISMATCH_MESSAGE };
    const canConfigure = checkPermissionWithContext(
      "sre_connector",
      "configure",
      { userId, organizationId, orgPendingDeletion, project },
    );

    if (!canConfigure) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to configure integrations");
    }

    const uniqueServiceIds = Array.from(new Set(parsed.data.serviceIds));
    if (uniqueServiceIds.length > 0) {
      const serviceRows = await db
        .select({ id: sreServices.id })
        .from(sreServices)
        .where(
          and(
            eq(sreServices.organizationId, organizationId),
            eq(sreServices.projectId, project.id),
            inArray(sreServices.id, uniqueServiceIds),
          ),
        );

      if (serviceRows.length !== uniqueServiceIds.length) {
        return {
          success: false,
          error: "One or more selected services were not found",
        };
      }
    }

    if (
      parsed.data.privateAgentId &&
      !isPrivateAgentConnectorType(parsed.data.type)
    ) {
      return {
        success: false,
        error: `${parsed.data.type.replace(/_/g, " ")} currently supports direct execution only. Private Agent support is a follow-up task.`,
      };
    }

    const isFixedEndpointProvider = (
      FIXED_ENDPOINT_PROVIDER_TYPES as readonly string[]
    ).includes(parsed.data.type);
    // Fixed-host providers never read an endpoint; drop any stale value.
    const endpointUrl = isFixedEndpointProvider
      ? null
      : normalizeEndpointUrl(parsed.data.endpointUrl, parsed.data.type);

    if (parsed.data.type === "mcp") {
      // Never reachable without a Private Agent: the server is in the customer's network.
      if (!parsed.data.privateAgentId) {
        return {
          success: false,
          error: "MCP integrations run only through a Private Agent",
        };
      }
      if (!endpointUrl) {
        return { success: false, error: "MCP integrations require an endpoint URL" };
      }
    }

    if (!endpointUrl && connectorRequiresEndpoint(parsed.data.type)) {
      const error = providerEndpointRequirementError(parsed.data.type, null) ?? "Enter the endpoint URL";
      return { success: false, error, fieldErrors: { endpointUrl: [error] } };
    }

    const credentialError =
      providerEndpointRequirementError(parsed.data.type, endpointUrl) ??
      connectorCredentialRequirementError(
        parsed.data.type,
        parsed.data.credential?.value as ConnectorCredentialValue | undefined,
      );
    if (credentialError) {
      return { success: false, error: credentialError };
    }

    try {
      await assertEndpointAllowedForExecution(
        endpointUrl,
        Boolean(parsed.data.privateAgentId),
      );
    } catch (error) {
      // Policy messages describe the admin's own endpoint input and are safe to show.
      return {
        success: false,
        error: error instanceof Error ? error.message : "Endpoint is not allowed",
      };
    }

    if (parsed.data.privateAgentId) {
      const agent = await db.query.privateAgents.findFirst({
        where: and(
          eq(privateAgents.id, parsed.data.privateAgentId),
          eq(privateAgents.organizationId, organizationId),
          or(
            eq(privateAgents.projectId, project.id),
            isNull(privateAgents.projectId),
          ),
        ),
        columns: { id: true, status: true, supportsSreConnectors: true },
      });

      if (
        !agent ||
        agent.status === "disabled" ||
        !agent.supportsSreConnectors
      ) {
        return {
          success: false,
          error: "Selected Private Agent is unavailable for integrations",
        };
      }
    }

    // A key in an MCP endpoint's query is a secret: the full URL goes into the encrypted credential blob
    // and config keeps only the redacted form.
    const secretEndpoint = parsed.data.type === "mcp" && endpointUrl && urlHasQuery(endpointUrl) ? endpointUrl : null;

    const connector = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(externalConnectors)
        .values({
          organizationId,
          projectId: project.id,
          privateAgentId: parsed.data.privateAgentId ?? null,
          name: parsed.data.name,
          type: parsed.data.type,
          config: endpointUrl ? { endpointUrl: secretEndpoint ? redactEndpointQuery(endpointUrl) : endpointUrl } : {},
          riskLevel: parsed.data.riskLevel,
          permissionLevel: "read",
          sideEffectLevel: "none",
          status:
            parsed.data.credential ||
            !connectorRequiresCredentials(parsed.data.type)
              ? "configured"
              : "missing_credentials",
          defaultTimeWindowMinutes: parsed.data.defaultTimeWindowMinutes,
          outputLimits: parsed.data.outputLimits,
          createdByUserId: userId,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .returning();

      if (parsed.data.credential || secretEndpoint) {
        const credentialValue = parsed.data.credential?.value as ConnectorCredentialValue | undefined;
        const encrypted = encryptConnectorCredential(
          secretEndpoint ? withMcpEndpoint(credentialValue, secretEndpoint) : (credentialValue as ConnectorCredentialValue),
          {
            organizationId,
            projectId: project.id,
            connectorId: created.id,
          },
        );

        await tx.insert(externalConnectorCredentials).values({
          connectorId: created.id,
          credentialType: parsed.data.credential?.credentialType ?? "api_key",
          encryptedCredential: encrypted.encryptedCredential,
          encryptionVersion: encrypted.encryptionVersion,
          encryptionKeyContext: encrypted.encryptionKeyContext,
          expiresAt: parsed.data.credential?.expiresAt ?? null,
          lastRotatedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }

      if (uniqueServiceIds.length > 0) {
        await tx.insert(externalConnectorServices).values(
          uniqueServiceIds.map((serviceId) => ({
            organizationId,
            projectId: project.id,
            connectorId: created.id,
            serviceId,
            createdAt: new Date(),
          })),
        );
      }

      return created;
    });

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_connector_created",
      resource: "sre_connector",
      resourceId: connector.id,
      metadata: {
        projectId: project.id,
        connectorType: connector.type,
        executionMode: connector.privateAgentId ? "private_agent" : "direct",
        scopedServiceCount: uniqueServiceIds.length,
        hasCredentials: Boolean(parsed.data.credential),
      },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/integrations");
    return {
      success: true,
      connector:
        (await getConnectorListItem(
          connector.id,
          organizationId,
          project.id,
        )) ?? undefined,
      message: "Integration configured",
    };
  } catch (error) {
    console.error("Error creating SRE connector:", error);
    return {
      success: false,
      error:
        error instanceof EndpointInputError
          ? error.message
          : "Failed to configure integration",
    };
  }
}

export async function validateSreConnector(
  input: z.infer<typeof validateConnectorSchema>,
  expectedProjectId?: string,
): Promise<SreConnectorActionResult> {
  const startedAt = Date.now();

  try {
    const parsed = validateConnectorSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid integration ID" };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    if (expectedProjectId && expectedProjectId !== project.id) return { success: false, error: PROJECT_MISMATCH_MESSAGE };
    const canConfigure = checkPermissionWithContext(
      "sre_connector",
      "configure",
      { userId, organizationId, orgPendingDeletion, project },
    );

    if (!canConfigure) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to validate integrations");
    }

    const row = await db.query.externalConnectors.findFirst({
      where: and(
        eq(externalConnectors.id, parsed.data.id),
        eq(externalConnectors.organizationId, organizationId),
        eq(externalConnectors.projectId, project.id),
      ),
    });

    if (!row) {
      return { success: false, error: "Integration not found or access denied" };
    }

    if (row.status === "disabled") {
      return {
        success: false,
        error: "Disabled integrations cannot be validated",
      };
    }

    const rateLimit = await checkSreConnectorValidationRateLimit(
      userId,
      row.id,
    );
    if (!rateLimit.allowed) {
      if (rateLimit.unavailable) {
        return {
          success: false,
          error:
            "Integration validation rate limiter is temporarily unavailable. Try again shortly.",
        };
      }

      return {
        success: false,
        error:
          "Integration validation rate limit reached. Wait a moment and try again.",
      };
    }

    const credentialRow = await db.query.externalConnectorCredentials.findFirst(
      {
        where: eq(externalConnectorCredentials.connectorId, row.id),
        orderBy: desc(externalConnectorCredentials.updatedAt),
      },
    );

    const endpointUrl =
      typeof row.config?.endpointUrl === "string"
        ? row.config.endpointUrl
        : null;
    const inputSummary = JSON.stringify({
      connectorId: row.id,
      connectorType: row.type,
      executionMode: row.privateAgentId ? "private_agent" : "direct",
      endpointHost: endpointUrl ? new URL(endpointUrl).host : null,
    });

    let status:
      | "valid"
      | "unreachable"
      | "invalid_credentials"
      | "policy_blocked" = "valid";
    let outputSummary = "Integration validation passed";

    if (row.type === "mcp" && !row.privateAgentId) {
      status = "policy_blocked";
      outputSummary = "MCP integrations run only through a Private Agent";
    } else if (!credentialRow && connectorRequiresCredentials(row.type)) {
      status = "invalid_credentials";
      outputSummary = "Integration is missing credentials";
    } else if (credentialExpired(credentialRow)) {
      status = "invalid_credentials";
      outputSummary = CREDENTIAL_EXPIRED;
    } else if (row.privateAgentId) {
      const agent = await db.query.privateAgents.findFirst({
        where: and(
          eq(privateAgents.id, row.privateAgentId),
          eq(privateAgents.organizationId, organizationId),
          or(
            eq(privateAgents.projectId, project.id),
            isNull(privateAgents.projectId),
          ),
        ),
      });

      if (
        !agent ||
        !getPrivateAgentHealth(agent).healthy ||
        !agent.supportsSreConnectors
      ) {
        status = "unreachable";
        outputSummary =
          "Configured Private Agent is not healthy or does not support integrations";
      } else {
        status = "policy_blocked";
        outputSummary =
          row.type === "mcp"
            ? "Private Agent is connected. Use Discover tools to verify the MCP endpoint and access."
            : "Private Agent is connected. Run a bounded evidence search to verify the integration endpoint and access.";
      }
    } else {
      const policyError = await assertEndpointAllowedForExecution(endpointUrl, false).then(
        () => null,
        (error: unknown) => error ?? new Error("Endpoint is not allowed"),
      );

      if (policyError) {
        // Only a DNS failure is "unreachable"; every other rejection is a policy block.
        status = policyError instanceof HostResolutionError ? "unreachable" : "policy_blocked";
        outputSummary = policyError instanceof Error ? policyError.message : "Endpoint is not allowed";
      } else if (isDirectValidationConnectorType(row.type)) {
        let secrets: string[] = [];
        const validate = async () => {
          const credential = credentialRow
            ? decryptConnectorCredential(credentialRow.encryptedCredential, {
                organizationId,
                projectId: project.id,
                connectorId: row.id,
              })
            : null;
          // A source or fetch itself can repeat the credential in its error.
          secrets = connectorCredentialSecrets(credential);
          return createDirectConnector({
            ...buildConnectorDefinition(row, []),
            endpointUrl,
            credential: directConnectorCredential(credential),
          }).validate();
        };
        const validation = await validate().catch((error: unknown) => {
          if (!(error instanceof ConnectorCredentialUnreadableError)) throw error;
          return { status: "invalid_credentials" as const, message: error.message };
        });
        status = validation.status;
        outputSummary = redactExactSecrets(
          validation.message ??
            (validation.status === "valid"
              ? "Integration validation passed"
              : "Integration validation failed"),
          secrets,
        );
      } else {
        // Only rows of a removed type can reach this; never send them anywhere.
        status = "policy_blocked";
        outputSummary = "This integration type is not supported";
      }
    }

    const durationMs = Date.now() - startedAt;
    const connectorStatus =
      status === "valid"
        ? "valid"
        : status === "invalid_credentials"
          ? "missing_credentials"
          : status === "policy_blocked"
            ? "configured"
            : "unreachable";

    const stillEnabled = await db.transaction(async (tx) => {
      // The check takes seconds: a connector someone disabled meanwhile must stay disabled.
      const updated = await tx
        .update(externalConnectors)
        .set({
          status: connectorStatus,
          lastValidatedAt: new Date(),
          lastValidationStatus: status,
          lastValidationError:
            status === "valid" ? null : redactConnectorText(outputSummary),
          lastValidationLatencyMs: durationMs,
          updatedAt: new Date(),
        })
        .where(and(eq(externalConnectors.id, row.id), ne(externalConnectors.status, "disabled")))
        .returning({ id: externalConnectors.id });

      await tx.insert(sreInvestigationToolCalls).values({
        connectorId: row.id,
        connectorType: row.type,
        toolName: "connector.validate",
        inputHash: hashConnectorPayload({ connectorId: row.id, inputSummary }),
        inputSummary,
        outputHash: hashConnectorPayload({
          status,
          outputSummary: redactConnectorText(outputSummary),
        }),
        outputSummary: redactConnectorText(outputSummary),
        status: status === "valid" ? "success" : "error",
        errorMessage:
          status === "valid" ? null : redactConnectorText(outputSummary),
        durationMs,
        costEstimateCents: 0,
        executedAt: new Date(),
      });
      return updated.length > 0;
    });

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_connector_validated",
      resource: "sre_connector",
      resourceId: row.id,
      metadata: {
        projectId: project.id,
        connectorType: row.type,
        validationStatus: status,
        durationMs,
      },
      success: status === "valid",
    });
    if (!stillEnabled) return { success: false, error: "Disabled integrations cannot be validated" };

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/integrations");
    return {
      success: true,
      connector:
        (await getConnectorListItem(row.id, organizationId, project.id)) ??
        undefined,
      message:
        status === "valid" ? "Integration validation passed" : outputSummary,
    };
  } catch (error) {
    console.error("Error validating SRE connector:", error);
    return { success: false, error: "Failed to validate integration" };
  }
}

class ConnectorChangedError extends Error {}

const CREDENTIAL_EXPIRED = "Integration credential expired. Rotate it and try again.";

function credentialExpired(row: { expiresAt: Date | null } | undefined) {
  return Boolean(row?.expiresAt && row.expiresAt.getTime() <= Date.now());
}

export async function rotateSreConnectorCredential(
  input: z.infer<typeof rotateConnectorCredentialSchema>,
  expectedProjectId?: string,
): Promise<SreConnectorActionResult> {
  try {
    const parsed = rotateConnectorCredentialSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: "Invalid integration credential",
        fieldErrors: formatValidationErrors(parsed.error),
      };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    if (expectedProjectId && expectedProjectId !== project.id) return { success: false, error: PROJECT_MISMATCH_MESSAGE };
    const canConfigure = checkPermissionWithContext(
      "sre_connector",
      "configure",
      { userId, organizationId, orgPendingDeletion, project },
    );

    if (!canConfigure) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to rotate integration credentials");
    }

    const connector = await db.query.externalConnectors.findFirst({
      where: and(
        eq(externalConnectors.id, parsed.data.id),
        eq(externalConnectors.organizationId, organizationId),
        eq(externalConnectors.projectId, project.id),
      ),
    });

    if (!connector || connector.status === "disabled") {
      return { success: false, error: "Integration not found or disabled" };
    }

    const credentialError = connectorCredentialRequirementError(
      connector.type,
      parsed.data.value as ConnectorCredentialValue,
    );
    if (credentialError) {
      return { success: false, error: credentialError };
    }
    // Some types also work without a credential, but a rotation with none would only delete the stored one.
    // Google Cloud's key has a field name of its own, and is checked above.
    if (
      connector.type !== "gcp_monitoring" &&
      !connectorCredentialSecrets(parsed.data.value).some((secret) => secret.trim())
    ) {
      return { success: false, error: "Enter the new credential" };
    }

    // Rotation replaces the whole blob, so carry the encrypted MCP endpoint URL over (this also moves a
    // legacy URL out of config).
    const storedEndpoint = typeof connector.config?.endpointUrl === "string" ? connector.config.endpointUrl : null;
    let suppliedEndpoint: string | null = null;
    if (connector.type === "mcp" && parsed.data.endpointUrl) {
      try {
        suppliedEndpoint = normalizeEndpointUrl(parsed.data.endpointUrl, "mcp");
        await assertEndpointAllowedForExecution(suppliedEndpoint, true);
      } catch (error) {
        // These messages describe the admin's own endpoint input and are safe to show.
        return { success: false, error: error instanceof Error ? error.message : "Endpoint is not allowed" };
      }
    }
    // Tools were reviewed on the old server; the new one can answer to the same names. A new key in the query is the same server.
    let serverChanged = false;
    try {
      await db.transaction(async (tx) => {
        // Serialise with the lazy MCP endpoint migration, which also locks the connector row first when
        // there is no credential row yet; otherwise both could insert one.
        const [locked] = await tx
          .select({ updatedAt: externalConnectors.updatedAt })
          .from(externalConnectors)
          .where(eq(externalConnectors.id, connector.id))
          .for("update");
        // A concurrent rotation or edit since the snapshot would make the carried endpoint stale.
        if (!locked || locked.updatedAt.getTime() !== connector.updatedAt.getTime()) {
          throw new ConnectorChangedError();
        }

        // Rotation replaces the whole blob, so carry the encrypted MCP endpoint URL over (this also moves a
        // legacy URL out of config). Resolved only now, from the row verified under the lock.
        let carriedEndpoint: string | null = null;
        let value = parsed.data.value as ConnectorCredentialValue;
        if (connector.type === "mcp") {
          if (suppliedEndpoint) {
            // An address that cannot be read may have been another server.
            serverChanged = mcpServerIdentity(suppliedEndpoint) !== (await currentMcpServer(tx, connector));
            carriedEndpoint = urlHasQuery(suppliedEndpoint) ? suppliedEndpoint : null;
          } else if (storedEndpoint && urlHasQuery(storedEndpoint)) {
            carriedEndpoint = await readCarriedMcpEndpoint(tx, connector);
          }
          // The form asks only for the new key; without its custom header the server would not find it.
          const headerName = serverChanged ? undefined : (await readStoredCredential(tx, connector).catch(() => undefined))?.headerName;
          if (headerName && !Object.hasOwn(value, "headerName")) value = { ...value, headerName };
        }
        const encrypted = encryptConnectorCredential(
          carriedEndpoint
            ? withMcpEndpoint(value, carriedEndpoint)
            : value,
          {
            organizationId,
            projectId: project.id,
            connectorId: connector.id,
          },
        );

        await tx
          .delete(externalConnectorCredentials)
          .where(eq(externalConnectorCredentials.connectorId, connector.id));

        await tx.insert(externalConnectorCredentials).values({
          connectorId: connector.id,
          credentialType: parsed.data.credentialType,
          encryptedCredential: encrypted.encryptedCredential,
          encryptionVersion: encrypted.encryptionVersion,
          encryptionKeyContext: encrypted.encryptionKeyContext,
          expiresAt: parsed.data.expiresAt ?? null,
          lastRotatedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
        });

        await tx
          .update(externalConnectors)
          .set({
            status: "configured",
            lastValidatedAt: null,
            lastValidationStatus: null,
            lastValidationError: null,
            lastValidationLatencyMs: null,
            ...(suppliedEndpoint
              ? { config: { ...connector.config, endpointUrl: redactEndpointQuery(suppliedEndpoint), ...(serverChanged ? { mcp: {} } : {}) } }
              : carriedEndpoint
                ? { config: { ...connector.config, endpointUrl: redactEndpointQuery(carriedEndpoint) } }
                : {}),
            updatedAt: new Date(),
          })
          .where(eq(externalConnectors.id, connector.id));
      });
    } catch (error) {
      if (error instanceof ConnectorChangedError) {
        return { success: false, error: "Integration changed while rotating. Reload it and retry." };
      }
      if (error instanceof McpEndpointMissingError) return { success: false, error: error.message };
      throw error;
    }

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_connector_credential_rotated",
      resource: "sre_connector",
      resourceId: connector.id,
      metadata: {
        projectId: project.id,
        connectorType: connector.type,
        credentialType: parsed.data.credentialType,
      },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/integrations");
    return {
      success: true,
      connector:
        (await getConnectorListItem(
          connector.id,
          organizationId,
          project.id,
        )) ?? undefined,
      message: serverChanged
        ? "Integration credential rotated. The server address changed, so discover and allow its tools again."
        : "Integration credential rotated",
    };
  } catch (error) {
    console.error("Error rotating SRE connector credential:", error);
    return { success: false, error: "Failed to rotate integration credential" };
  }
}

export async function searchSreConnectorEvidence(
  input: z.infer<typeof searchConnectorSchema>,
): Promise<SreConnectorSearchResult> {
  const startedAt = Date.now();

  try {
    const parsed = searchConnectorSchema.safeParse(input);
    if (!parsed.success) {
      return {
        success: false,
        error: "Invalid integration search",
        fieldErrors: formatValidationErrors(parsed.error),
      };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canInvestigate = checkPermissionWithContext(
      "sre_connector",
      "investigate",
      { userId, organizationId, orgPendingDeletion, project },
    );

    if (!canInvestigate) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to search integration evidence");
    }

    const connector = await db.query.externalConnectors.findFirst({
      where: and(
        eq(externalConnectors.id, parsed.data.id),
        eq(externalConnectors.organizationId, organizationId),
        eq(externalConnectors.projectId, project.id),
      ),
    });

    if (!connector || connector.status === "disabled") {
      return { success: false, error: "Integration not found or disabled" };
    }

    if (connector.type === "mcp") {
      return {
        success: false,
        error:
          "MCP integrations are not searchable. Allowlisted tools are called by AI investigations.",
      };
    }

    const searchSupported = connector.privateAgentId
      ? isPrivateAgentConnectorType(connector.type)
      : isDirectValidationConnectorType(connector.type);

    if (!searchSupported) {
      return {
        success: false,
        error: `${connector.type.replace(/_/g, " ")} evidence search is not implemented yet. Choose a supported live evidence integration.`,
      };
    }

    if (connector.type === "kubernetes" && !parsed.data.filters.namespace) {
      return {
        success: false,
        error: "Kubernetes integration searches require an explicit namespace",
      };
    }
    if (
      connector.type === "kubernetes" &&
      !isValidKubernetesLabelSelector(parsed.data.query)
    ) {
      return {
        success: false,
        error: "Kubernetes query must be a valid label selector or *",
      };
    }

    const scopedServiceIds = await getScopedServiceIds(
      connector.id,
      organizationId,
      project.id,
    );
    const serviceAllowed =
      scopedServiceIds.length === 0 ||
      scopedServiceIds.includes(parsed.data.serviceId);

    if (!serviceAllowed) {
      return {
        success: false,
        error: "Integration is not scoped to the requested service",
      };
    }

    const searchRateLimit = await checkSreConnectorSearchRateLimit(
      userId,
      connector.id,
    );
    if (!searchRateLimit.allowed) {
      if (searchRateLimit.unavailable) {
        return {
          success: false,
          error:
            "Integration search rate limiter is temporarily unavailable. Try again shortly.",
        };
      }

      return {
        success: false,
        error:
          "Integration search rate limit reached. Wait a moment and try again.",
      };
    }

    const service = await db.query.sreServices.findFirst({
      where: and(
        eq(sreServices.id, parsed.data.serviceId),
        eq(sreServices.organizationId, organizationId),
        eq(sreServices.projectId, project.id),
      ),
      columns: { id: true },
    });

    if (!service) {
      return { success: false, error: "Service not found or access denied" };
    }

    const endpointUrl =
      typeof connector.config?.endpointUrl === "string"
        ? connector.config.endpointUrl
        : null;
    await assertEndpointAllowedForExecution(
      endpointUrl,
      Boolean(connector.privateAgentId),
    ).catch((error: unknown) => {
      throw new ConnectorSourceError(error);
    });

    const now = new Date();
    const timeWindow = {
      start: new Date(now.getTime() - parsed.data.timeWindowMinutes * 60_000),
      end: now,
    };
    const definition = buildConnectorDefinition(connector, scopedServiceIds);
    const params = {
      query: parsed.data.query,
      serviceId: parsed.data.serviceId,
      timeWindow,
      budget: {
        maxRows: Math.min(definition.outputLimits.maxRows, 25),
        maxBytes: Math.min(definition.outputLimits.maxBytes, 512_000),
        maxSeconds: Math.min(definition.outputLimits.maxSeconds, 15),
        maxCost: 0,
      },
      filters: parsed.data.filters,
    };
    const decision = enforceConnectorPolicy({
      organizationId,
      projectId: project.id,
      connector: definition,
      params,
      actor: { actorType: "user", userId },
    });

    if (connector.privateAgentId) {
      const agent = await db.query.privateAgents.findFirst({
        where: and(
          eq(privateAgents.id, connector.privateAgentId),
          eq(privateAgents.organizationId, organizationId),
          or(
            eq(privateAgents.projectId, project.id),
            isNull(privateAgents.projectId),
          ),
        ),
      });

      if (!agent) {
        return {
          success: false,
          error: "Configured Private Agent was not found",
        };
      }

      const route = routeSreConnectorQuery({
        organizationId,
        projectId: project.id,
        connector: {
          ...definition,
          privateAgentId: connector.privateAgentId,
          endpointUrl,
        },
        params,
        agents: [agent],
      });

      if (!route.routed) {
        return { success: false, error: route.reason };
      }

      const policyDecisionHash = hashConnectorPayload({
        connectorId: connector.id,
        decision,
      });
      const [insertedJob] = await db
        .insert(privateAgentJobs)
        .values({
          organizationId,
          projectId: project.id,
          privateAgentId: route.privateAgentId,
          connectorId: connector.id,
          jobClass: route.jobClass,
          status: "queued",
          authorizedBy: "user",
          authorizedByUserId: userId,
          policyDecisionHash,
          jobSpecHash: route.jobSpecHash,
          jobSpec: route.jobSpec,
          idempotencyKey: route.idempotencyKey,
          // Counted as a waiter, so an AI search sharing this job cannot cancel it when the AI stops waiting.
          waiters: 1,
        })
        .onConflictDoNothing()
        .returning({ id: privateAgentJobs.id });
      const existingJob = insertedJob
        ? null
        : await db.query.privateAgentJobs.findFirst({
            where: and(
              eq(privateAgentJobs.idempotencyKey, route.idempotencyKey),
              eq(privateAgentJobs.organizationId, organizationId),
              eq(privateAgentJobs.projectId, project.id),
            ),
            columns: { id: true },
          });
      const jobId = insertedJob?.id ?? existingJob?.id;

      if (!jobId) {
        return {
          success: false,
          error: "Failed to queue Private Agent integration job",
        };
      }
      if (existingJob) {
        await joinPrivateAgentJob({ jobId, organizationId, projectId: project.id });
      }

      const durationMs = Date.now() - startedAt;
      await db.insert(sreInvestigationToolCalls).values({
        connectorId: connector.id,
        connectorType: connector.type,
        toolName: "connector.search.private_agent.queue",
        inputHash: hashConnectorPayload(route.jobSpec),
        inputSummary: redactConnectorText(summarizeJobSpec(route.jobSpec)),
        outputHash: route.jobSpecHash,
        outputSummary: `Queued Private Agent integration job ${jobId}`,
        status: "success",
        durationMs,
        costEstimateCents: 0,
        executedAt: new Date(),
      });

      await logAuditEvent({
        userId,
        organizationId,
        action: "sre_connector_search_queued",
        resource: "sre_connector",
        resourceId: connector.id,
        metadata: {
          projectId: project.id,
          connectorType: connector.type,
          serviceId: parsed.data.serviceId,
          privateAgentId: route.privateAgentId,
          privateAgentJobId: jobId,
          durationMs,
        },
        success: true,
      });

      return {
        success: true,
        evidence: [],
        truncated: false,
        privateAgentJobId: jobId,
        message: insertedJob
          ? "Queued Private Agent integration search"
          : "Private Agent integration search is already queued",
      };
    }

    const credentialRow = await db.query.externalConnectorCredentials.findFirst(
      {
        where: eq(externalConnectorCredentials.connectorId, connector.id),
        orderBy: desc(externalConnectorCredentials.updatedAt),
      },
    );
    if (credentialExpired(credentialRow)) return { success: false, error: CREDENTIAL_EXPIRED };
    const credential = credentialRow
      ? decryptConnectorCredential(credentialRow.encryptedCredential, {
          organizationId,
          projectId: project.id,
          connectorId: connector.id,
        })
      : null;

    const directConnector = createDirectConnector({
      ...definition,
      endpointUrl,
      credential: directConnectorCredential(credential),
    });
    const rawEvidence = await directConnector.search(params).catch((error: unknown) => {
      throw new ConnectorSourceError(error, connectorCredentialSecrets(credential));
    });
    const sanitized = sanitizeConnectorEvidence(
      rawEvidence,
      decision.effectiveLimits,
      connectorCredentialSecrets(credential),
    );
    const truncated = sanitized.truncated || directConnector.lastSearchTruncated === true;
    const durationMs = Date.now() - startedAt;
    const inputSummary = JSON.stringify({
      connectorId: connector.id,
      connectorType: connector.type,
      serviceId: parsed.data.serviceId,
      query: parsed.data.query,
      timeWindowMinutes: parsed.data.timeWindowMinutes,
      filters: parsed.data.filters,
    });

    await db.insert(sreInvestigationToolCalls).values({
      connectorId: connector.id,
      connectorType: connector.type,
      toolName: "connector.search",
      inputHash: hashConnectorPayload({
        connectorId: connector.id,
        inputSummary,
      }),
      inputSummary: redactConnectorText(inputSummary),
      outputHash: sanitized.resultHash,
      outputSummary: `Returned ${sanitized.items.length} evidence item(s)${sanitized.rawCount > sanitized.items.length ? ` from ${sanitized.rawCount} raw row(s)` : ""}${truncated ? " (truncated)" : ""}`,
      status: "success",
      durationMs,
      costEstimateCents: 0,
      executedAt: new Date(),
    });

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_connector_searched",
      resource: "sre_connector",
      resourceId: connector.id,
      metadata: {
        projectId: project.id,
        connectorType: connector.type,
        serviceId: parsed.data.serviceId,
        evidenceCount: sanitized.items.length,
        truncated,
        durationMs,
      },
      success: true,
    });

    return {
      success: true,
      evidence: sanitized.items.map((item) => ({
        id: item.id,
        sourceUri: item.sourceUri,
        title: item.title,
        summary: item.summary,
        evidenceType: item.evidenceType,
        observedAt: item.metadata.timestamp.toISOString(),
        resultHash: item.citation.resultHash,
      })),
      truncated,
      message: `Returned ${sanitized.items.length} evidence item(s)`,
    };
  } catch (error) {
    console.error("Error searching SRE connector evidence:", error);
    return { success: false, error: connectorSearchErrorMessage(error) };
  }
}

const POLICY_ERROR_MESSAGES: Record<string, string> = {
  time_window_exceeded:
    "The time window is longer than this integration allows. Use a shorter window or raise the integration's default time window.",
  invalid_time_window: "The time window is invalid. Use a positive number of minutes.",
  budget_exceeded: "The query budget is above this integration's output limits.",
  scope_violation: "This integration is not scoped to the selected service.",
  connector_disabled: "This integration is disabled. Enable it to search.",
  connector_unavailable: "This integration is unavailable. Check its status and credentials.",
  read_only_violation: "This integration is not read-only, so it cannot be searched.",
};

/** A failure while asking the connected source. `reason` is safe to show; it is null when the fault may be ours. */
export class ConnectorSourceError extends Error {
  readonly reason: string | null;

  constructor(error: unknown, credentialSecrets: readonly string[] = []) {
    const reason = sourceFailureReason(error);
    const safe = reason === null ? null : redactConnectorText(redactExactSecrets(reason, credentialSecrets));
    // The raw error can repeat the credential, and this error is logged: keep it only when there is no safe reason.
    super(safe ?? "Integration search failed", safe === null ? { cause: error } : undefined);
    this.name = "ConnectorSourceError";
    this.reason = safe;
  }
}

function sourceFailureReason(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  const message = describeConnectionError(error, error.message);
  if (message !== error.message || error instanceof ConnectorQueryRejectedError) return message;
  // Connectors throw plain errors written for people. Any other class, or a system code nobody described, is a raw library error.
  return (error.constructor === Error || error instanceof HostResolutionError) && !("code" in error) ? message : null;
}

/** Policy rejections and faults the source reported get a clear message; anything else stays generic. */
export function connectorSearchErrorMessage(error: unknown): string {
  if (error instanceof ConnectorCredentialUnreadableError) return error.message;
  if (error instanceof ConnectorPolicyError) {
    return POLICY_ERROR_MESSAGES[error.decision.code] ?? error.decision.reason;
  }
  return error instanceof ConnectorSourceError && error.reason !== null
    ? `The query failed: ${error.reason}`
    : "Failed to search integration evidence";
}

export async function disableSreConnector(
  input: z.infer<typeof disableConnectorSchema>,
): Promise<SreConnectorActionResult> {
  try {
    const parsed = disableConnectorSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid integration ID" };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canConfigure = checkPermissionWithContext(
      "sre_connector",
      "configure",
      { userId, organizationId, orgPendingDeletion, project },
    );

    if (!canConfigure) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to disable integrations");
    }

    const [connector] = await db
      .update(externalConnectors)
      .set({ status: "disabled", updatedAt: new Date() })
      .where(
        and(
          eq(externalConnectors.id, parsed.data.id),
          eq(externalConnectors.organizationId, organizationId),
          eq(externalConnectors.projectId, project.id),
        ),
      )
      .returning();

    if (!connector) {
      return { success: false, error: "Integration not found or access denied" };
    }

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_connector_disabled",
      resource: "sre_connector",
      resourceId: connector.id,
      metadata: { projectId: project.id, connectorType: connector.type },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/integrations");
    return {
      success: true,
      connector:
        (await getConnectorListItem(
          connector.id,
          organizationId,
          project.id,
        )) ?? undefined,
      message: "Integration disabled",
    };
  } catch (error) {
    console.error("Error disabling SRE connector:", error);
    return { success: false, error: "Failed to disable integration" };
  }
}

export type SreConnectorDeleteResult =
  | { success: true; message: string }
  | { success: false; error: string };

/** Removes the connector with its credentials, service links and saved queries; investigation evidence keeps its history unlinked. */
export async function deleteSreConnector(
  input: z.infer<typeof disableConnectorSchema>,
): Promise<SreConnectorDeleteResult> {
  try {
    const parsed = disableConnectorSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid integration ID" };
    }

    const { userId, organizationId, orgPendingDeletion, project } = await requireProjectContext();
    const canDelete = checkPermissionWithContext(
      "sre_connector",
      "delete",
      { userId, organizationId, orgPendingDeletion, project },
    );
    if (!canDelete) {
      return await permissionDeniedResult(organizationId, "Insufficient permissions to delete integrations");
    }

    const connector = await db.transaction(async (tx) => {
      const scope = and(
        eq(externalConnectors.id, parsed.data.id),
        eq(externalConnectors.organizationId, organizationId),
        eq(externalConnectors.projectId, project.id),
      );
      const [found] = await tx.select({ id: externalConnectors.id }).from(externalConnectors).where(scope).for("update");
      if (!found) return undefined;
      // The delete nulls these jobs' connector id, which the agent lease guards cannot match, so stop them first.
      await tx
        .update(privateAgentJobs)
        .set({ status: "failed", completedAt: new Date(), errorCode: "connector_deleted" })
        .where(
          and(
            eq(privateAgentJobs.connectorId, found.id),
            inArray(privateAgentJobs.status, ["queued", "leased", "running"]),
          ),
        );
      const [deleted] = await tx
        .delete(externalConnectors)
        .where(scope)
        .returning({ id: externalConnectors.id, name: externalConnectors.name, type: externalConnectors.type });
      return deleted;
    });

    if (!connector) {
      return { success: false, error: "Integration not found or access denied" };
    }

    await logAuditEvent({
      userId,
      organizationId,
      action: "sre_connector_deleted",
      resource: "sre_connector",
      resourceId: connector.id,
      metadata: { projectId: project.id, connectorType: connector.type, connectorName: connector.name },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/integrations");
    return { success: true, message: "Integration deleted" };
  } catch (error) {
    console.error("Error deleting SRE connector:", error);
    return { success: false, error: "Failed to delete integration" };
  }
}
