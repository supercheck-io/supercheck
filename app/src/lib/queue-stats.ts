import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { checkCapacityLimits } from "@/lib/middleware/plan-enforcement";
import { selfHostedCapacity } from "@/lib/execution/execution-policy";
import { db } from "@/utils/db";
import { runs, projects } from "@/db/schema";
import { eq, and, or, sql } from "drizzle-orm";

export interface QueueStats {
  running: number;
  runningCapacity: number;
  queued: number;
  queuedCapacity: number;
}

export interface CapacityLimits {
  runningCapacity: number;
  queuedCapacity: number;
}

/**
 * Get capacity limits for an organization based on their subscription plan
 * For self-hosted mode, uses environment defaults
 * For cloud mode, fetches plan-specific limits from database
 *
 * Note: This function is called frequently (every 1s for SSE), so we don't log
 * on every call to avoid polluting logs. The checkCapacityLimits function
 * handles the fallback gracefully.
 */
export async function getCapacityLimitsForOrg(
  organizationId?: string
): Promise<CapacityLimits> {
  if (!organizationId) {
    // No org context - use defaults (self-hosted or unauthenticated)
    return selfHostedCapacity();
  }

  try {
    // checkCapacityLimits handles both self-hosted (env vars) and cloud (plan limits)
    // It now returns defaults gracefully for unsubscribed users without throwing
    return await checkCapacityLimits(organizationId);
  } catch {
    // Only log unexpected errors (not subscription-related)
    // checkCapacityLimits now handles subscription errors internally
    if (process.env.NODE_ENV === "development") {
      console.debug(
        `[queue-stats] Using default capacity for org ${organizationId.substring(0, 8)}...`
      );
    }
    return selfHostedCapacity();
  }
}

/**
 * Check if a job should be processed based on current queue stats
 * This ensures workers only process jobs that are within the running capacity
 * Returns true only if we're below running capacity, false if we're at/above capacity
 */
export async function shouldProcessJob(): Promise<boolean> {
  const stats = await fetchQueueStats();
  return stats.running < stats.runningCapacity;
}

/**
 * Fetch real queue statistics from the database (single source of truth)
 * @param organizationId - Optional organization ID to filter by and get plan-specific capacity limits
 * 
 * This function is the SINGLE SOURCE OF TRUTH for running/queued counts.
 * It uses database run status which is maintained by:
 * - API routes (set initial status based on capacity check)
 * - Capacity manager (updates status when jobs are promoted/completed)
 */
export async function fetchQueueStats(
  organizationId?: string
): Promise<QueueStats> {
  try {
    // Get capacity limits - org-specific for cloud, env defaults for self-hosted
    const capacityLimits = await getCapacityLimitsForOrg(organizationId);

    // Query database for actual running and queued counts
    // This is the same source the executions dialog uses
    let query;
    
    if (organizationId) {
      // Organization-specific counts (for top bar/dialog)
      query = db
        .select({
          status: runs.status,
          count: sql<number>`count(*)::int`.as('count'),
        })
        .from(runs)
        .innerJoin(projects, eq(runs.projectId, projects.id))
        .where(
          and(
            eq(projects.organizationId, organizationId),
            liveRunOfLiveJob(runs.jobId),
            or(
              eq(runs.status, 'running'),
              eq(runs.status, 'queued')
            )
          )
        )
        .groupBy(runs.status);
    } else {
      // Global counts (for self-hosted without auth, or fallback)
      query = db
        .select({
          status: runs.status,
          count: sql<number>`count(*)::int`.as('count'),
        })
        .from(runs)
        .where(
          and(
            liveRunOfLiveJob(runs.jobId),
            or(
              eq(runs.status, 'running'),
              eq(runs.status, 'queued')
            )
          )
        )
        .groupBy(runs.status);
    }

    const results = await query;
    
    // Extract counts from results
    let running = 0;
    let queued = 0;
    
    for (const row of results) {
      if (row.status === 'running') {
        running = row.count;
      } else if (row.status === 'queued') {
        queued = row.count;
      }
    }

    return {
      running: Math.min(running, capacityLimits.runningCapacity),
      runningCapacity: capacityLimits.runningCapacity,
      queued,
      queuedCapacity: capacityLimits.queuedCapacity,
    };
  } catch (error) {
    console.error(
      "Error fetching queue stats:",
      error instanceof Error ? error.message : String(error)
    );
    throw error;
  }
}

/**
 * Get queue statistics with fallback to zeros
 * @param organizationId - Optional organization ID to get plan-specific capacity limits
 */
export async function getQueueStats(
  organizationId?: string
): Promise<QueueStats> {
  try {
    return await fetchQueueStats(organizationId);
  } catch (error) {
    console.error(
      "Error fetching real queue stats:",
      error instanceof Error ? error.message : String(error)
    );
    // Return zeros with default capacity on error
    const defaultLimits = await getCapacityLimitsForOrg(organizationId);
    return {
      running: 0,
      runningCapacity: defaultLimits.runningCapacity,
      queued: 0,
      queuedCapacity: defaultLimits.queuedCapacity,
    };
  }
}
