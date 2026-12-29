import { isUuid } from "@/lib/uuid";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import {
  notificationProviders,
  notificationProvidersInsertSchema,
  monitorNotificationSettings,
  jobNotificationSettings,
  monitors,
  jobs,
  alertHistory,
  type PlainNotificationProviderConfig,
} from "@/db/schema";
import { eq, and, count, sql } from "drizzle-orm";
import { loadChannelUsage } from "@/lib/notification-providers/channel-usage";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import {
  decryptNotificationProviderConfig,
  encryptNotificationProviderConfig,
  mergeNotificationProviderConfig,
  sanitizeConfigForClient,
} from "@/lib/notification-providers/crypto";
import { dropReplacedPresetTemplate } from "@/lib/notification-providers/webhook-presets";
import {
  normalizeProviderConfig,
  validateProviderConfig,
} from "@/lib/notification-providers/validation";
import type { NotificationProviderType } from "@/db/schema";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { logAuditEvent } from "@/lib/audit-logger";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { latestDate, loadIncidentDeliveryLastUsed } from "@/lib/notification-providers/channel-health";

const MAX_BODY_BYTES = 256 * 1024;
// Name, type and ids only: never the config, which holds secrets.
const auditProvider = (
  action: "notification_provider_updated" | "notification_provider_deleted",
  userId: string,
  organizationId: string,
  project: { id: string; name: string },
  provider: { id: string; name: string; type: string },
) =>
  logAuditEvent({
    userId,
    organizationId,
    action,
    resource: "notification_provider",
    resourceId: provider.id,
    metadata: { providerName: provider.name, providerType: provider.type, projectId: project.id, projectName: project.name },
    success: true,
  });

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const authContext = await requireAuthContext();
    const { project, organizationId } = authContext;

    // PERFORMANCE: Use checkPermissionWithContext to avoid duplicate DB queries
    const canView = checkPermissionWithContext("notification", "view", authContext);

    if (!canView) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Notification provider not found" }, { status: 404 });
    const [provider] = await db
      .select()
      .from(notificationProviders)
      .where(
        and(
          eq(notificationProviders.id, id),
          eq(notificationProviders.organizationId, organizationId),
          eq(notificationProviders.projectId, project.id)
        )
      );

    if (!provider) {
      return NextResponse.json(
        { error: "Notification provider not found" },
        { status: 404 }
      );
    }

    const decryptedConfig = decryptNotificationProviderConfig(
      provider.config,
      provider.projectId ?? undefined
    );
    const { sanitizedConfig, maskedFields } = sanitizeConfigForClient(
      provider.type as NotificationProviderType,
      decryptedConfig,
      { canEdit: checkPermissionWithContext("notification", "update", authContext) }
    );

    // Last used: newest alert delivery or incident-policy page (reminder/escalation)
    const lastAlert = await db
      .select({ sentAt: alertHistory.sentAt })
      .from(alertHistory)
      .where(sql`alert_history.provider = ${provider.id}::text and alert_history.sent_at is not null`)
      // NULLS LAST matches alert_history_provider_sent_at_idx (see channel-health.ts).
      .orderBy(sql`${alertHistory.sentAt} desc nulls last`)
      .limit(1);

    const policyLastUsed = (await loadIncidentDeliveryLastUsed(project.id, [provider.id])).get(provider.id);

    const enhancedProvider = {
      ...provider,
      config: sanitizedConfig,
      maskedFields,
      lastUsed: latestDate(lastAlert[0]?.sentAt, policyLastUsed),
    };

    return NextResponse.json(enhancedProvider);
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error fetching notification provider:", error);
    return NextResponse.json(
      { error: "Failed to fetch notification provider" },
      { status: 500 }
    );
  }
}

export async function PUT(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const authContext = await requireAuthContext();
    const originError = requireSessionSameOrigin(req, authContext.isCliAuth);
    if (originError) return originError;
    const { userId, project, organizationId } = authContext;

    const canUpdate = checkPermissionWithContext("notification", "update", authContext);

    if (!canUpdate) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to update notification providers");
    }

    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Notification provider not found" }, { status: 404 });
    const [existingProvider] = await db
      .select()
      .from(notificationProviders)
      .where(
        and(
          eq(notificationProviders.id, id),
          eq(notificationProviders.organizationId, organizationId),
          eq(notificationProviders.projectId, project.id)
        )
      );

    if (!existingProvider) {
      return NextResponse.json(
        { error: "Notification provider not found" },
        { status: 404 }
      );
    }

    let rawData;
    const read = await readJsonBody(req, MAX_BODY_BYTES);
    if (read instanceof NextResponse) return read;
    rawData = read.body;
    const transformedData = {
      ...rawData,
      name: rawData.name ?? existingProvider.name,
      type: rawData.type ?? existingProvider.type,
      organizationId,
      projectId: project.id,
      createdByUserId: existingProvider.createdByUserId ?? userId,
      // GET returns these as text, so a client that sends its copy back must not be refused for them.
      createdAt: undefined,
      updatedAt: undefined,
    };

    // If config is not provided in the update, preserve the existing config.
    // This allows partial updates (e.g., name-only) without requiring the
    // client to send back the full config (which may contain masked secrets).
    const hasConfigUpdate = rawData.config !== undefined;
    const providerTypeChanged = transformedData.type !== existingProvider.type;

    if (providerTypeChanged && !hasConfigUpdate) {
      return NextResponse.json(
        {
          error:
            "Changing a notification provider type requires a complete replacement config.",
        },
        { status: 400 }
      );
    }

    const validationResult =
      notificationProvidersInsertSchema.safeParse(
        hasConfigUpdate
          ? transformedData
          : {
              ...transformedData,
              // Use a placeholder for validation — we'll use existing config for the actual update
              config: { name: rawData.name ?? existingProvider.name },
            }
      );

    if (!validationResult.success) {
      return NextResponse.json(
        { error: "Invalid input", details: validationResult.error.format() },
        { status: 400 }
      );
    }

    const updateData = validationResult.data;

    // Only validate and re-encrypt config if it was explicitly provided
    if (hasConfigUpdate) {
      const plainConfig = (updateData.config ?? {}) as Record<string, unknown>;

      // Merge with the existing config so that sensitive fields omitted from
      // the update (e.g. webhook URLs stripped by `supercheck pull`) are
      // preserved instead of overwritten with empty/masked values.
      const existingPlainConfig = decryptNotificationProviderConfig(
        existingProvider.config,
        project.id
      );
      let mergedConfig: PlainNotificationProviderConfig;
      try {
        mergedConfig = providerTypeChanged
          ? (plainConfig as PlainNotificationProviderConfig)
          : mergeNotificationProviderConfig(
              updateData.type as NotificationProviderType,
              existingPlainConfig,
              plainConfig as PlainNotificationProviderConfig
            );
        if (!providerTypeChanged && updateData.type === "webhook") {
          dropReplacedPresetTemplate(existingPlainConfig, plainConfig, mergedConfig);
        }
        validateProviderConfig(
          updateData.type as NotificationProviderType,
          mergedConfig
        );
      } catch (validationError) {
        return NextResponse.json(
          {
            error:
              validationError instanceof Error
                ? validationError.message
                : "Invalid notification provider configuration",
          },
          { status: 400 }
        );
      }

      const normalizedConfig = normalizeProviderConfig(
        updateData.type as NotificationProviderType,
        mergedConfig,
      );

      const encryptedConfig = encryptNotificationProviderConfig(
        normalizedConfig as PlainNotificationProviderConfig,
        project.id
      );

      const [updatedProvider] = await db
        .update(notificationProviders)
        .set({
          name: updateData.name!,
          type: updateData.type as NotificationProviderType,
          config: encryptedConfig,
          ...(updateData.isEnabled !== undefined && { isEnabled: updateData.isEnabled }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(notificationProviders.id, id),
            eq(notificationProviders.organizationId, organizationId),
            eq(notificationProviders.projectId, project.id)
          )
        )
        .returning();
      // Deleted since it was read above.
      if (!updatedProvider) return NextResponse.json({ error: "Notification provider not found" }, { status: 404 });

      const decryptedConfig = decryptNotificationProviderConfig(
        updatedProvider.config,
        project.id
      );
      // PUT already required notification:update.
      const { sanitizedConfig, maskedFields } = sanitizeConfigForClient(
        updatedProvider.type as NotificationProviderType,
        decryptedConfig,
        { canEdit: true }
      );

      await auditProvider("notification_provider_updated", userId, organizationId, project, updatedProvider);

      return NextResponse.json({
        ...updatedProvider,
        config: sanitizedConfig,
        maskedFields,
      });
    } else {
      // Rename the decrypted config server-side so masked credentials remain intact. An enable/disable-only
      // update leaves the stored config untouched, so a provider whose config no longer decrypts can still be disabled.
      const renamed = updateData.name !== existingProvider.name;
      const renamedConfig = renamed
        ? {
            ...decryptNotificationProviderConfig(existingProvider.config, project.id),
            name: updateData.name!,
          }
        : null;
      const [updatedProvider] = await db
        .update(notificationProviders)
        .set({
          name: updateData.name!,
          type: updateData.type as NotificationProviderType,
          ...(renamedConfig && {
            config: encryptNotificationProviderConfig(renamedConfig as PlainNotificationProviderConfig, project.id),
          }),
          ...(updateData.isEnabled !== undefined && { isEnabled: updateData.isEnabled }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(notificationProviders.id, id),
            eq(notificationProviders.organizationId, organizationId),
            eq(notificationProviders.projectId, project.id)
          )
        )
        .returning();
      if (!updatedProvider) return NextResponse.json({ error: "Notification provider not found" }, { status: 404 });

      let decryptedConfig: PlainNotificationProviderConfig | null = null;
      try {
        decryptedConfig = decryptNotificationProviderConfig(updatedProvider.config, project.id);
      } catch (error) {
        // The toggle is saved; a stored config that no longer decrypts is reported, not a 500.
        if (renamedConfig) throw error;
        console.warn("Notification provider config could not be decrypted after update", { id });
      }
      const { sanitizedConfig, maskedFields } = decryptedConfig
        ? sanitizeConfigForClient(updatedProvider.type as NotificationProviderType, decryptedConfig, { canEdit: true })
        : { sanitizedConfig: {}, maskedFields: [] as string[] };

      await auditProvider("notification_provider_updated", userId, organizationId, project, updatedProvider);

      return NextResponse.json({
        ...updatedProvider,
        config: sanitizedConfig,
        maskedFields,
      });
    }
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error updating notification provider:", error);
    return NextResponse.json(
      { error: "Failed to update notification provider" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await context.params;
    const authContext = await requireAuthContext();
    const originError = requireSessionSameOrigin(req, authContext.isCliAuth);
    if (originError) return originError;
    const { userId, project, organizationId } = authContext;

    const canDelete = checkPermissionWithContext("notification", "delete", authContext);

    if (!canDelete) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to delete notification providers");
    }

    if (!isUuid((await context.params).id)) return NextResponse.json({ error: "Notification provider not found" }, { status: 404 });
    const [existingProvider] = await db
      .select()
      .from(notificationProviders)
      .where(
        and(
          eq(notificationProviders.id, id),
          eq(notificationProviders.organizationId, organizationId),
          eq(notificationProviders.projectId, project.id)
        )
      );

    if (!existingProvider) {
      return NextResponse.json(
        { error: "Notification provider not found" },
        { status: 404 }
      );
    }

    // Check if provider is in use by any monitors or jobs
    const [monitorUsage, jobUsage] = await Promise.all([
      db
        .select({ usageCount: count() })
        .from(monitorNotificationSettings)
        .innerJoin(monitors, eq(monitors.id, monitorNotificationSettings.monitorId))
        .where(and(eq(monitorNotificationSettings.notificationProviderId, id), liveMonitor())),
      db
        .select({ usageCount: count() })
        .from(jobNotificationSettings)
        .innerJoin(jobs, eq(jobs.id, jobNotificationSettings.jobId))
        .where(and(eq(jobNotificationSettings.notificationProviderId, id), liveJob())),
    ]);

    const monitorUsageCount = monitorUsage[0]?.usageCount ?? 0;
    const jobUsageCount = jobUsage[0]?.usageCount ?? 0;
    // A deleted channel would leave an on-call step or the incident policy sending to nobody.
    const channel = (await loadChannelUsage(project.id, [existingProvider.id])).get(existingProvider.id);

    if (monitorUsageCount > 0 || jobUsageCount > 0) {
      return NextResponse.json(
        {
          error: "Cannot delete notification provider",
          details: `This provider is currently used by ${monitorUsageCount} monitor(s) and ${jobUsageCount} job(s). Please remove it from all monitors and jobs before deleting.`,
        },
        { status: 400 }
      );
    }
    if (channel?.policy) {
      return NextResponse.json(
        { error: "Cannot delete notification provider", details: "The incident policy uses this channel. Remove it from the incident policy first." },
        { status: 400 }
      );
    }
    if (channel?.onCall) {
      return NextResponse.json(
        { error: "Cannot delete notification provider", details: "An on-call policy pages this channel. Remove it from the policy before deleting." },
        { status: 400 }
      );
    }

    const [deletedProvider] = await db
      .delete(notificationProviders)
      .where(
        and(
          eq(notificationProviders.id, id),
          eq(notificationProviders.organizationId, organizationId),
          eq(notificationProviders.projectId, project.id)
        )
      )
      .returning();

    if (!deletedProvider) {
      return NextResponse.json(
        { error: "Notification provider not found" },
        { status: 404 }
      );
    }

    await auditProvider("notification_provider_deleted", userId, organizationId, project, deletedProvider);

    return NextResponse.json({
      success: true,
      message: "Notification provider deleted successfully",
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error deleting notification provider:", error);
    return NextResponse.json(
      { error: "Failed to delete notification provider" },
      { status: 500 }
    );
  }
}
