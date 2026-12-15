import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { NextResponse } from "next/server";
import { isUuid } from "@/lib/uuid";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/utils/db";
import { tests, runs } from "@/db/schema";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { runHasReport } from "@/lib/run-report";
import { getQueueEventHub, NormalizedQueueEvent } from "@/lib/queue-event-hub";
import { AuthError, requireAuthContext } from "@/lib/auth-context";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import {
  fetchEventStatusReport,
  fetchInitialStatusReport,
  shouldStreamTestStatusEvent,
} from "./route.helpers";

const encoder = new TextEncoder();

const STATUS_RECONCILE_INTERVAL_MS = 3000;
// Backstop so an abandoned stream cannot reconcile against the DB forever.
const MAX_STREAM_LIFETIME_MS = 15 * 60 * 1000;

const serialize = (payload: Record<string, unknown>) =>
  `data: ${JSON.stringify(payload)}\n\n`;

const terminalStatuses = new Set(["passed", "failed", "error", "completed", "blocked"]);
// Derived statuses that end the stream once sent.
const finalDerivedStatuses = new Set(["passed", "failed", "blocked"]);

const deriveFinalStatus = (
  queueStatus: string,
  reportStatus?: string | null
): string => {
  const normalizedQueue = queueStatus.toLowerCase();
  const normalizedReport = reportStatus?.toLowerCase?.() || null;

  if (normalizedQueue === "blocked") {
    return "blocked";
  }

  // Fail-fast if either source says failed/error
  if (
    normalizedQueue === "failed" ||
    normalizedQueue === "error" ||
    normalizedReport === "failed" ||
    normalizedReport === "error"
  ) {
    return "failed";
  }

  // Only treat as passed when the report explicitly says passed
  if (normalizedReport === "passed") {
    return "passed";
  }

  // If queue claims passed but we lack report confirmation, degrade to failed-safe
  if (normalizedQueue === "passed") {
    return "failed";
  }

  // Otherwise return the queue status (running/completed/etc.)
  return normalizedQueue;
};

export async function GET(request: Request) {
  const url = new URL(request.url);
  const pathParts = url.pathname.split("/");
  const testId = pathParts[pathParts.length - 1];

  if (!testId) {
    return NextResponse.json({ error: "Missing testId" }, { status: 400 });
  }

  // Require authentication and project context
  let projectContext;
  try {
    projectContext = await requireAuthContext();
  } catch (error) {
    // 401 when unauthenticated, 403 when signed in but not permitted.
    const forbidden = error instanceof AuthError && error.status === 403;
    return NextResponse.json(
      { error: forbidden ? "Forbidden" : "Unauthorized" },
      { status: forbidden ? 403 : 401 }
    );
  }
  // Same check as the sibling stream routes (runs/[runId]/stream, job-status/events).
  if (!checkPermissionWithContext("job", "view", projectContext)) {
    return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
  }

  // Check if this is a saved test OR a playground run
  // Saved tests exist in the tests table
  const test = isUuid(testId) ? await db.query.tests.findFirst({
    where: and(
      eq(tests.id, testId),
      eq(tests.organizationId, projectContext.organizationId),
      eq(tests.projectId, projectContext.project.id)
    ),
    columns: { id: true }
  }) : undefined;

  // If not a saved test, check if it's a playground run
  // Playground runs store testId in metadata.testId
  if (!test) {
    const playgroundRun = await db.query.runs.findFirst({
      where: and(
        eq(runs.projectId, projectContext.project.id),
        sql`${runs.metadata}->>'testId' = ${testId}`,
        liveRunOfLiveJob(runs.jobId)
      ),
      columns: { id: true }
    });

    if (!playgroundRun) {
      return NextResponse.json({ error: "Test not found or access denied" }, { status: 404 });
    }
  }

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
      let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
      let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
      let heldCompletion = false;

      let keepAlive: ReturnType<typeof setInterval> | undefined;
      let unsubscribe = () => {};
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        request.signal.removeEventListener("abort", cleanup);
        isClosed = true;
        clearInterval(keepAlive);
        clearTimeout(lifetimeTimer);
        if (reconcileTimer) {
          clearTimeout(reconcileTimer);
          reconcileTimer = null;
        }
        unsubscribe();
        try {
          controller.close();
        } catch {
          // ignore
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

      // Sends a status payload and closes the stream once the outcome is final.
      const emit = (payload: Record<string, unknown>) => {
        // Decided here so raw infrastructure text never reaches the browser on Cloud.
        if (typeof payload.errorDetails === "string") {
          payload.errorDetails = publicRunFailureReason(String(payload.status), payload.errorDetails, payload.hasReport === true);
        }
        safeEnqueue(encoder.encode(serialize(payload)));
        if (finalDerivedStatuses.has(String(payload.derivedStatus))) cleanup();
      };

      const send = async (event: NormalizedQueueEvent) => {
        if (isClosed || cancelled || request.signal.aborted) return;
        if (!shouldStreamTestStatusEvent(event, testId)) {
          return;
        }

        const status = event.status;
        let reportStatus: string | null = null;
        const payload: Record<string, unknown> = {
          status,
          derivedStatus: status,
          testId,
          queueJobId: event.queueJobId,
        };
        const returnValue =
          event.returnValue &&
          typeof event.returnValue === "object"
            ? (event.returnValue as Record<string, unknown>)
            : null;
        if (typeof returnValue?.error === "string") {
          payload.errorDetails = returnValue.error.replace(/^BILLING_BLOCKED:\s*/, "");
        }

        if (terminalStatuses.has(status)) {
          const report = await fetchEventStatusReport(
            testId,
            projectContext.project.id,
            event
          );
          if (report) {
            payload.reportStatus = report.status;
            payload.hasReport = runHasReport(report.s3Url);
            reportStatus = report.status;
          }
        }

        // A queue "completed"/"passed" without a report outcome is not final yet;
        // the persisted-status reconcile emits it once the report exists.
        if (
          (["completed", "passed"] as string[]).includes(status) &&
          reportStatus !== "passed" &&
          reportStatus !== "failed" &&
          reportStatus !== "error"
        ) {
          heldCompletion = true;
          return;
        }

        heldCompletion = false; // a later event supersedes an earlier held completion
        payload.derivedStatus = deriveFinalStatus(status, reportStatus);
        emit(payload);
      };

      if (isClosed) return;
      unsubscribe = hub.subscribe(send);
      safeEnqueue(encoder.encode(": connected\n\n"));

      const reconcilePersistedStatus = async () => {
        if (isClosed || cancelled || request.signal.aborted) return;

        try {
          const report = await fetchInitialStatusReport(
            testId,
            projectContext.project.id
          );

          if (report) {
            const status = report.status ?? "running";
            emit({
              status,
              reportStatus: status,
              derivedStatus: deriveFinalStatus(status, status),
              testId,
              errorDetails: report.errorDetails,
              hasReport: runHasReport(report.s3Url),
            });
          }
        } catch (error) {
          // Queue events remain the low-latency path. A transient database
          // reconciliation failure must not terminate an otherwise healthy SSE
          // stream; the next interval retries from authoritative state.
          console.error("Failed to reconcile persisted test status:", error);
        }

        if (!isClosed) {
          reconcileTimer = setTimeout(
            reconcilePersistedStatus,
            STATUS_RECONCILE_INTERVAL_MS
          );
        }
      };

      const initialReport = await fetchInitialStatusReport(
        testId,
        projectContext.project.id
      ).catch((error) => { cleanup(); throw error; });
      if (isClosed) return;
      if (initialReport) {
        const initStatus = initialReport.status ?? "running";
        emit({
          status: initStatus,
          reportStatus: initStatus,
          derivedStatus: deriveFinalStatus(initStatus, initStatus),
          testId,
          errorDetails: initialReport.errorDetails,
          hasReport: runHasReport(initialReport.s3Url),
        });
        if (isClosed) return;
      } else {
        safeEnqueue(
          encoder.encode(serialize({ status: "waiting", derivedStatus: "waiting", testId }))
        );
      }

      reconcileTimer = setTimeout(
        reconcilePersistedStatus,
        STATUS_RECONCILE_INTERVAL_MS
      );

      lifetimeTimer = setTimeout(() => {
        // A held-back completion whose report never arrived must still end the client's wait.
        if (heldCompletion) {
          emit({ status: "error", derivedStatus: "failed", testId, errorDetails: "Timed out waiting for the test report" });
        }
        cleanup();
      }, MAX_STREAM_LIFETIME_MS);

      keepAlive = setInterval(() => {
        safeEnqueue(encoder.encode(": ping\n\n"));
      }, 30000);


    },
    cancel() {
      cancelled = true;
      cleanupStream();
    },
  });

  return new NextResponse(stream, { headers });
}
