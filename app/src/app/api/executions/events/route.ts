import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { NextResponse } from "next/server";
import { getQueueEventHub, NormalizedQueueEvent } from "@/lib/queue-event-hub";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { db } from "@/utils/db";
import { runs, jobs, tests, projects } from "@/db/schema";
import { and, eq } from "drizzle-orm";

const encoder = new TextEncoder();

// Access is checked when the stream opens, so it ends after a while and the browser connects, and is checked, again.
const MAX_STREAM_LIFETIME_MS = 15 * 60 * 1000;

// ============================================================================
// IN-MEMORY CACHES FOR SSE PERFORMANCE
// ============================================================================

/**
 * Cache for project data - projects rarely change, so we can cache them
 * Key: projectId, Value: { id, name, organizationId }
 */
const projectCache = new Map<string, { id: string; name: string; organizationId: string }>();
const PROJECT_CACHE_TTL = 5 * 60 * 1000; // 5 minutes
let projectCacheLastCleared = Date.now();

/**
 * Cache for job data - jobs rarely change during execution
 * Key: jobId, Value: { name, jobType }
 */
const jobCache = new Map<string, { name: string; jobType: string }>();
const JOB_CACHE_TTL = 2 * 60 * 1000; // 2 minutes
let jobCacheLastCleared = Date.now();

/**
 * Clear caches periodically to prevent memory leaks
 */
function clearStaleCaches() {
  const now = Date.now();
  if (now - projectCacheLastCleared > PROJECT_CACHE_TTL) {
    projectCache.clear();
    projectCacheLastCleared = now;
  }
  if (now - jobCacheLastCleared > JOB_CACHE_TTL) {
    jobCache.clear();
    jobCacheLastCleared = now;
  }
}

/**
 * Get project from cache or database
 */
async function getProjectCached(projectId: string): Promise<{ id: string; name: string; organizationId: string } | null> {
  const cached = projectCache.get(projectId);
  if (cached) return cached;
  
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, projectId),
    columns: {
      id: true,
      name: true,
      organizationId: true,
    },
  });
  
  if (project) {
    projectCache.set(projectId, project);
  }
  
  return project ?? null;
}

/**
 * Get job from cache or database
 */
async function getJobCached(jobId: string): Promise<{ name: string; jobType: string } | null> {
  const cached = jobCache.get(jobId);
  if (cached) return cached;
  
  const job = await db.query.jobs.findFirst({
    where: eq(jobs.id, jobId),
    columns: { name: true, jobType: true },
  });
  
  if (job) {
    jobCache.set(jobId, { name: job.name, jobType: job.jobType });
  }
  
  return job ? { name: job.name, jobType: job.jobType } : null;
}

/**
 * SSE endpoint for organization-wide execution events.
 * Used by the Parallel Executions dialog to track all running/queued executions
 * across all projects in the organization.
 * 
 * Uses QueueEventHub for real-time BullMQ events (waiting, active, completed, failed, stalled).
 * 
 * PERFORMANCE OPTIMIZATION (2025):
 * - Uses in-memory caches for projects and jobs to reduce N+1 queries
 * - Projects are cached for 5 minutes (rarely change)
 * - Jobs are cached for 2 minutes (metadata doesn't change during execution)
 */
export async function GET(request: Request) {
  try {
    const authCtx = await requireAuthContext();
    const { organizationId, project } = authCtx;

    if (!organizationId) {
      return NextResponse.json(
        { error: "Organization not found" },
        { status: 404 }
      );
    }

    // Check view permission via context
    const canView = checkPermissionWithContext("job", "view", authCtx);
    if (!canView) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    // Determine scope: org-level admins see all projects in the org;
    // project-level users and CLI tokens, which belong to one project, only see their current project.
    const userRole = project.userRole.toLowerCase();
    const isOrgLevelRole = !authCtx.isCliAuth && userRole.startsWith("org_");
    const scopedProjectId = isOrgLevelRole ? null : project.id;

    const headers = {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    };

    let cleanupStream = () => {};
    let cancelled = false;
    const stream = new ReadableStream({
      async start(controller) {
        const hub = getQueueEventHub();
        await hub.ready();
        if (cancelled || request.signal.aborted) {
          controller.close();
          return;
        }

        // Track whether the stream has been closed to prevent
        // 'Controller is already closed' errors from async callbacks
        let isClosed = false;

        let keepAlive: ReturnType<typeof setInterval> | undefined;
        let lifetime: ReturnType<typeof setTimeout> | undefined;
        let unsubscribe = () => {};
        let cleaned = false;
        const cleanup = () => {
          if (cleaned) return;
          cleaned = true;
          request.signal.removeEventListener("abort", cleanup);
          isClosed = true;
          clearInterval(keepAlive);
          clearTimeout(lifetime);
          unsubscribe();
          try {
            controller.close();
          } catch {
            // Ignore close errors
          }
        };

        cleanupStream = cleanup;
        request.signal.addEventListener("abort", cleanup);
        if (isClosed || cancelled || request.signal.aborted) cleanup();

        const safeEnqueue = (data: Uint8Array) => {
          if (isClosed || cancelled || request.signal.aborted) return;
          try {
            controller.enqueue(data);
          } catch {
            // Controller was closed between our check and enqueue
            isClosed = true;
            cleanupStream();
          }
        };

        const sendEvent = async (event: NormalizedQueueEvent) => {
          if (isClosed || cancelled || request.signal.aborted) return;
          if (event.category !== "job" && event.category !== "test") {
            return;
          }

          try {
            // Clear stale caches periodically
            clearStaleCaches();
            
            // Query run data (this is the only query that must be fresh)
            const run = await db.query.runs.findFirst({
              where: and(eq(runs.id, event.queueJobId), liveRunOfLiveJob(runs.jobId)),
              columns: {
                id: true,
                projectId: true,
                jobId: true,
                metadata: true,
                startedAt: true,
              },
            });

            if (!run || !run.projectId) {
              return;
            }

            // Use cached project data
            const project = await getProjectCached(run.projectId);

            if (!project || project.organizationId !== organizationId) {
              return;
            }

            // Project-level users only see their own project's events
            if (scopedProjectId && run.projectId !== scopedProjectId) {
              return;
            }

            let jobName = "Unknown Execution";
            let jobType: "playwright" | "k6" = "playwright";
            let source: "job" | "playground" = "job";

            if (run.jobId) {
              // Use cached job data
              const job = await getJobCached(run.jobId);
              if (job) {
                jobName = job.name;
                jobType = job.jobType as "playwright" | "k6";
              }
            } else {
              const metadata = (run.metadata as Record<string, unknown>) || {};
              const testId = metadata.testId as string;
              const isPlayground = metadata.source === "playground";
              const testType = metadata.testType as string;

              source = isPlayground ? "playground" : "job";
              jobType = testType === "performance" ? "k6" : "playwright";
              jobName = isPlayground ? "Playground Execution" : "Ad-hoc Execution";

              if (testId) {
                try {
                  const test = await db.query.tests.findFirst({
                    where: eq(tests.id, testId),
                    columns: { title: true },
                  });
                  if (test?.title) {
                    jobName = test.title;
                  }
                } catch {
                  // Keep default name
                }
              }
            }

            const payload = {
              event: event.event,
              status: event.status,
              runId: event.queueJobId,
              jobId: run.jobId,
              jobName,
              jobType,
              source,
              projectName: project.name,
              projectId: project.id,
              startedAt: run.startedAt,
              timestamp: event.timestamp,
            };

            safeEnqueue(
              encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
            );
          } catch (error) {
            if (!isClosed) {
              console.error("Error processing execution event:", error);
            }
          }
        };

        if (isClosed) return;
        unsubscribe = hub.subscribe(sendEvent);

        safeEnqueue(encoder.encode(": connected\n\n"));

        keepAlive = setInterval(() => {
          safeEnqueue(encoder.encode(": ping\n\n"));
        }, 30000);
        lifetime = setTimeout(cleanup, MAX_STREAM_LIFETIME_MS);
      },
      cancel() {
        cancelled = true;
        cleanupStream();
      },
    });

    return new NextResponse(stream, { headers });
  } catch (error) {
    console.error("Error setting up executions SSE stream:", error);

    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }

    if (error instanceof Error && (error.message.includes("not found") || error.message.includes("No active project"))) {
      return NextResponse.json(
        { error: "No active project found" },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
