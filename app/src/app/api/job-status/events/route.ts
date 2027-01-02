
import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { NextResponse } from "next/server";
import { getQueueEventHub, NormalizedQueueEvent } from "@/lib/queue-event-hub";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { db } from "@/utils/db";
import { runs, jobs, tests } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { formatBillingBlockedMessage } from "@/lib/billing-errors";

const encoder = new TextEncoder();

// Access is checked when the stream opens, so it ends after a while and the browser connects, and is checked, again.
const MAX_STREAM_LIFETIME_MS = 15 * 60 * 1000;

export async function GET(request: Request) {
  try {
    // Require authentication and get project context
    const context = await requireAuthContext();
    const { project, organizationId } = context;

    // Check permission to view jobs
    const canView = checkPermissionWithContext("job", "view", context);

    if (!canView) {
      return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
    }

    const headers = {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // Disable Nginx buffering for real-time SSE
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
            // ignore errors closing stream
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

        // Cache for run/job metadata to avoid repeated queries
        // Key: runId, Value: { projectId, jobId, jobName, jobType, metadata }
        const runCache = new Map<string, {
          projectId: string | null;
          jobId: string | null;
          jobName: string;
	          jobType: string;
	          metadata: Record<string, unknown> | null;
	          organizationId: string | null;
	          errorDetails: string | null;
	        } | null>();

        const sendEvent = async (event: NormalizedQueueEvent) => {
          if (isClosed || cancelled || request.signal.aborted) return;
          // Only send job and test events (Playwright jobs are in 'test' category)
          if (event.category !== "job" && event.category !== "test") {
            return;
          }

          try {
            const runId = event.queueJobId;
            
            // Evict oldest entries if cache gets too large (LRU-like strategy)
            // Evicts half to avoid thundering herd effect of clearing all at once
            if (runCache.size > 1000) {
              const entriesToRemove = Math.floor(runCache.size / 2);
              let removed = 0;
              for (const key of runCache.keys()) {
                if (removed >= entriesToRemove) break;
                runCache.delete(key);
                removed++;
              }
            }

            // Check cache first
            let runData = runCache.get(runId);
            
            if (runData === undefined) {
              // Not in cache - fetch with a single optimized query
              // This replaces 5 separate queries with 1 JOIN query
              const result = await db
                .select({
	                  runId: runs.id,
	                  runProjectId: runs.projectId,
	                  runJobId: runs.jobId,
	                  runMetadata: runs.metadata,
	                  runErrorDetails: runs.errorDetails,
                  jobName: jobs.name,
                  jobType: jobs.jobType,
                  jobProjectId: jobs.projectId,
                  jobOrgId: jobs.organizationId,
                })
                .from(runs)
                .leftJoin(jobs, eq(runs.jobId, jobs.id))
                .where(and(eq(runs.id, runId), liveRunOfLiveJob(runs.jobId)))
                .limit(1);

              if (result.length === 0) {
                // Run not found - cache null to avoid repeated lookups
                runCache.set(runId, null);
                return;
              }

              const row = result[0];
              const metadata = (row.runMetadata as Record<string, unknown>) || {};
              
              // Determine job name
              let jobName = "Unknown Execution";
              if (row.runJobId && row.jobName) {
                jobName = row.jobName;
              } else if (metadata.source === 'playground') {
                jobName = 'Playground Execution';
              } else if (metadata.testId) {
                // For playground runs with testId, we could fetch test name
                // but keeping it simple - use a generic name to avoid extra query
                jobName = 'Test Execution';
              }

              // Determine job type
              let jobType = "playwright";
              if (row.runJobId && row.jobType) {
                jobType = row.jobType;
              } else if (metadata.testType === 'performance') {
                jobType = 'k6';
              }

              runData = {
                projectId: row.runProjectId,
                jobId: row.runJobId,
                jobName,
	                jobType,
	                metadata,
	                organizationId: row.jobOrgId,
	                errorDetails: row.runErrorDetails,
	              };
              
              runCache.set(runId, runData);
            }

            // If cached as null (not found), skip
            if (runData === null) {
              return;
            }

            // Security: Verify run belongs to user's project
            if (runData.projectId !== project.id) {
              return;
            }

            // For job runs, verify org membership
            if (runData.jobId && runData.organizationId !== organizationId) {
              return;
            }

	            const returnValue =
	              event.returnValue && typeof event.returnValue === "object"
	                ? (event.returnValue as Record<string, unknown>)
	                : null;
	            const billingBlockDetails =
	              event.status === "blocked"
	                ? formatBillingBlockedMessage(
	                    typeof returnValue?.error === "string"
	                      ? returnValue.error
	                      : runData.errorDetails
	                  )
	                : undefined;

	            // Event is authorized, send it
	            const payload = {
	              queue: event.queue,
	              event: event.event,
	              status: event.status,
              runId: event.queueJobId,
              // The event can lose its job link; fall back to the run's stored job before the run ID.
              jobId: event.entityId ?? runData.jobId ?? event.queueJobId,
              jobName: runData.jobName,
              jobType: runData.jobType,
	              trigger: event.trigger,
	              timestamp: event.timestamp,
	              errorDetails: billingBlockDetails,
	              hasJobId: !!runData.jobId,
	            };

            safeEnqueue(
              encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)
            );
          } catch (error) {
            if (!isClosed) {
              console.error("Error filtering job event:", error);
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
    console.error("Error setting up job-status SSE stream:", error);

    // Handle authentication/authorization errors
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
