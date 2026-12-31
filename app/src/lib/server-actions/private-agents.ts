import "server-only";

import crypto from "node:crypto";
import { and, count, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { externalConnectors, privateAgentCredentials, privateAgentJobs, privateAgents } from "@/db/schema";
import { logAuditEvent } from "@/lib/audit-logger";
import { effectivePrivateAgentStatus } from "@/lib/private-agents/agent-registry";
import { buildPrivateAgentRegistrationMetadata } from "@/lib/private-agents/registration-token";
import { PROJECT_MISMATCH_MESSAGE, requireProjectContext, type ProjectAuthContext } from "@/lib/project-context";
import { checkPermissionWithContext, isImpersonatedSession } from "@/lib/rbac/middleware";
import { hashApiKey } from "@/lib/security/api-key-hash";
import { db } from "@/utils/db";

import { permissionDeniedResult } from "@/lib/deletion/org-state";
import { requeueInterruptedJobs } from "@/lib/sre/private-agent-job-requeue";
const privateAgentInputSchema = z.object({
  name: z.string().trim().min(1, "Title is required").max(100),
  region: z.string().trim().max(50).optional().nullable(),
  networkLabel: z.string().trim().max(100).optional().nullable(),
  projectScoped: z.boolean().default(true),
});

const privateAgentIdSchema = z.object({
  id: z.string().guid(),
});

export type PrivateAgentListItem = {
  id: string;
  name: string;
  status: "pending" | "connected" | "disconnected" | "unhealthy" | "disabled";
  version: string | null;
  agentMode: "connector_proxy" | "execution_worker" | "hybrid";
  supportsSreConnectors: boolean;
  region: string | null;
  networkLabel: string | null;
  lastHeartbeatAt: Date | null;
  lastError: string | null;
  projectScoped: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type PrivateAgentActionResult =
  | {
      success: true;
      agent: PrivateAgentListItem;
      registrationToken?: string;
      message: string;
    }
  | { success: false; error: string; fieldErrors?: Record<string, string[]> };

function normalizeOptional(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function formatValidationErrors(error: z.ZodError) {
  const flattened = error.flatten().fieldErrors;
  return Object.fromEntries(
    Object.entries(flattened).filter(([, errors]) => Array.isArray(errors) && errors.length > 0)
  ) as Record<string, string[]>;
}

function generateRegistrationToken() {
  return `scpa_${crypto.randomBytes(32).toString("hex")}`;
}

function normalizeAgent(row: typeof privateAgents.$inferSelect): PrivateAgentListItem {
  return {
    id: row.id,
    name: row.name,
    status: effectivePrivateAgentStatus(row),
    version: row.version,
    agentMode: row.agentMode,
    supportsSreConnectors: row.supportsSreConnectors,
    region: row.region,
    networkLabel: row.networkLabel,
    lastHeartbeatAt: row.lastHeartbeatAt,
    lastError: row.lastError,
    projectScoped: Boolean(row.projectId),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function requireConnectorConfigurationPermission() {
  const context = await requireProjectContext();
  const canConfigure = checkPermissionWithContext("sre_connector", "configure", {
    userId: context.userId,
    organizationId: context.organizationId,
    orgPendingDeletion: context.orgPendingDeletion,
    project: context.project,
  });

  if (!canConfigure) {
    return { ...context, allowed: false as const };
  }

  return { ...context, allowed: true as const };
}

// Org-wide agents serve every project, so managing them needs org-level rights.
function canManageOrgWide(context: { userId: string; organizationId: string; orgPendingDeletion: boolean; project: ProjectAuthContext["project"] }) {
  return checkPermissionWithContext("organization", "update", {
    userId: context.userId,
    organizationId: context.organizationId,
    orgPendingDeletion: context.orgPendingDeletion,
    project: context.project,
  });
}

export async function getPrivateAgents(requestContext?: ProjectAuthContext): Promise<
  | { success: true; agents: PrivateAgentListItem[] }
  | { success: false; error: string; agents: [] }
> {
  try {
    const { userId, organizationId, orgPendingDeletion, project } = requestContext ?? await requireProjectContext();
    const canView = checkPermissionWithContext("sre_connector", "view", { userId, organizationId, orgPendingDeletion, project });

    if (!canView) {
      return { success: false, error: "Insufficient permissions to view Private Agents", agents: [] };
    }

    const agents = await db
      .select()
      .from(privateAgents)
      .where(
        and(
          eq(privateAgents.organizationId, organizationId),
          or(eq(privateAgents.projectId, project.id), isNull(privateAgents.projectId))
        )
      )
      .orderBy(desc(privateAgents.updatedAt));

    return { success: true, agents: agents.map(normalizeAgent) };
  } catch (error) {
    console.error("Error fetching Private Agents:", error);
    return { success: false, error: "Failed to fetch Private Agents", agents: [] };
  }
}

export async function registerPrivateAgent(input: z.infer<typeof privateAgentInputSchema>, expectedProjectId?: string): Promise<PrivateAgentActionResult> {
  try {
    const parsed = privateAgentInputSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid Private Agent data", fieldErrors: formatValidationErrors(parsed.error) };
    }

    const context = await requireConnectorConfigurationPermission();
    if (expectedProjectId && expectedProjectId !== context.project.id) return { success: false, error: PROJECT_MISMATCH_MESSAGE };
    if (!context.allowed) {
      return await permissionDeniedResult(context.organizationId, "Insufficient permissions to register Private Agents");
    }
    // The registration token outlives the session and is attributed to the impersonated user.
    if (await isImpersonatedSession()) {
      return { success: false, error: "Private Agents cannot be registered while impersonating a user" };
    }

    if (!parsed.data.projectScoped && !canManageOrgWide(context)) {
      return { success: false, error: "Organization-level permission is required to register org-wide Private Agents" };
    }

    const token = generateRegistrationToken();
    const tokenHash = hashApiKey(token);
    const now = new Date();

    const agent = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(privateAgents)
        .values({
          organizationId: context.organizationId,
          projectId: parsed.data.projectScoped ? context.project.id : null,
          name: parsed.data.name,
          status: "pending",
          registrationTokenHash: tokenHash,
          agentMode: "connector_proxy",
          supportsSreConnectors: true,
          supportsHttpMonitoring: false,
          supportsPlaywright: false,
          supportsK6: false,
          supportsNetworkChecks: false,
          region: normalizeOptional(parsed.data.region),
          networkLabel: normalizeOptional(parsed.data.networkLabel),
          metadata: buildPrivateAgentRegistrationMetadata({}, now),
          createdByUserId: context.userId,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return created;
    });

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "private_agent_registered",
      resource: "private_agent",
      resourceId: agent.id,
      metadata: {
        projectId: context.project.id,
        agentName: agent.name,
        projectScoped: Boolean(agent.projectId),
      },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/private-agents");
    revalidatePath("/org-admin/integrations");
    return {
      success: true,
      agent: normalizeAgent(agent),
      registrationToken: token,
      message: "Private Agent registered. Copy the short-lived registration token now; it will not be shown again.",
    };
  } catch (error) {
    console.error("Error registering Private Agent:", error);
    return { success: false, error: "Failed to register Private Agent" };
  }
}

export async function rotatePrivateAgentToken(input: z.infer<typeof privateAgentIdSchema>): Promise<PrivateAgentActionResult> {
  try {
    const parsed = privateAgentIdSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid Private Agent ID" };
    }

    const context = await requireConnectorConfigurationPermission();
    if (!context.allowed) {
      return await permissionDeniedResult(context.organizationId, "Insufficient permissions to rotate Private Agent tokens");
    }
    // A rotated token becomes a runtime credential that outlives the impersonated session.
    if (await isImpersonatedSession()) {
      return { success: false, error: "Private Agent tokens cannot be rotated while impersonating a user" };
    }

    const current = await db.query.privateAgents.findFirst({
      where: and(
        eq(privateAgents.id, parsed.data.id),
        eq(privateAgents.organizationId, context.organizationId),
        or(eq(privateAgents.projectId, context.project.id), isNull(privateAgents.projectId))
      ),
    });

    if (!current || current.status === "disabled") {
      return { success: false, error: "Private Agent not found or disabled" };
    }

    if (!current.projectId && !canManageOrgWide(context)) {
      return { success: false, error: "Organization-level permission is required to rotate org-wide Private Agents" };
    }

    const token = generateRegistrationToken();
    const tokenHash = hashApiKey(token);
    const now = new Date();

    const agent = await db.transaction(async (tx) => {
      // The status guard is in the UPDATE so a concurrent disable cannot be undone by a rotate.
      const [updated] = await tx
        .update(privateAgents)
        .set({
          registrationTokenHash: tokenHash,
          status: "pending",
          registeredAt: null,
          connectedAt: null,
          // A fresh token has not connected yet; a stale heartbeat would show "Heartbeat missed".
          lastHeartbeatAt: null,
          metadata: buildPrivateAgentRegistrationMetadata(current.metadata, now),
          updatedAt: now,
        })
        .where(and(eq(privateAgents.id, current.id), ne(privateAgents.status, "disabled")))
        .returning();

      if (!updated) return null;

      await tx
        .update(privateAgentCredentials)
        .set({ revokedAt: now, revocationReason: "rotated", revokedByUserId: context.userId })
        .where(and(eq(privateAgentCredentials.privateAgentId, current.id), isNull(privateAgentCredentials.revokedAt)));

      // The old agent can no longer return these results; the new one takes the jobs instead of waiting for the lease to end.
      await requeueInterruptedJobs(
        tx,
        and(eq(privateAgentJobs.privateAgentId, current.id), inArray(privateAgentJobs.status, ["leased", "running"])),
        now,
      );

      return updated;
    });

    if (!agent) {
      return { success: false, error: "Private Agent not found or disabled" };
    }

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "private_agent_token_rotated",
      resource: "private_agent",
      resourceId: agent.id,
      metadata: { projectId: context.project.id, agentName: agent.name },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/private-agents");
    return {
      success: true,
      agent: normalizeAgent(agent),
      registrationToken: token,
      message: "Private Agent registration token rotated. Copy the short-lived token now; it will not be shown again.",
    };
  } catch (error) {
    console.error("Error rotating Private Agent token:", error);
    return { success: false, error: "Failed to rotate Private Agent token" };
  }
}

export async function disablePrivateAgent(input: z.infer<typeof privateAgentIdSchema>): Promise<PrivateAgentActionResult> {
  try {
    const parsed = privateAgentIdSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid Private Agent ID" };
    }

    const context = await requireConnectorConfigurationPermission();
    if (!context.allowed) {
      return await permissionDeniedResult(context.organizationId, "Insufficient permissions to disable Private Agents");
    }

    const agent = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(privateAgents)
        // Disabled is terminal: drop the registration token so it can no longer be exchanged.
        .set({ status: "disabled", registrationTokenHash: null, disabledAt: new Date(), updatedAt: new Date() })
        .where(
          and(
            eq(privateAgents.id, parsed.data.id),
            eq(privateAgents.organizationId, context.organizationId),
            canManageOrgWide(context)
              ? or(eq(privateAgents.projectId, context.project.id), isNull(privateAgents.projectId))
              : eq(privateAgents.projectId, context.project.id)
          )
        )
        .returning();

      if (updated) {
        await tx
          .update(privateAgentCredentials)
          .set({ revokedAt: new Date(), revocationReason: "agent_disabled", revokedByUserId: context.userId })
          .where(and(eq(privateAgentCredentials.privateAgentId, updated.id), isNull(privateAgentCredentials.revokedAt)));

        await tx
          .update(privateAgentJobs)
          .set({ status: "failed", completedAt: new Date(), errorCode: "agent_disabled" })
          .where(
            and(
              eq(privateAgentJobs.privateAgentId, updated.id),
              inArray(privateAgentJobs.status, ["queued", "leased", "running"]),
            ),
          );
      }

      return updated;
    });

    if (!agent) {
      return { success: false, error: "Private Agent not found or access denied" };
    }

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "private_agent_disabled",
      resource: "private_agent",
      resourceId: agent.id,
      metadata: { projectId: context.project.id, agentName: agent.name },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/private-agents");
    revalidatePath("/org-admin/integrations");
    return { success: true, agent: normalizeAgent(agent), message: "Private Agent disabled" };
  } catch (error) {
    console.error("Error disabling Private Agent:", error);
    return { success: false, error: "Failed to disable Private Agent" };
  }
}

export type PrivateAgentDeleteResult = { success: true; message: string } | { success: false; error: string };

/** Removes the agent with its credentials, heartbeats and job history. Refused while a connector still routes through it. */
export async function deletePrivateAgent(input: z.infer<typeof privateAgentIdSchema>): Promise<PrivateAgentDeleteResult> {
  try {
    const parsed = privateAgentIdSchema.safeParse(input);
    if (!parsed.success) {
      return { success: false, error: "Invalid Private Agent ID" };
    }

    const context = await requireConnectorConfigurationPermission();
    // Configure lets editors disable an agent; removing it for good needs delete, like a connector.
    const canDelete =
      context.allowed &&
      checkPermissionWithContext("sre_connector", "delete", {
        userId: context.userId,
        organizationId: context.organizationId,
        orgPendingDeletion: context.orgPendingDeletion,
        project: context.project,
      });
    if (!canDelete) {
      return await permissionDeniedResult(context.organizationId, "Insufficient permissions to delete Private Agents");
    }

    const result = await db.transaction(async (tx) => {
      const [agent] = await tx
        .select({ id: privateAgents.id, name: privateAgents.name })
        .from(privateAgents)
        .where(
          and(
            eq(privateAgents.id, parsed.data.id),
            eq(privateAgents.organizationId, context.organizationId),
            canManageOrgWide(context)
              ? or(eq(privateAgents.projectId, context.project.id), isNull(privateAgents.projectId))
              : eq(privateAgents.projectId, context.project.id)
          )
        )
        .for("update");
      if (!agent) return { kind: "missing" as const };

      // Connectors in any project of the org may route through an org-wide agent.
      const [{ value: connectorCount }] = await tx
        .select({ value: count() })
        .from(externalConnectors)
        .where(and(eq(externalConnectors.privateAgentId, agent.id), eq(externalConnectors.organizationId, context.organizationId)));
      if (connectorCount > 0) return { kind: "in_use" as const, connectorCount };

      await tx.delete(privateAgentJobs).where(eq(privateAgentJobs.privateAgentId, agent.id));
      await tx.delete(privateAgents).where(eq(privateAgents.id, agent.id));
      return { kind: "deleted" as const, agent };
    });

    if (result.kind === "missing") {
      return { success: false, error: "Private Agent not found or access denied" };
    }
    if (result.kind === "in_use") {
      // Counted org-wide, so some may be in projects the caller is not looking at.
      const error = result.connectorCount === 1
        ? "1 integration in this organization uses this Private Agent. Delete it first."
        : `${result.connectorCount} integrations in this organization use this Private Agent. Delete them first.`;
      return { success: false, error };
    }

    await logAuditEvent({
      userId: context.userId,
      organizationId: context.organizationId,
      action: "private_agent_deleted",
      resource: "private_agent",
      resourceId: result.agent.id,
      metadata: { projectId: context.project.id, agentName: result.agent.name },
      success: true,
    });

    revalidatePath("/org-admin");
    revalidatePath("/org-admin/private-agents");
    return { success: true, message: "Private Agent deleted" };
  } catch (error) {
    console.error("Error deleting Private Agent:", error);
    return { success: false, error: "Failed to delete Private Agent" };
  }
}
