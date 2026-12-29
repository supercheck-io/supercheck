import { and, count, eq, inArray } from "drizzle-orm";

import { escalationPolicies, jobNotificationSettings, jobs, monitorNotificationSettings, monitors, notificationPolicies } from "@/db/schema";
import { liveJob, liveMonitor } from "@/lib/deletion/visibility";
import { db } from "@/utils/db";

export type ChannelUsage = { monitors: number; jobs: number; policy: boolean; onCall?: boolean };

/** What sends to each channel: live monitors and jobs, whether the project's incident policy uses it (directly or for escalation), and whether an on-call policy pages it. */
export async function loadChannelUsage(projectId: string, providerIds: string[], executor: Pick<typeof db, "select"> = db): Promise<Map<string, ChannelUsage>> {
  const usage = new Map<string, ChannelUsage>(providerIds.map((id) => [id, { monitors: 0, jobs: 0, policy: false }]));
  if (providerIds.length === 0) return usage;
  const monitorCounts = await executor
    .select({ id: monitorNotificationSettings.notificationProviderId, n: count() })
    .from(monitorNotificationSettings)
    .innerJoin(monitors, eq(monitors.id, monitorNotificationSettings.monitorId))
    .where(and(inArray(monitorNotificationSettings.notificationProviderId, providerIds), eq(monitors.projectId, projectId), liveMonitor()))
    .groupBy(monitorNotificationSettings.notificationProviderId);
  const jobCounts = await executor
    .select({ id: jobNotificationSettings.notificationProviderId, n: count() })
    .from(jobNotificationSettings)
    .innerJoin(jobs, eq(jobs.id, jobNotificationSettings.jobId))
    .where(and(inArray(jobNotificationSettings.notificationProviderId, providerIds), eq(jobs.projectId, projectId), liveJob()))
    .groupBy(jobNotificationSettings.notificationProviderId);
  const [policy] = await executor
    .select({ channelIds: notificationPolicies.channelIds, escalateChannelId: notificationPolicies.escalateChannelId })
    .from(notificationPolicies)
    .where(eq(notificationPolicies.projectId, projectId));
  const onCall = await executor.select({ steps: escalationPolicies.steps }).from(escalationPolicies).where(eq(escalationPolicies.projectId, projectId));
  for (const row of monitorCounts) { const u = usage.get(row.id); if (u) u.monitors = Number(row.n); }
  for (const row of jobCounts) { const u = usage.get(row.id); if (u) u.jobs = Number(row.n); }
  for (const id of [...(policy?.channelIds ?? []), policy?.escalateChannelId]) { const u = id ? usage.get(id.toLowerCase()) : undefined; if (u) u.policy = true; }
  for (const step of onCall.flatMap((p) => p.steps)) { const u = step.targetType === "channel" ? usage.get(step.targetId.toLowerCase()) : undefined; if (u) u.onCall = true; }
  return usage;
}
