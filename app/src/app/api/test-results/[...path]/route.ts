import { liveRunOfLiveJob } from "@/lib/deletion/visibility";
import { NextResponse } from "next/server";
import { db } from "@/utils/db";
import {
  k6PerformanceRuns,
  reports,
  runs,
  projects,
} from "@/db/schema";
import { and, eq, desc, or, sql } from "drizzle-orm";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { isSelfHosted } from "@/lib/feature-flags";
import { fetchFromS3 } from "@/lib/s3-proxy";
import { guardReportDocument } from "@/lib/report-document-guard";
import { isUuid } from "@/lib/uuid";
import { notFound } from "next/navigation";
import { hasPermissionForUser } from "@/lib/rbac/middleware";
import { requireUserAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import {
  buildTimeoutResponse,
  isCancellationError,
  resolveExecutionErrorDetails,
} from "@/lib/report-results-utils";
import {
  getPermissionResource,
  getReportCacheControl,
  resolveAccessContext,
} from "@/lib/test-results-access";

const DEFAULT_REPORT_ASSET_MAX_RETRIES = 2;
const DEFAULT_REPORT_ASSET_RETRY_DELAY_MS = 250;
const OPAQUE_DOCUMENT_CSP = "sandbox allow-scripts allow-downloads; frame-ancestors 'self'";
const INLINE_ATTACHMENT_TYPES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/bmp",
  "video/webm", "video/mp4", "video/ogg",
  "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm",
  "text/plain", "application/json",
]);

function getReportAssetRetryConfig() {
  const maxRetries = Number.parseInt(
    process.env.REPORT_ASSET_MAX_RETRIES ??
      `${DEFAULT_REPORT_ASSET_MAX_RETRIES}`,
    10
  );
  const retryDelayMs = Number.parseInt(
    process.env.REPORT_ASSET_RETRY_DELAY_MS ??
      `${DEFAULT_REPORT_ASSET_RETRY_DELAY_MS}`,
    10
  );

  return {
    maxRetries: Number.isFinite(maxRetries) && maxRetries >= 0 ? maxRetries : 0,
    retryDelayMs:
      Number.isFinite(retryDelayMs) && retryDelayMs >= 0 ? retryDelayMs : 0,
  };
}

function sleep(ms: number) {
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function isObjectNotFoundResponse(response: Response): Promise<boolean> {
  if (response.status !== 404) {
    return false;
  }

  const contentType =
    response.headers.get("content-type") || response.headers.get("Content-Type");
  if (!contentType?.toLowerCase().includes("json")) {
    return false;
  }

  try {
    const body = (await response.clone().text()).toLowerCase();
    return body.includes("object not found");
  } catch {
    return false;
  }
}

function toTraceDataFallbackKey(s3Key: string): string | null {
  if (!s3Key.includes("/trace/data/")) {
    return null;
  }

  return s3Key.replace("/trace/data/", "/data/");
}

async function fetchReportAssetWithRecovery(
  bucket: string,
  s3Key: string,
  range?: string
): Promise<Response> {
  const { maxRetries, retryDelayMs } = getReportAssetRetryConfig();
  let retries = 0;
  let currentKey = s3Key;
  let fallbackApplied = false;

  while (true) {
    const response = await fetchFromS3(bucket, currentKey, { range });

    if (response.ok) {
      return response;
    }

    const isObjectNotFound = await isObjectNotFoundResponse(response);

    if (isObjectNotFound && !fallbackApplied) {
      const fallbackKey = toTraceDataFallbackKey(currentKey);
      if (fallbackKey && fallbackKey !== currentKey) {
        // Switch to the migrated path and reset retries so the full retry
        // budget applies to the fallback key (transient S3 consistency issues
        // can affect the new path just as they can the original).
        fallbackApplied = true;
        currentKey = fallbackKey;
        retries = 0;
        continue;
      }
    }

    if (isObjectNotFound && retries < maxRetries) {
      retries += 1;
      await sleep(retryDelayMs);
      continue;
    }

    return response;
  }
}

/** Where a k6 run without an `index.html` stored this file. Such a run, a crashed one for example, still has its console log. */
async function storedK6File(runId: string, file: string): Promise<string | null> {
  const column = {
    "console.log": runs.logsS3Url,
    "summary.json": k6PerformanceRuns.summaryS3Url,
    "report.html": k6PerformanceRuns.reportS3Url,
  }[file.replace(/^report\//, "")];
  if (!column) return null;
  const [row] = await db
    .select({ url: column })
    .from(runs)
    .leftJoin(k6PerformanceRuns, eq(k6PerformanceRuns.runId, runs.id))
    .where(eq(runs.id, runId))
    .limit(1);
  return row?.url ?? null;
}

// The worker ends a console log with its own error, which can name internal infrastructure.
const WORKER_ERROR_SECTION = "\n\n[stderr]\n";

export async function GET(request: Request) {
  // Require authentication (supports both Bearer tokens and session cookies)
  let userId: string;
  let authContext: Awaited<ReturnType<typeof requireUserAuthContext>>;
  try {
    authContext = await requireUserAuthContext();
    userId = authContext.userId;
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    // Not a 401: the phone app signs out on it, and this person may well be signed in.
    return NextResponse.json({ error: "Could not check your session. Try again." }, { status: 500 });
  }

  // Extract path parameters from the URL
  const url = new URL(request.url);
  // Remove the initial part of the path to get the dynamic part
  const fullPath = url.pathname;
  const basePath = "/api/test-results/";
  const path = fullPath
    .slice(basePath.length)
    .split("/")
    .filter((segment) => segment.length > 0);

  // Extract URL parameters including our special forceIframe parameter
  const forceIframe = url.searchParams.get("forceIframe") === "true";

  if (path.length < 1) {
    return notFound();
  }

  // Handle both old-style URLs (/jobs/[uuid]/...) and new-style URLs (/[uuid]/...)
  let entityId: string;
  let reportFile: string;

  // Check if the first segment is 'jobs' or 'tests' (old URL format)
  if (path[0] === "jobs" || path[0] === "tests") {
    // Old-style URL: /[entityType]/[uuid]/[...reportPath]
    if (path.length < 2) {
      return notFound();
    }

    entityId = path[1]; // Second segment is the entity ID
    reportFile = path.length > 2 ? path.slice(2).join("/") : "";
  } else {
    // New-style URL: /[uuid]/[...reportPath]
    entityId = path[0]; // First segment is the entity ID
    reportFile = path.length > 1 ? path.slice(1).join("/") : "";
  }

  try {
    // Query the reports table to get the s3Url for this entity
    const reportRows = await db
      .select({
        s3Url: reports.s3Url,
        reportPath: reports.reportPath,
        entityType: reports.entityType,
        status: reports.status,
        updatedAt: reports.updatedAt,
      })
      .from(reports)
      .where(eq(reports.entityId, entityId))
      .orderBy(desc(reports.updatedAt));

    if (!reportRows.length) {
      // If no report found, check if it's a run that was cancelled or failed
      // This handles cases where execution stopped before report generation
      const runRecord = await db
        .select({
          id: runs.id,
          status: runs.status,
          errorDetails: runs.errorDetails,
          projectId: runs.projectId,
          jobId: runs.jobId,
          metadata: runs.metadata,
        })
        .from(runs)
        .where(
          and(
            or(
              // The id of an extended execution is not a UUID, which Postgres refuses in this column.
              isUuid(entityId) ? eq(runs.id, entityId) : undefined,
              sql`${runs.metadata}->>'testId' = ${entityId}`
            ),
            liveRunOfLiveJob(runs.jobId)
          )
        )
        .orderBy(desc(runs.createdAt))
        .limit(1);

      if (runRecord.length > 0) {
        const run = runRecord[0];

        // Check permissions for this run
        let organizationId: string | null = null;
        try {
          if (run.projectId) {
            const project = await db.query.projects.findFirst({
              where: eq(projects.id, run.projectId),
              columns: { organizationId: true },
            });
            if (project) {
              organizationId = project.organizationId;
            }
          }
        } catch (e) {
          console.error("Error resolving project context for missing report run:", e);
          return notFound();
        }

        if (!organizationId || !run.projectId || (authContext.isCliAuth && authContext.projectId !== run.projectId)) {
          return notFound();
        }

        try {
          const authorized = await hasPermissionForUser(userId, "run", "view", {
            organizationId,
            projectId: run.projectId,
          });

          if (!authorized) {
            return NextResponse.json({ error: "Insufficient permissions" }, { status: 403 });
          }
        } catch (e) {
          console.error("Error checking permissions for missing report run:", e);
          return notFound();
        }

        // Check for cancellation
        const isCancellation =
          (run.status as string) === "cancelled" ||
          isCancellationError(run.errorDetails);

        if (isCancellation) {
          return NextResponse.json(
            {
              error: "Execution cancelled",
              message: "This execution was cancelled by a user",
              details: publicRunFailureReason(run.status, run.errorDetails, false) || "Cancellation requested by user",
              cancellationInfo: {
                isCancelled: true,
              },
              entityType: run.jobId ? "job" : "test",
              status: "cancelled",
            },
            { status: 499 }
          );
        }
        
        // Check for running state
        const status = run.status as string;
        if (status === "running" || status === "queued" || status === "pending") {
           return NextResponse.json(
            {
              error: "Report not ready",
              details: "The test is still running. Please wait for it to complete.",
            },
            { status: 202 }
          );
        }

        const timeoutResponse = buildTimeoutResponse(run.jobId ? "job" : "test", run.errorDetails);
        if (timeoutResponse) {
          return timeoutResponse;
        }

        if (status === "failed" || status === "error") {
          return NextResponse.json(
            {
              error: "Execution failed",
              message: "The execution failed without generating a report",
              details: publicRunFailureReason(status, run.errorDetails, false) || "The execution completed but no report was generated",
              entityType: run.jobId ? "job" : "test",
              status,
            },
            { status: 500 }
          );
        }
      }

      return notFound();
    }

    const reportResult =
      reportRows.find((row) => row.entityType === "k6_test" || row.entityType === "k6_job") ??
      reportRows[0];

    const permissionResource = getPermissionResource(reportResult.entityType);
    let accessContext = await resolveAccessContext(
      reportResult.entityType,
      entityId
    );

    if (!permissionResource || !accessContext?.organizationId || !accessContext.projectId || (authContext.isCliAuth && authContext.projectId !== accessContext.projectId)) {
      return notFound();
    }

    const authorized = await hasPermissionForUser(userId, permissionResource, "view", {
      organizationId: accessContext.organizationId,
      projectId: accessContext.projectId,
    });

    if (!authorized) {
      return NextResponse.json({ error: "Insufficient permissions to view this report" }, { status: 403 });
    }

    const isK6Entity =
      reportResult.entityType === "k6_test" || reportResult.entityType === "k6_job";
    const storedUrl =
      reportResult.s3Url || (isK6Entity ? await storedK6File(entityId, reportFile) : null);
    if (!storedUrl) {
      if (reportResult.status === "running") {
        return NextResponse.json(
          {
            error: "Report not ready",
            details:
              "The test is still running. Please wait for it to complete.",
          },
          { status: 202 }
        );
      }

      // Check for error status (includes cancellation) or failed status
      if (reportResult.status === "error" || reportResult.status === "failed") {
        const failureContext = await resolveExecutionErrorDetails(
          reportResult.entityType,
          entityId
        );
        const errorDetails = failureContext.errorDetails;
        const isCancellation =
          failureContext.status === "cancelled" ||
          isCancellationError(errorDetails);
        
        // Return cancellation-specific response
        if (isCancellation) {
          return NextResponse.json(
            {
              error: "Execution cancelled",
              message: "This execution was cancelled by a user",
              details: publicRunFailureReason(reportResult.status, errorDetails, false) || "Cancellation requested by user",
              cancellationInfo: {
                isCancelled: true,
              },
              entityType: reportResult.entityType,
              status: reportResult.status,
            },
            { status: 499 } // 499 Client Closed Request (commonly used for cancellations)
          );
        }

        const timeoutResponse = buildTimeoutResponse(
          reportResult.entityType,
          errorDetails
        );
        if (timeoutResponse) {
          return timeoutResponse;
        }

        // Return general failed execution error for other entity types
        return NextResponse.json(
          {
            error: "Execution failed",
            message: "The execution failed without generating a report",
            details: publicRunFailureReason(reportResult.status, errorDetails, false) || "The execution completed but no report was generated",
            entityType: reportResult.entityType,
            status: reportResult.status,
          },
          { status: 500 }
        );
      }

      return notFound();
    }

    // Parse S3 URL to extract useful parts
    const s3Url = new URL(storedUrl);
    const pathParts = s3Url.pathname
      .split("/")
      .filter((part) => part.length > 0);
    const bucket = pathParts[0];

    // Determine the file path based on what's being requested
    // Sanitize path segments to prevent directory traversal attempts
    const targetFile = (reportFile || "index.html")
      .split("/")
      .filter((seg) => seg !== ".." && seg !== ".")
      .join("/");

    // Prefer the stored reportPath when available
    const storedReportPath = reportResult.reportPath
      ? reportResult.reportPath.replace(/^\/+/, "").replace(/\/+$/, "")
      : null;

    let s3Key: string;

    if (storedReportPath) {
      const normalizedBase = storedReportPath.replace(/\/+$/, "");
      s3Key = `${normalizedBase}/${targetFile}`;
    } else {
      const entityIdIndex = pathParts.indexOf(entityId);
      if (entityIdIndex !== -1) {
        const prefix = pathParts
          .slice(entityIdIndex, pathParts.length - 1)
          .join("/");
        s3Key = `${prefix}/${targetFile}`;
      } else {
        s3Key = `${entityId}/report/${targetFile}`;
      }
    }

    // Normalise potential duplicate segments
    s3Key = s3Key
      .replace(/\/+/g, "/")
      .replace(/\/report\/report\//g, "/report/")
      .replace(/\/*$/, "");

    const isReportIndex = /^(?:report\/)?index\.html$/.test(targetFile);
    // As in the run's failure reason, only self-hosted users see that text.
    const hidesWorkerError =
      !reportResult.s3Url && !isSelfHosted() && /^(?:report\/)?console\.log$/.test(targetFile);

    try {
      // Retry transient S3 misses and apply trace/data fallback when needed.
      const s3Response = await fetchReportAssetWithRecovery(
        bucket,
        s3Key,
        // The report document and a cut log are rewritten below, so they are always read whole.
        isReportIndex || hidesWorkerError ? undefined : request.headers.get("range") ?? undefined
      );
      let body = s3Response.body;

      // Convert Response to NextResponse
      const headers = new Headers(s3Response.headers);

      // Report assets are authorization-gated and may contain tenant data.
      // Never allow shared caches or browsers to retain the response.
      headers.set("Cache-Control", getReportCacheControl());
      headers.set("X-Content-Type-Options", "nosniff");

      // Only include Content-Disposition for downloads if not forcing iframe display
      const contentType = (headers.get("Content-Type") || "application/octet-stream")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (
        !forceIframe &&
        contentType.includes("application/") &&
        !contentType.includes("html")
      ) {
        headers.set(
          "Content-Disposition",
          `inline; filename="${targetFile.split("/").pop()}"`
        );
      }

      const isGeneratedDocument =
        /^(?:report\/)?(?:index\.html|trace\/(?:index|snapshot|uiMode)\.html)$/.test(targetFile) ||
        (isK6Entity &&
          /^(?:report\/)?report\.html$/.test(targetFile));
      const isAttachment = /(?:^|\/)data\//.test(targetFile);
      const isActiveDocument =
        /^(?:text\/(?:html|xml)|application\/(?:xhtml\+xml|xml)|image\/svg\+xml)$/.test(contentType) ||
        /\.(?:html?|xhtml|svg|xml)$/i.test(targetFile);
      const isSafeInlineAttachment = INLINE_ATTACHMENT_TYPES.has(contentType);

      // Attachments are untrusted documents, including artifacts uploaded before this fix.
      if (
        (!isGeneratedDocument && isActiveDocument) ||
        (isAttachment && (!isSafeInlineAttachment || isActiveDocument))
      ) {
        const filename = targetFile.split("/").pop() || "attachment";
        headers.set(
          "Content-Disposition",
          `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
        );
        headers.set(
          "Content-Security-Policy",
          "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'"
        );
      }

      // A generated document is produced by user-authored test code. Give it an opaque origin unless it
      // is loaded by the in-app viewer (a same-origin iframe, which needs same-origin access for trace
      // data). Top-level, cross-site, prefetch and header-less requests are all sandboxed.
      // Residual risk: the in-app viewer iframe itself keeps allow-same-origin (tracked separately).
      // k6 runs user code that can write any file in its output, so a k6 document never gets the
      // same-origin exception; the k6 report works fine in an opaque origin.
      if (
        isGeneratedDocument &&
        (isK6Entity ||
          !(
            request.headers.get("sec-fetch-dest") === "iframe" &&
            request.headers.get("sec-fetch-site") === "same-origin"
          ))
      ) {
        headers.set("Content-Security-Policy", OPAQUE_DOCUMENT_CSP);
      } else if (isReportIndex && s3Response.ok && s3Response.body) {
        // Text attachments stored in the report open as plain text.
        const document = await guardReportDocument(s3Response.body);
        body = document.body;
        // The guard changes the bytes, so the stored length and validator no longer apply.
        headers.delete("Content-Length");
        headers.delete("ETag");
        headers.delete("Accept-Ranges");
        if (!document.guarded) headers.set("Content-Security-Policy", OPAQUE_DOCUMENT_CSP);
      }
      if (hidesWorkerError && s3Response.ok) {
        const log = await s3Response.text();
        const end = log.lastIndexOf(WORKER_ERROR_SECTION);
        body = new Response(end === -1 ? log : log.slice(0, end)).body;
        headers.delete("Content-Length");
        headers.delete("ETag");
        headers.delete("Accept-Ranges");
      }
      headers.append("Vary", "Sec-Fetch-Dest, Sec-Fetch-Site");

      return new NextResponse(body, {
        status: s3Response.status,
        headers,
      });
    } catch (error) {
      console.error("[TEST-RESULTS] Error fetching from S3:", error);
      return notFound();
    }
  } catch (error) {
    console.error(`[TEST-RESULTS] Error processing request:`, error);
    return notFound();
  }
}
