import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { NextRequest, NextResponse } from "next/server";
import { and, asc, desc, eq, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";
import { z } from "zod";

import { externalConnectorCredentials, externalConnectors, privateAgentCredentials, privateAgentJobs, privateAgents } from "@/db/schema";
import { hashApiKey } from "@/lib/security/api-key-hash";
import { createLogger } from "@/lib/logger/index";
import { decryptConnectorCredential } from "@/lib/sre/connectors";
import { resolveMcpToolCall } from "@/lib/sre/connectors/providers/mcp";
import { redactEndpointQuery, sameMcpServer } from "@/lib/sre/connectors/endpoint-policy";
import { requeueInterruptedJobs } from "@/lib/sre/private-agent-job-requeue";
import { db } from "@/utils/db";
import { authenticatePrivateAgent, unauthorized } from "../auth";
import { isOrgPendingDeletion, pendingDeletionResponse } from "@/lib/deletion/org-state";
import { notInDeletedProject } from "@/lib/middleware/plan-limit-lock";
import { readJsonBody } from "@/lib/http/read-capped-json";

const MAX_LEASE_TTL_MS = 5 * 60_000;
// Time for the agent to report a result, including retries while this app restarts.
const LEASE_REPORT_MS = 45_000;
const MAX_QUEUED_AGE_MS = 10 * 60_000;
const MAX_LONG_POLL_MS = 25_000;
const LONG_POLL_INTERVAL_MS = 1_000;
// Idle ticks only probe for queued work; the full credential check and queue maintenance run at most this often.
const FULL_CHECK_INTERVAL_MS = 5_000;
const logger = createLogger({ module: "private-agent-job-lease" }) as {
  error: (data: unknown, message?: string) => void;
};

const leaseRequestSchema = z.object({
  waitMs: z.number().int().min(0).max(MAX_LONG_POLL_MS).default(0),
});

function generateLeaseToken() {
  return `scl_${crypto.randomBytes(32).toString("hex")}`;
}

/** Long enough for the query (a connector sends up to three requests), short enough that a lost agent does not hold it for minutes. */
function leaseTtlMs(jobSpec: { budget?: { maxSeconds?: unknown } } | null) {
  const maxSeconds = Number(jobSpec?.budget?.maxSeconds);
  return maxSeconds > 0 ? Math.min(maxSeconds * 3_000 + LEASE_REPORT_MS, MAX_LEASE_TTL_MS) : MAX_LEASE_TTL_MS;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticatePrivateAgent(request);
    if (!auth) {
      return unauthorized();
    }

    if (!auth.agent.supportsSreConnectors) {
      return NextResponse.json({ error: "Agent does not support SRE connector jobs" }, { status: 403 });
    }

    // An empty body leases without waiting.
    const read = await readJsonBody(request, undefined, { optional: true });
    if (read instanceof NextResponse) return read;
    const body = leaseRequestSchema.safeParse(read.body);
    if (!body.success) {
      return NextResponse.json({ error: "Invalid lease request payload" }, { status: 400 });
    }
    const parsedBody: z.infer<typeof leaseRequestSchema> = body.data;

    const touchAgent = async (now: Date) => {
      await db.transaction(async (tx) => {
        await tx
          .update(privateAgents)
          .set({ lastHeartbeatAt: now, updatedAt: now })
          .where(
            and(
              eq(privateAgents.id, auth.agent.id),
              ne(privateAgents.status, "disabled"),
              // A poll that started before the token was rotated says nothing about the agent with the new token.
              sql`EXISTS (SELECT 1 FROM private_agent_credentials c WHERE c.id = ${auth.credential.id} AND c.revoked_at IS NULL)`
            )
          );
        await tx
          .update(privateAgentCredentials)
          .set({ lastUsedAt: now })
          .where(eq(privateAgentCredentials.id, auth.credential.id));
      });
    };

    const tryLeaseJob = async () => {
      // A pending organization gets no new diagnostics work; the agent simply finds nothing to lease.
      if (await isOrgPendingDeletion(auth.agent.organizationId, { fresh: true })) return null;
      const leaseToken = generateLeaseToken();
      const leaseTokenHash = hashApiKey(leaseToken);
      const now = new Date();

      const leasedJob = await db.transaction(async (tx) => {
        // The credential was checked at request start; a disable or rotate may have revoked it since.
        const [activeCredential] = await tx
          .select({ id: privateAgentCredentials.id })
          .from(privateAgentCredentials)
          .where(and(eq(privateAgentCredentials.id, auth.credential.id), isNull(privateAgentCredentials.revokedAt)))
          .limit(1);
        if (!activeCredential) return null;

        await requeueInterruptedJobs(
          tx,
          and(
            eq(privateAgentJobs.privateAgentId, auth.agent.id),
            eq(privateAgentJobs.organizationId, auth.agent.organizationId),
            eq(privateAgentJobs.jobClass, "sre_connector_query"),
            inArray(privateAgentJobs.status, ["leased", "running"]),
            lte(privateAgentJobs.leaseExpiresAt, now)
          ),
          now
        );

        // Never hand work or credentials to an agent for a disabled connector or a job that waited too long.
        const queued = and(
          eq(privateAgentJobs.privateAgentId, auth.agent.id),
          eq(privateAgentJobs.organizationId, auth.agent.organizationId),
          eq(privateAgentJobs.jobClass, "sre_connector_query"),
          eq(privateAgentJobs.status, "queued")
        );
        await tx
          .update(privateAgentJobs)
          .set({ status: "timed_out", completedAt: now, errorCode: "queued_too_long" })
          .where(and(queued, lt(privateAgentJobs.createdAt, new Date(now.getTime() - MAX_QUEUED_AGE_MS))));
        await tx
          .update(privateAgentJobs)
          .set({ status: "failed", completedAt: now, errorCode: "connector_disabled" })
          .where(and(queued, sql`${privateAgentJobs.connectorId} IN (SELECT id FROM external_connectors WHERE status = 'disabled')`));
        // The connector was moved to another agent, organization or project after the job was queued.
        await tx
          .update(privateAgentJobs)
          .set({ status: "failed", completedAt: now, errorCode: "connector_reassigned" })
          .where(
            and(
              queued,
              sql`${privateAgentJobs.connectorId} IS NOT NULL`,
              sql`NOT EXISTS (SELECT 1 FROM external_connectors ec WHERE ec.id = ${privateAgentJobs.connectorId} AND ec.private_agent_id = ${auth.agent.id} AND ec.organization_id = ${privateAgentJobs.organizationId} AND (ec.project_id IS NULL OR ec.project_id = ${privateAgentJobs.projectId}))`
            )
          );

        const [job] = await tx
          .select()
          .from(privateAgentJobs)
          .where(
            and(
              eq(privateAgentJobs.privateAgentId, auth.agent.id),
              eq(privateAgentJobs.organizationId, auth.agent.organizationId),
              eq(privateAgentJobs.jobClass, "sre_connector_query"),
              eq(privateAgentJobs.status, "queued"),
              // A job of a soft-deleted project is never handed out; organization-level jobs (no project) stay eligible.
              notInDeletedProject(privateAgentJobs.projectId)
            )
          )
          .orderBy(asc(privateAgentJobs.createdAt))
          .limit(1);

        if (!job) {
          return null;
        }

        const leaseExpiresAt = new Date(now.getTime() + leaseTtlMs(job.jobSpec));
        const [updated] = await tx
          .update(privateAgentJobs)
          .set({
            status: "leased",
            leaseTokenHash,
            leaseExpiresAt,
            startedAt: now,
          })
          .where(
            and(
              eq(privateAgentJobs.id, job.id),
              eq(privateAgentJobs.status, "queued"),
              // Re-checked in the UPDATE itself so a concurrent disable or rotate cannot slip between check and lease.
              sql`EXISTS (SELECT 1 FROM private_agent_credentials c JOIN private_agents a ON a.id = c.private_agent_id WHERE c.id = ${auth.credential.id} AND c.revoked_at IS NULL AND a.status <> 'disabled')`
            )
          )
          .returning();

        await tx
          .update(privateAgents)
          .set({ lastHeartbeatAt: now, updatedAt: now })
          .where(and(eq(privateAgents.id, auth.agent.id), ne(privateAgents.status, "disabled")));
        await tx
          .update(privateAgentCredentials)
          .set({ lastUsedAt: now })
          .where(eq(privateAgentCredentials.id, auth.credential.id));

        return updated ?? null;
      });

      return leasedJob ? { leasedJob, leaseToken, leaseTokenHash } : null;
    };

    // Same filter as the lease select, so a probe hit is the only way an idle tick can lead to a lease.
    const hasQueuedWork = async () => {
      const rows = await db
        .select({ id: privateAgentJobs.id })
        .from(privateAgentJobs)
        .where(
          and(
            eq(privateAgentJobs.privateAgentId, auth.agent.id),
            eq(privateAgentJobs.organizationId, auth.agent.organizationId),
            eq(privateAgentJobs.jobClass, "sre_connector_query"),
            eq(privateAgentJobs.status, "queued"),
            notInDeletedProject(privateAgentJobs.projectId) // same filter as the lease select, or a deleted project's job wakes every tick
          )
        )
        .limit(1);
      return rows.length > 0;
    };

    const deadline = Date.now() + parsedBody.waitMs;
    let leased = await tryLeaseJob();
    let lastFullCheck = Date.now();
    // An agent that restarted has closed this request: a job leased for it would be lost until the lease ends.
    while (!leased && Date.now() < deadline && !request.signal.aborted) {
      await sleep(Math.min(LONG_POLL_INTERVAL_MS, deadline - Date.now()));
      // Every lease still goes through tryLeaseJob, which re-checks the credential, so a revoked credential
      // never leases; the skipped ticks only delay requeueing expired leases and failing stale jobs by <= FULL_CHECK_INTERVAL_MS.
      if (Date.now() - lastFullCheck >= FULL_CHECK_INTERVAL_MS || (await hasQueuedWork())) {
        lastFullCheck = Date.now();
        if (!request.signal.aborted) leased = await tryLeaseJob();
      }
    }

    if (request.signal.aborted) {
      if (leased) {
        await db
          .update(privateAgentJobs)
          .set({ status: "queued", leaseTokenHash: null, leaseExpiresAt: null, startedAt: null })
          .where(and(eq(privateAgentJobs.id, leased.leasedJob.id), eq(privateAgentJobs.leaseTokenHash, leased.leaseTokenHash)));
      }
      return NextResponse.json({ job: null });
    }

    if (!leased) {
      await touchAgent(new Date());
      return NextResponse.json({ job: null });
    }

    const { leasedJob, leaseToken, leaseTokenHash } = leased;
    const failLeased = async (errorCode: string) => {
      await db
        .update(privateAgentJobs)
        .set({ status: "failed", completedAt: new Date(), errorCode })
        // Only while this lease holds: another poll may have taken the job over and finished it.
        .where(and(eq(privateAgentJobs.id, leasedJob.id), eq(privateAgentJobs.status, "leased"), eq(privateAgentJobs.leaseTokenHash, leaseTokenHash)));
      return NextResponse.json({ job: null });
    };

    const credentialRow = leasedJob.connectorId
      ? await db.query.externalConnectorCredentials.findFirst({
          where: eq(externalConnectorCredentials.connectorId, leasedJob.connectorId),
          orderBy: desc(externalConnectorCredentials.updatedAt),
        })
      : null;
    if (credentialRow?.expiresAt && credentialRow.expiresAt <= new Date()) {
      // Never hand an expired secret to the agent; fail the job so the investigation can proceed without it.
      return failLeased("connector_credential_expired");
    }

    let credential = null;
    if (credentialRow) {
      try {
        credential = {
          credentialType: credentialRow.credentialType,
          value: decryptConnectorCredential(credentialRow.encryptedCredential, {
            organizationId: leasedJob.organizationId,
            projectId: leasedJob.projectId,
            connectorId: leasedJob.connectorId ?? "",
          }),
        };
      } catch (error) {
        logger.error({ error, connectorId: leasedJob.connectorId }, "Stored connector credential cannot be read");
        return failLeased("connector_credential_unreadable");
      }
    }

    // MCP jobs are stored with the query-redacted endpoint; the agent dials the full URL from the credential.
    const fullEndpoint = credential?.value?.endpointUrl;
    const isMcp = leasedJob.jobSpec?.connectorType === "mcp";
    const storedEndpoint = leasedJob.jobSpec?.endpointUrl;
    // Only the redacted form is unrecoverable; a job queued before redaction still holds its full URL and leases as is.
    const storedIsRedacted =
      typeof storedEndpoint === "string" && storedEndpoint.includes("?") && redactEndpointQuery(storedEndpoint) === storedEndpoint;
    if (isMcp && storedIsRedacted && typeof fullEndpoint !== "string") {
      // The stored URL is query-redacted and the key is gone: the agent could only dial a broken endpoint.
      return failLeased("mcp_endpoint_missing");
    }
    const mcpOperation = (leasedJob.jobSpec?.filters as { mcp?: { kind?: string; tool?: string; arguments?: Record<string, unknown>; inputSchema?: unknown; automatic?: boolean } } | undefined)?.mcp;
    const connector = isMcp && leasedJob.connectorId
      ? await db.query.externalConnectors.findFirst({
          where: eq(externalConnectors.id, leasedJob.connectorId),
          columns: { config: true },
        })
      : undefined;
    // Moved to another server since queueing: the old address must not receive the new server's key.
    const moved = [storedEndpoint, fullEndpoint ?? storedEndpoint].some((endpoint) => !sameMcpServer(endpoint, connector?.config?.endpointUrl));
    // The query can pick the server and the job no longer holds it, so a changed address makes the job stale even when it changes back later.
    const hasQuery = (endpoint: unknown) => typeof endpoint === "string" && endpoint.includes("?");
    const queryChanged =
      hasQuery(storedEndpoint) !== hasQuery(connector?.config?.endpointUrl) ||
      (storedIsRedacted && !!credentialRow && credentialRow.updatedAt > leasedJob.createdAt);
    if (isMcp && leasedJob.connectorId && (moved || queryChanged)) {
      return failLeased("mcp_server_changed");
    }
    if (isMcp && mcpOperation?.kind === "call_tool" && leasedJob.connectorId) {
      // Re-check against the connector as it is now: the tool may have been removed or flagged destructive since queueing.
      const current = connector && resolveMcpToolCall(connector.config, mcpOperation.tool ?? "", mcpOperation.arguments ?? {}, { automatic: mcpOperation.automatic === true });
      // An admin-fixed value or the approved schema that changed since queueing also makes the queued call stale.
      if (
        !current?.ok ||
        !isDeepStrictEqual(current.arguments, mcpOperation.arguments ?? {}) ||
        (mcpOperation.inputSchema !== undefined && !isDeepStrictEqual(current.tool.inputSchema, mcpOperation.inputSchema))
      ) {
        return failLeased("mcp_tool_not_allowed");
      }
    }
    const jobSpec =
      isMcp && typeof fullEndpoint === "string"
        ? { ...leasedJob.jobSpec, endpointUrl: fullEndpoint }
        : leasedJob.jobSpec;

    return NextResponse.json({
      job: {
        id: leasedJob.id,
        jobClass: leasedJob.jobClass,
        connectorId: leasedJob.connectorId,
        projectId: leasedJob.projectId,
        jobSpec,
        jobSpecHash: leasedJob.jobSpecHash,
        policyDecisionHash: leasedJob.policyDecisionHash,
        leaseExpiresAt: (leasedJob.leaseExpiresAt ?? new Date(Date.now() + leaseTtlMs(leasedJob.jobSpec))).toISOString(),
        credential,
      },
      leaseToken,
    });
  } catch (error) {
    logger.error({ error }, "Private Agent job lease failed");
    return NextResponse.json({ error: "Failed to lease job" }, { status: 500 });
  }
}
