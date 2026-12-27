import { liveMonitor } from "@/lib/deletion/visibility";
import { getRawResultRetention } from "@/lib/monitor-result-retention";
import { isOnFreePlan } from "@/lib/billing/free-plan";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { requireProjectContext } from "@/lib/project-context";
import { monitorConfigForRead, monitorResultForRead, monitorTargetForRead } from "@/lib/monitor-read-config";
import { heartbeatSummary } from "@/lib/heartbeat/state";
import { findOpenIncidentsByMonitor } from "@/lib/sre/incident-resources";
import { Metadata } from "next";
import { cache } from "react";
import { MonitorDetailClient, MonitorWithResults, MonitorResultItem } from "@/components/monitors/monitor-detail-client";
import { PageBreadcrumbs } from "@/components/page-breadcrumbs";
import { notFound } from "next/navigation";
import { db } from "@/utils/db";
import { isUuid } from "@/lib/uuid";
import {
  monitors,
  monitorResults,
  projects,
  MonitorStatus as DBMoniotorStatusType,
  MonitorType as DBMonitorType,
  MonitorResultStatus as DBMonitorResultStatusType,
} from "@/db/schema";
import { and, eq, desc } from "drizzle-orm";

// Limit for chart data only - keep small for performance
const chartResultsLimit = 100;

type MonitorDetailsPageProps = {
  params: Promise<{
    id: string;
  }>;
};

// Direct server-side data fetching function (replaces the old fetchMonitorWithResults that used HTTP fetch)
// cache: generateMetadata and the page both need it; one load per request.
const getMonitorDetailsDirectly = cache(async (id: string): Promise<MonitorWithResults | null> => {
  if (!isUuid(id)) return null;
  try {
    // Only the active project's monitors (checked below), like the results and stats APIs this page calls.
    const { userId, project } = await requireProjectContext();
    // Run both queries in parallel for faster initial page load
    const [monitorDataResult, recentResultsData] = await Promise.all([
      db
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
          lastStatusChangeAt: monitors.lastStatusChangeAt,
          config: monitors.config,
          alertConfig: monitors.alertConfig,
          // Runtime state only; the token columns are never selected here
          heartbeatState: monitors.heartbeatState,
          projectId: monitors.projectId,
          organizationId: monitors.organizationId,
          projectName: projects.name,
        })
        .from(monitors)
        .leftJoin(projects, eq(monitors.projectId, projects.id))
        .where(and(eq(monitors.id, id), liveMonitor()))
        .limit(1),

      // Only load limited results for charts and summary - table will use pagination API
      db
        .select()
        .from(monitorResults)
        .where(eq(monitorResults.monitorId, id))
        .orderBy(desc(monitorResults.checkedAt))
        .limit(chartResultsLimit),
    ]);

    if (!monitorDataResult || monitorDataResult.length === 0) {
      return null;
    }

    const monitor = monitorDataResult[0];
    if (!monitor.organizationId || !monitor.projectId) return null;
    if (monitor.projectId !== project.id) return null;
    const permissionScope = { organizationId: monitor.organizationId, projectId: monitor.projectId };
    // Retention is read alongside the permission checks; it is only used after the view check passes.
    const [canView, canUpdate, canViewIncidents, resultRetention, onFreePlan] = await Promise.all([
      hasPermissionForUser(userId, "monitor", "view", permissionScope),
      hasPermissionForUser(userId, "monitor", "update", permissionScope),
      hasPermissionForUser(userId, "sre_incident", "view", permissionScope),
      getRawResultRetention(monitor.organizationId),
      isOnFreePlan(monitor.organizationId),
    ]);
    if (!canView) return null;

    // null: this person may not view incidents, so nothing about them is sent.
    const openIncidents = canViewIncidents
      ? (await findOpenIncidentsByMonitor(permissionScope, [monitor.id])).get(monitor.id) ?? []
      : null;

    // Map DB results to MonitorResultItem structure for charts only
    const mappedRecentResults: MonitorResultItem[] = recentResultsData.map((r) => ({
      id: r.id,
      monitorId: r.monitorId,
      checkedAt: r.checkedAt ? new Date(r.checkedAt).toISOString() : new Date().toISOString(),
      status: r.status as DBMonitorResultStatusType,
      responseTimeMs: r.responseTimeMs,
      details: monitorResultForRead(r).details,
      isUp: r.isUp,
      isStatusChange: r.isStatusChange,
      executionGroupId: r.executionGroupId ?? undefined,
      testExecutionId: r.testExecutionId ?? undefined,
      testReportS3Url: monitorResultForRead(r).testReportS3Url ?? undefined,
      location: r.location ?? null,
    }));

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
      active: monitor.status !== 'paused',
      createdAt: monitor.createdAt ? new Date(monitor.createdAt).toISOString() : undefined,
      updatedAt: monitor.updatedAt ? new Date(monitor.updatedAt).toISOString() : undefined,
      lastCheckedAt: monitor.lastCheckAt ? new Date(monitor.lastCheckAt).toISOString() : undefined,
      lastStatusChangeAt: monitor.lastStatusChangeAt ? new Date(monitor.lastStatusChangeAt).toISOString() : null,
      responseTime: mappedRecentResults[0]?.responseTimeMs ?? undefined,
      uptime: undefined,
      recentResults: mappedRecentResults,
      config: monitorConfigForRead(monitor.config, canUpdate) ?? undefined,
      alertConfig: monitor.alertConfig || undefined,
      projectName: monitor.projectName || undefined,
      heartbeat: heartbeatSummary({ ...monitor, frequencyMinutes }),
      resultRetention,
      onFreePlan,
      openIncidents,
    };

    return transformedMonitor;

  } catch (error) {
    console.error(`Error in getMonitorDetailsDirectly for ${id}:`, error);
    throw error; // Re-throw to be caught by Next.js error handling
  }
});

export async function generateMetadata({ params }: MonitorDetailsPageProps): Promise<Metadata> {
  const { id } = await params; // Wait for params to resolve
  const monitor = await getMonitorDetailsDirectly(id);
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


export default async function MonitorDetailsPage({ params }: MonitorDetailsPageProps) {
  const { id } = await params; // Wait for params to resolve
  const monitorWithData = await getMonitorDetailsDirectly(id);

  if (!monitorWithData) {
    notFound();
  }

  const breadcrumbs = [
    { label: "Home", href: "/" },
    { label: "Monitors", href: "/monitors" },
    { label: monitorWithData.name && monitorWithData.name.length > 30 ? `${monitorWithData.name?.substring(0, 30)}...` : monitorWithData.name || id, isCurrentPage: true },
  ];

  return (
    // Every monitor fits the window on desktop (no page scrollbar): the results table pages to the rows that fit.
    <div data-fit-viewport className="flex min-h-0 flex-1 flex-col lg:min-h-[600px]">
      <PageBreadcrumbs items={breadcrumbs} />
      <div className="m-4 flex min-h-0 flex-1 flex-col">
        <MonitorDetailClient monitor={monitorWithData} />
      </div>
    </div>
  );
} 
