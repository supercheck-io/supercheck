import { liveMonitor } from "@/lib/deletion/visibility";
import { getRawResultRetention } from "@/lib/monitor-result-retention";
import { monitorConfigForRead, monitorResultForRead, monitorTargetForRead } from "@/lib/monitor-read-config";
import { Metadata } from "next";
import { cache } from "react";
import { AlertCircle } from "lucide-react";
import {
  MonitorDetailClient,
  MonitorWithResults,
  MonitorResultItem,
} from "@/components/monitors/monitor-detail-client";
import { db } from "@/utils/db";
import {
  monitors,
  monitorResults,
  projects,
  MonitorStatus as DBMoniotorStatusType,
  MonitorType as DBMonitorType,
  MonitorResultStatus as DBMonitorResultStatusType,
} from "@/db/schema";
import { and, eq, desc } from "drizzle-orm";
import { hasPermissionForUser, requireAuth } from "@/lib/rbac/middleware";
import { isUuid } from "@/lib/uuid";
import { requireSignIn } from "../../require-sign-in";

// Limit for chart data only - keep small for performance
const chartResultsLimit = 100;

type MonitorDetailsPageProps = {
  params: Promise<{
    id: string;
  }>;
  /** `report`: the check's execution whose report opens at once. */
  searchParams: Promise<{ report?: string | string[] }>;
};

// Direct server-side data fetching function
// cache: generateMetadata and the page both need it; one load per request.
const getMonitorDetailsDirectly = cache(async (
  id: string
): Promise<MonitorWithResults | null> => {
  try {
    const { userId } = await requireAuth();

    const monitorData = await db
      .select({
        id: monitors.id,
        name: monitors.name,
        target: monitors.target,
        type: monitors.type,
        enabled: monitors.enabled,
        frequencyMinutes: monitors.frequencyMinutes,
        status: monitors.status,
        createdAt: monitors.createdAt,
        updatedAt: monitors.updatedAt,
        lastCheckAt: monitors.lastCheckAt,
        config: monitors.config,
        alertConfig: monitors.alertConfig,
        projectId: monitors.projectId,
        organizationId: monitors.organizationId,
        projectName: projects.name,
      })
      .from(monitors)
      .leftJoin(projects, eq(monitors.projectId, projects.id))
      .where(and(eq(monitors.id, id), liveMonitor()))
      .limit(1);

    if (!monitorData || monitorData.length === 0) {
      return null;
    }

    const monitor = monitorData[0];
    if (!monitor.organizationId || !monitor.projectId) return null;
    const permissionScope = { organizationId: monitor.organizationId, projectId: monitor.projectId };
    // Retention is read alongside the permission checks; it is only used after the view check passes.
    const [canView, canUpdate, resultRetention] = await Promise.all([
      hasPermissionForUser(userId, "monitor", "view", permissionScope),
      hasPermissionForUser(userId, "monitor", "update", permissionScope),
      getRawResultRetention(monitor.organizationId),
    ]);
    if (!canView) return null;


    const recentResultsData = await db
      .select()
      .from(monitorResults)
      .where(eq(monitorResults.monitorId, id))
      .orderBy(desc(monitorResults.checkedAt))
      .limit(chartResultsLimit);

    // Map DB results to MonitorResultItem structure for charts only
    const mappedRecentResults: MonitorResultItem[] = recentResultsData.map(
      (r) => ({
        id: r.id,
        monitorId: r.monitorId,
        checkedAt: r.checkedAt
          ? new Date(r.checkedAt).toISOString()
          : new Date().toISOString(),
        status: r.status as DBMonitorResultStatusType,
        responseTimeMs: r.responseTimeMs,
        details: monitorResultForRead(r).details,
        isUp: r.isUp,
        isStatusChange: r.isStatusChange,
        executionGroupId: r.executionGroupId ?? undefined,
        testExecutionId: r.testExecutionId ?? undefined,
        testReportS3Url: monitorResultForRead(r).testReportS3Url ?? undefined,
        location: r.location ?? null,
      })
    );

    const frequencyMinutes = monitor.frequencyMinutes ?? 0;

    const transformedMonitor: MonitorWithResults = {
      id: monitor.id,
      name: monitor.name,
      url: monitorTargetForRead(monitor.target, canUpdate),
      target: monitorTargetForRead(monitor.target, canUpdate),
      type: monitor.type as DBMonitorType,
      enabled: monitor.enabled,
      frequencyMinutes,
      status: monitor.status as DBMoniotorStatusType,
      active: monitor.status !== "paused",
      createdAt: monitor.createdAt
        ? new Date(monitor.createdAt).toISOString()
        : undefined,
      updatedAt: monitor.updatedAt
        ? new Date(monitor.updatedAt).toISOString()
        : undefined,
      lastCheckedAt: monitor.lastCheckAt
        ? new Date(monitor.lastCheckAt).toISOString()
        : undefined,
      responseTime: mappedRecentResults[0]?.responseTimeMs ?? undefined,
      uptime: undefined,
      recentResults: mappedRecentResults,
      config: monitorConfigForRead(monitor.config, canUpdate) ?? undefined,
      alertConfig: monitor.alertConfig || undefined,
      projectName: monitor.projectName || undefined,
      resultRetention,
    };

    return transformedMonitor;
  } catch (error) {
    console.error(`Error in getMonitorDetailsDirectly for ${id}:`, error);
    throw error;
  }
});

export async function generateMetadata({
  params,
}: MonitorDetailsPageProps): Promise<Metadata> {
  const { id } = await params;
  // Signed out: the page itself sends the person to sign in.
  const monitor = await getMonitorDetailsDirectly(id).catch(() => null);
  if (!monitor) {
    return {
      title: "Monitor Not Found | Supercheck",
    };
  }
  return {
    title: "Monitor Details | Supercheck",
    description: "Details and results for monitor",
  };
}

// Separate component for not found state
function MonitorNotFound() {
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] px-4">
      <div className="flex flex-col items-center text-center">
        <AlertCircle className="h-16 w-16 text-amber-500 mb-4" />
        <h1 className="text-3xl font-bold mb-2">Monitor Not Found</h1>
        <p className="text-muted-foreground mb-6">
          This monitor is unavailable or you do not have access to view it.
        </p>
      </div>
    </div>
  );
}

// Separate component for error state
function MonitorError() {
  return (
    <div className="flex flex-col items-center justify-center min-h-[60vh] px-4">
      <div className="flex flex-col items-center text-center">
        <AlertCircle className="h-16 w-16 text-red-500 mb-4" />
        <h1 className="text-3xl font-bold mb-2">Error Loading Monitor</h1>
        <p className="text-muted-foreground">
          Unable to load this monitor. It may not exist or you may not have
          permission to view it.
        </p>
      </div>
    </div>
  );
}

export default async function NotificationMonitorDetailsPage({
  params,
  searchParams,
}: MonitorDetailsPageProps) {
  const { id } = await params;
  const { report } = await searchParams;
  const executionId = typeof report === "string" && isUuid(report) ? report : null;
  await requireSignIn(`/notification-monitor/${id}${executionId ? `?report=${executionId}` : ""}`);

  let monitorWithData;
  let openReportOf: string | null = null;
  let hasError = false;

  try {
    monitorWithData = await getMonitorDetailsDirectly(id);
    // Only a report of this monitor: the address could name another one the person may see.
    if (monitorWithData && executionId) {
      const [check] = await db
        .select({ id: monitorResults.id })
        .from(monitorResults)
        .where(and(eq(monitorResults.testExecutionId, executionId), eq(monitorResults.monitorId, id)))
        .limit(1);
      if (check) openReportOf = executionId;
    }
  } catch (error) {
    console.error("Error loading notification monitor:", error);
    hasError = true;
  }

  if (hasError) {
    return <MonitorError />;
  }

  if (!monitorWithData) {
    return <MonitorNotFound />;
  }

  return (
    <div className="w-full max-w-full">
      <MonitorDetailClient
        monitor={monitorWithData}
        isNotificationView={true}
        openReportOf={openReportOf}
      />
    </div>
  );
}
