import { logAuditEvent } from "@/lib/audit-logger";
import { liveJob } from "@/lib/deletion/visibility";
import { duplicateNameError } from "@/lib/name-conflict";
import { NameConflictError, rethrowNameConflict } from "@/lib/name-conflict-error";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/utils/db";
import {
  jobs,
  jobTests,
  tests as testsTable,
  testTags,
  tags,
  runs,
  JobStatus,
  jobNotificationSettings,
  JobType,
} from "@/db/schema";
import { desc, eq, inArray, and, asc, isNotNull, sql } from "drizzle-orm";
import { checkPermissionWithContext } from "@/lib/rbac/middleware";
import { z } from "zod";
import { updateJob, JOB_CONFLICT_ERROR, jobNameSchema, jobDescriptionSchema, MAX_JOB_TESTS } from "@/lib/server-actions/update-job";
import { requireAuthContext, isAuthError, authErrorStatus } from "@/lib/auth-context";
import { isUuid } from "@/lib/uuid";
import { subscriptionService } from "@/lib/services/subscription-service";
import { getNextRunDate } from "@/lib/cron-utils";
import { validateJobCron } from "@/lib/job-cron-validation";
import { alertThresholdError } from "@/lib/alert-thresholds";
import { scheduleJob } from "@/lib/job-scheduler";
import { validateNotificationProviderOwnership } from "@/lib/notification-providers/ownership";
import { isTestTypeCompatibleWithJobType, getJobTestTypeMismatchError } from "@/lib/script-type-validator";
import type { TestType } from "@/db/schema/types";
import { decodeStoredTestScript } from "@/lib/test-script";

import { randomUUID } from "crypto";
import { loadCreators } from "@/lib/creators";
import { publicRunFailureReason } from "@/lib/run-failure-reason";
import { runHasReportSql } from "@/lib/run-report";

import { permissionDeniedResponse } from "@/lib/deletion/org-state";
import { requireSessionSameOrigin } from "@/lib/security/same-origin";
import { readJsonBody } from "@/lib/http/read-capped-json";
import { parseRunbookUrl, RUNBOOK_URL_ERROR, safeRunbookUrl } from "@/lib/runbook-url";

/** How many of a job's newest started runs are searched for the one that started last. */
const LATEST_RUN_LOOKBACK = 20;

/** A non-numeric or absurdly large value (?limit=abc, ?page=1e20) would otherwise reach Postgres and fail the request with a 500. */
function integerParam(value: string | null, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  // Beyond 2^53 the value is not exact and (page - 1) * limit would overflow the bigint OFFSET.
  return Number.isSafeInteger(parsed) ? parsed : fallback;
}


interface Test {
  id: string;
  name?: string;
  title?: string;
  script?: string;
}

interface JobData {
  id?: string;
  name: string;
  cronSchedule?: string | null;
  description?: string | null;
  status?: JobStatus;
  timeoutSeconds: number;
  retryCount: number;
  config: Record<string, unknown>;
  tests: Test[];
  jobType?: JobType;
  alertConfig?: {
    enabled: boolean;
    notificationProviders: string[];
    alertOnFailure: boolean;
    alertOnSuccess: boolean;
    alertOnTimeout: boolean;
    failureThreshold: number;
    recoveryThreshold: number;
    customMessage: string;
    incidentEnabled?: boolean;
    incidentSeverity?: "sev1" | "sev2" | "sev3" | "sev4";
    autoResolveIncident?: boolean;
    runbookUrl?: string | null;
  };
  organizationId?: string;
  projectId?: string;
  createdByUserId?: string;
}

const MAX_ALERT_MESSAGE_LENGTH = 1000;

function hasDuplicateTestIds(tests: Test[]): boolean {
  const testIds = tests.map((test) => test.id);
  return new Set(testIds).size !== testIds.length;
}


// GET all jobs - OPTIMIZED: Uses batch queries instead of N+1 pattern
// SECURITY: Added default pagination to prevent fetching unlimited records
export async function GET(request: Request) {
  try {
    const context = await requireAuthContext();

    // Use current project context
    const targetProjectId = context.project.id;

    // PERFORMANCE: Use checkPermissionWithContext to avoid duplicate DB queries
    const canView = checkPermissionWithContext("job", "view", context);

    if (!canView) {
      return NextResponse.json(
        { error: "Insufficient permissions" },
        { status: 403 }
      );
    }

    // OPTIMIZED: Parse pagination params with sensible defaults
    const url = new URL(request.url);
    const page = Math.max(1, integerParam(url.searchParams.get("page"), 1));
    // Scripts can be large: only included when asked for, like GET /api/tests.
    const includeScript = url.searchParams.get("includeScript") === "true";
    // With scripts, a page is smaller: 100 jobs of many tests each could otherwise reach hundreds of MB.
    const maxLimit = includeScript ? 25 : 100;
    const limit = Math.min(maxLimit, Math.max(1, integerParam(url.searchParams.get("limit"), maxLimit)));
    const offset = (page - 1) * limit;

    // PERFORMANCE: Run count and paginated queries in parallel
    const whereCondition = and(
      eq(jobs.projectId, targetProjectId),
      eq(jobs.organizationId, context.organizationId),
      liveJob()
    );

    const [countResult, jobsResult] = await Promise.all([
      // Count query for accurate pagination metadata
      db
        .select({ count: sql<number>`count(*)` })
        .from(jobs)
        .where(whereCondition),
      // Query 1: Get jobs for this project with pagination
      db
        .select({
          id: jobs.id,
          name: jobs.name,
          description: jobs.description,
          cronSchedule: jobs.cronSchedule,
          status: jobs.status,
          alertConfig: jobs.alertConfig,
          createdAt: jobs.createdAt,
          updatedAt: jobs.updatedAt,
          organizationId: jobs.organizationId,
          projectId: jobs.projectId,
          createdByUserId: jobs.createdByUserId,
          lastRunAt: jobs.lastRunAt,
          nextRunAt: jobs.nextRunAt,
          jobType: jobs.jobType,
        })
        .from(jobs)
        .where(whereCondition)
        .orderBy(desc(jobs.createdAt)) // Sort by latest created first
        .limit(limit)
        .offset(offset),
    ]);

    const totalCount = Number(countResult[0]?.count ?? 0);
    const totalPages = Math.ceil(totalCount / limit);
    const hasNextPage = totalPages > 0 && page < totalPages;
    const hasPrevPage = totalPages > 0 && page > 1;

    if (jobsResult.length === 0) {
      return NextResponse.json({
        data: [],
        pagination: {
          total: totalCount,
          page,
          limit,
          totalPages,
          hasNextPage,
          hasPrevPage,
        },
      });
    }

    const jobIds = jobsResult.map((job) => job.id);
    // Latest by start time; a run still waiting to start counts only while the job has no started one. Runs start in about
    // the order they were created, so the newest few started ones hold it, and runs_job_created_idx finds those without a sort.
    const newestRuns = (count: number, startedOnly: boolean) =>
      db
        .select({
          id: runs.id,
          status: runs.status,
          startedAt: runs.startedAt,
          createdAt: runs.createdAt,
          completedAt: runs.completedAt,
          durationMs: runs.durationMs,
          errorDetails: runs.errorDetails,
        })
        .from(runs)
        .where(and(eq(runs.jobId, jobs.id), startedOnly ? isNotNull(runs.startedAt) : undefined))
        .orderBy(desc(runs.createdAt))
        .limit(count);
    const recentRuns = newestRuns(LATEST_RUN_LOOKBACK, true).unionAll(newestRuns(1, false)).as("recent_runs");
    const latestRun = db
      .select()
      .from(recentRuns)
      .orderBy(sql`${recentRuns.startedAt} desc nulls last`, desc(recentRuns.createdAt))
      .limit(1)
      .as("latest_run");

    // PERFORMANCE: Run independent queries in parallel
    // Query 2 (tests) and Query 4 (last runs) both depend only on jobIds
    const [allJobTests, allLastRuns] = await Promise.all([
      // Query 2: Batch fetch all tests for all jobs in one query
      db
        .select({
          jobId: jobTests.jobId,
          testId: testsTable.id,
          title: testsTable.title,
          description: testsTable.description,
          type: testsTable.type,
          priority: testsTable.priority,
          ...(includeScript && { script: testsTable.script }),
          createdAt: testsTable.createdAt,
          updatedAt: testsTable.updatedAt,
          orderPosition: jobTests.orderPosition,
        })
        .from(jobTests)
        .innerJoin(testsTable, eq(testsTable.id, jobTests.testId))
        .where(inArray(jobTests.jobId, jobIds))
        .orderBy(asc(jobTests.orderPosition)),

      // Query 4: latest run per job, looked up job by job: a few reads of runs_job_created_idx each, however many runs it has.
      db
        .select({
          jobId: jobs.id,
          id: latestRun.id,
          status: latestRun.status,
          startedAt: latestRun.startedAt,
          completedAt: latestRun.completedAt,
          durationMs: latestRun.durationMs,
          errorDetails: latestRun.errorDetails,
          // Out here it runs once per job; inside the lookup the planner expects every run and reads all reports.
          hasReport: runHasReportSql(latestRun.id),
        })
        .from(jobs)
        .innerJoinLateral(latestRun, sql`true`)
        .where(inArray(jobs.id, jobIds)),
    ]);

    // Query 3: Batch fetch all tags for all tests (depends on Query 2 results)
    const allTestIds = [...new Set(allJobTests.map((t) => t.testId))];
    const [allTestTags, creatorOf] = await Promise.all([
      allTestIds.length > 0
        ? db
            .select({
              testId: testTags.testId,
              tagId: tags.id,
              tagName: tags.name,
              tagColor: tags.color,
            })
            .from(testTags)
            .innerJoin(tags, eq(testTags.tagId, tags.id))
            .where(inArray(testTags.testId, allTestIds))
        : [],
      loadCreators(jobsResult.map((job) => job.createdByUserId)),
    ]);

    // Build lookup maps for O(1) access
    // Map: jobId -> tests[]
    const jobTestsMap = new Map<string, typeof allJobTests>();
    allJobTests.forEach((test) => {
      if (!jobTestsMap.has(test.jobId)) {
        jobTestsMap.set(test.jobId, []);
      }
      jobTestsMap.get(test.jobId)!.push(test);
    });

    // Map: testId -> tags[]
    const testTagsMap = new Map<
      string,
      Array<{ id: string; name: string; color: string | null }>
    >();
    allTestTags.forEach(({ testId, tagId, tagName, tagColor }) => {
      if (!testTagsMap.has(testId)) {
        testTagsMap.set(testId, []);
      }
      testTagsMap.get(testId)!.push({
        id: tagId,
        name: tagName,
        color: tagColor,
      });
    });

    // Map: jobId -> lastRun (only keep the first/most recent run per job)
    const lastRunMap = new Map<string, (typeof allLastRuns)[0]>();
    allLastRuns.forEach((run) => {
      if (run.jobId && !lastRunMap.has(run.jobId)) {
        lastRunMap.set(run.jobId, run);
      }
    });

    // Assemble the final result using the lookup maps
    const jobsWithTests = jobsResult.map((job) => {
      const testsForJob = jobTestsMap.get(job.id) || [];
      const lastRun = lastRunMap.get(job.id) || null;

      return {
        ...job,
        ...creatorOf(job.createdByUserId),
        lastRunAt: job.lastRunAt ? job.lastRunAt.toISOString() : null,
        nextRunAt: job.nextRunAt ? job.nextRunAt.toISOString() : null,
        tests: testsForJob.map((test) => ({
          id: test.testId,
          title: test.title,
          description: test.description,
          type: test.type,
          priority: test.priority,
          ...(includeScript && {
            script: "script" in test && test.script ? decodeStoredTestScript(test.script) : "",
          }),
          name: test.title || "",
          tags: testTagsMap.get(test.testId) || [],
          createdAt: test.createdAt ? test.createdAt.toISOString() : null,
          updatedAt: test.updatedAt ? test.updatedAt.toISOString() : null,
        })),
        lastRun: lastRun
          ? {
              id: lastRun.id,
              status: lastRun.status,
              errorDetails: publicRunFailureReason(lastRun.status, lastRun.errorDetails, lastRun.hasReport),
              durationMs: lastRun.durationMs,
              startedAt: lastRun.startedAt
                ? lastRun.startedAt.toISOString()
                : null,
              completedAt: lastRun.completedAt
                ? lastRun.completedAt.toISOString()
                : null,
            }
          : null,
        createdAt: job.createdAt ? job.createdAt.toISOString() : null,
        updatedAt: job.updatedAt ? job.updatedAt.toISOString() : null,
      };
    });

    // Return standardized response format for React Query hooks and CLI pagination
    return NextResponse.json({
      data: jobsWithTests,
      pagination: {
        total: totalCount,
        page,
        limit,
        totalPages,
        hasNextPage,
        hasPrevPage,
      },
    });
  } catch (error) {
    if (isAuthError(error)) {
      return NextResponse.json(
        { success: false, error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Failed to fetch jobs:", error);
    return NextResponse.json(
      { success: false, error: "Failed to fetch jobs" },
      { status: 500 }
    );
  }
}

// POST to create a new job
export async function POST(request: NextRequest) {
  try {


    // Regular job creation - use project context
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const { userId, project, organizationId } = context;
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const jobData: JobData = read.body;

    // Validate required fields
    const parsedFields = z.object({ name: jobNameSchema, description: jobDescriptionSchema.nullish() }).safeParse(jobData);
    if (!parsedFields.success) {
      return NextResponse.json({ success: false, error: parsedFields.error.issues[0].message }, { status: 400 });
    }
    jobData.name = parsedFields.data.name;
    if (jobData.jobType != null && jobData.jobType !== "playwright" && jobData.jobType !== "k6") {
      return NextResponse.json({ success: false, error: "jobType must be playwright or k6" }, { status: 400 });
    }

    const cronError = validateJobCron(jobData.cronSchedule);
    const thresholdError = alertThresholdError(jobData.alertConfig);
    if (cronError || thresholdError) {
      return NextResponse.json({ success: false, error: cronError ?? thresholdError }, { status: 400 });
    }
    // Stored and posted to every notification channel, so it must be bounded like the other free-text fields.
    const customMessage = jobData.alertConfig?.customMessage;
    if (typeof customMessage === "string" && customMessage.length > MAX_ALERT_MESSAGE_LENGTH) {
      return NextResponse.json(
        { success: false, error: `Alert message must be at most ${MAX_ALERT_MESSAGE_LENGTH} characters.` },
        { status: 400 },
      );
    }

    if (parseRunbookUrl(jobData.alertConfig?.runbookUrl) === null) {
      return NextResponse.json({ success: false, error: RUNBOOK_URL_ERROR }, { status: 400 });
    }

    if (!Array.isArray(jobData.tests) || jobData.tests.length === 0) {
      return NextResponse.json(
        {
          success: false,
          error: "At least one test is required to create a job.",
        },
        { status: 400 }
      );
    }

    if (jobData.tests.length > MAX_JOB_TESTS) {
      return NextResponse.json(
        { success: false, error: `A job can have at most ${MAX_JOB_TESTS} tests.` },
        { status: 400 }
      );
    }

    const invalidTest = jobData.tests.some((test) => !test?.id || !isUuid(test.id));
    if (invalidTest) {
      return NextResponse.json(
        {
          success: false,
          error: "Each job test must include a valid test ID.",
        },
        { status: 400 }
      );
    }

    if (hasDuplicateTestIds(jobData.tests)) {
      return NextResponse.json(
        {
          success: false,
          error: "Duplicate test IDs are not allowed in a job.",
        },
        { status: 400 }
      );
    }

    // Use current project context
    const targetProjectId = project.id;

    // Permission first, so a viewer is told 403 rather than the org's billing state
    const canCreate = checkPermissionWithContext("job", "create", context);

    if (!canCreate) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to create jobs");
    }

    // SECURITY: Validate subscription before allowing job creation
    try {
      await subscriptionService.blockUntilSubscribed(organizationId);
      await subscriptionService.requireValidPolarCustomer(organizationId);
    } catch (subscriptionError) {
      console.error("Subscription validation failed:", subscriptionError);
      const errorMessage = subscriptionError instanceof Error 
        ? subscriptionError.message 
        : "Subscription validation failed";
      return NextResponse.json(
        { success: false, error: errorMessage },
        { status: 402 } // Payment Required
      );
    }

    const nameError = await duplicateNameError("job", targetProjectId, jobData.name);
    if (nameError) return NextResponse.json({ success: false, error: nameError }, { status: 409 });

    // Validate alert configuration if enabled
    let validatedProviderIds: string[] = [];
    if (jobData.alertConfig?.enabled) {
      // Check if at least one notification provider is selected
      if (
        !jobData.alertConfig.notificationProviders ||
        jobData.alertConfig.notificationProviders.length === 0
      ) {
        return NextResponse.json(
          {
            error:
              "At least one notification channel must be selected when alerts are enabled",
          },
          { status: 400 }
        );
      }

      // Check notification channel limit
      const maxJobChannels = parseInt(
        process.env.MAX_JOB_NOTIFICATION_CHANNELS || "10",
        10
      );
      if (jobData.alertConfig.notificationProviders.length > maxJobChannels) {
        return NextResponse.json(
          {
            error: `You can only select up to ${maxJobChannels} notification channels`,
          },
          { status: 400 }
        );
      }

      // Check if at least one alert type is selected
      const alertTypesSelected = [
        jobData.alertConfig.alertOnFailure,
        jobData.alertConfig.alertOnSuccess,
        jobData.alertConfig.alertOnTimeout,
      ].some(Boolean);

      if (!alertTypesSelected) {
        return NextResponse.json(
          {
            error:
              "At least one alert type must be selected when alerts are enabled",
          },
          { status: 400 }
        );
      }

    }

    if (jobData.alertConfig?.notificationProviders?.length) {
      try {
        validatedProviderIds = await validateNotificationProviderOwnership({
          providerIds: jobData.alertConfig.notificationProviders,
          organizationId,
          projectId: targetProjectId,
        });
      } catch (providerValidationError) {
        return NextResponse.json(
          {
            error:
              providerValidationError instanceof Error
                ? providerValidationError.message
                : "Invalid or unauthorized notification provider IDs",
          },
          { status: 400 }
        );
      }
    }

    // Validate that all tests belong to this project and their types are compatible with the job type
    const resolvedJobType: "k6" | "playwright" = jobData.jobType === "k6" ? "k6" : "playwright";
    const testIds = jobData.tests.map((t) => t.id);
    const testRecords = await db
      .select({ id: testsTable.id, type: testsTable.type })
      .from(testsTable)
      .where(
        and(
          inArray(testsTable.id, testIds),
          eq(testsTable.projectId, project.id),
          eq(testsTable.organizationId, organizationId)
        )
      );

    // Check all tests exist
    const foundTestIds = new Set(testRecords.map((t) => t.id));
    const missingTests = testIds.filter((id) => !foundTestIds.has(id));
    if (missingTests.length > 0) {
      return NextResponse.json(
        {
          success: false,
          error: `Tests not found or not accessible: ${missingTests.join(", ")}`,
        },
        { status: 400 }
      );
    }

    // Validate test types are compatible with job type
    for (const testRecord of testRecords) {
      if (!isTestTypeCompatibleWithJobType(testRecord.type as TestType, resolvedJobType)) {
        return NextResponse.json(
          {
            success: false,
            error: getJobTestTypeMismatchError(testRecord.id, testRecord.type as TestType, resolvedJobType),
          },
          { status: 400 }
        );
      }
    }

    // Only the first test of a k6 job runs, so extra tests would be silently ignored.
    if (resolvedJobType === "k6" && jobData.tests && jobData.tests.length > 1) {
      return NextResponse.json(
        { success: false, error: "A k6 job runs exactly one performance test." },
        { status: 400 }
      );
    }

    // Generate a unique ID for the job
    const jobId = randomUUID();

    // Calculate next run date if cron schedule is provided
    let nextRunAt: Date | null = null;
    if (jobData.cronSchedule && jobData.cronSchedule.trim() !== "") {
      try {
        nextRunAt = getNextRunDate(jobData.cronSchedule);
      } catch (error) {
        console.error('Failed to calculate next run date for cron "%s":', jobData.cronSchedule, error);
        // Continue without nextRunAt - the schedule can still be set up
      }
    }

    // Insert job, provider links, and test relations atomically
    await db.transaction(async (tx) => {
      const [newJob] = await tx
        .insert(jobs)
        .values({
          id: jobId,
          name: jobData.name,
          description: jobData.description || null,
          cronSchedule: jobData.cronSchedule || null,
          nextRunAt: nextRunAt,
          status: "pending", // a client-supplied status is never trusted
          alertConfig: jobData.alertConfig
            ? {
                enabled: Boolean(jobData.alertConfig.enabled),
                notificationProviders: validatedProviderIds,
                alertOnFailure:
                  jobData.alertConfig.alertOnFailure !== undefined
                    ? Boolean(jobData.alertConfig.alertOnFailure)
                    : true,
                alertOnSuccess: Boolean(jobData.alertConfig.alertOnSuccess),
                alertOnTimeout: Boolean(jobData.alertConfig.alertOnTimeout),
                failureThreshold:
                  typeof jobData.alertConfig.failureThreshold === "number"
                    ? jobData.alertConfig.failureThreshold
                    : 1,
                recoveryThreshold:
                  typeof jobData.alertConfig.recoveryThreshold === "number"
                    ? jobData.alertConfig.recoveryThreshold
                    : 1,
                customMessage:
                  typeof jobData.alertConfig.customMessage === "string"
                    ? jobData.alertConfig.customMessage
                    : "",
                incidentEnabled: typeof jobData.alertConfig.incidentEnabled === "boolean" ? jobData.alertConfig.incidentEnabled : undefined,
                incidentSeverity: ["sev1", "sev2", "sev3", "sev4"].includes(jobData.alertConfig.incidentSeverity as string) ? jobData.alertConfig.incidentSeverity : undefined,
                autoResolveIncident: typeof jobData.alertConfig.autoResolveIncident === "boolean" ? jobData.alertConfig.autoResolveIncident : undefined,
                runbookUrl: safeRunbookUrl(jobData.alertConfig.runbookUrl),
              }
            : null,
          organizationId: organizationId,
          projectId: targetProjectId,
          createdByUserId: userId, // Use authenticated user ID
          jobType: jobData.jobType === "k6" ? "k6" : "playwright",
        })
        .returning();

      if (
        newJob &&
        jobData.alertConfig?.enabled &&
        validatedProviderIds.length > 0
      ) {
        await tx.insert(jobNotificationSettings).values(
          validatedProviderIds.map((providerId) => ({
            jobId: newJob.id,
            notificationProviderId: providerId,
          }))
        );
      }

      if (jobData.tests && jobData.tests.length > 0) {
        const jobTestValues = jobData.tests.map((test, index) => ({
          jobId: jobId,
          testId: test.id,
          orderPosition: index,
        }));

        await tx.insert(jobTests).values(jobTestValues);
      }

    }).catch(rethrowNameConflict("job", jobData.name));

    await logAuditEvent({
      userId,
      organizationId,
      action: "job_created",
      resource: "job",
      resourceId: jobId,
      metadata: { jobName: jobData.name, projectId: project.id, projectName: project.name, testsCount: jobData.tests?.length ?? 0, cronSchedule: jobData.cronSchedule },
      success: true,
    });

    // If a cronSchedule is provided, set up the job scheduler
    let scheduledJobId = null;
    let scheduleWarning: string | undefined;
    if (jobData.cronSchedule && jobData.cronSchedule.trim() !== "") {
      try {
        scheduledJobId = await scheduleJob({
          name: jobData.name,
          cron: jobData.cronSchedule,
          jobId,
          retryLimit: 3,
        });

        // Best-effort: the repeatable is registered; the init sync rewrites a missed id.
        if (scheduledJobId) {
          await db
            .update(jobs)
            .set({ scheduledJobId })
            .where(eq(jobs.id, jobId))
            .catch((error) => console.error("Failed to store the scheduler ID:", error));
        }

        console.log(`Job ${jobId} scheduled with scheduler ID ${scheduledJobId}`);
      } catch (scheduleError) {
        console.error("Failed to schedule job:", scheduleError);
        // The job exists and can be run manually, but nothing will run it on schedule.
        scheduleWarning = "Job created, but its schedule could not be registered.";
        nextRunAt = null;
        await db.update(jobs).set({ nextRunAt: null }).where(eq(jobs.id, jobId))
          .catch((error) => console.error("Failed to clear nextRunAt:", error));
      }
    }

    return NextResponse.json({
      success: true,
      job: {
        id: jobId,
        name: jobData.name,
        description: jobData.description || "",
        cronSchedule: jobData.cronSchedule,
        nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
        scheduledJobId,
        jobType: jobData.jobType === "k6" ? "k6" : "playwright",
        ...(scheduleWarning ? { warning: scheduleWarning } : {}),
      },
    });
  } catch (error) {
    if (error instanceof NameConflictError) {
      return NextResponse.json({ success: false, error: error.message }, { status: 409 });
    }
    if (isAuthError(error)) {
      return NextResponse.json(
        { success: false, error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }
    console.error("Error creating job:", error);
    return NextResponse.json(
      { success: false, error: "Failed to create job" },
      { status: 500 }
    );
  }
}

// PUT to update an existing job
export async function PUT(request: Request) {
  try {
    const read = await readJsonBody(request);
    if (read instanceof NextResponse) return read;
    const jobData: JobData = read.body;

    if (!jobData.id) {
      return NextResponse.json(
        { success: false, error: "Job ID is required" },
        { status: 400 }
      );
    }

    const targetJobId = jobData.id;

    // Get current project context (includes auth verification)
    const context = await requireAuthContext();
    const originError = requireSessionSameOrigin(request, context.isCliAuth);
    if (originError) return originError;
    const { project, organizationId } = context;

    if (!isUuid(targetJobId)) {
      return NextResponse.json({ success: false, error: "Job not found" }, { status: 404 });
    }
    if (jobData.jobType != null && jobData.jobType !== "playwright" && jobData.jobType !== "k6") {
      return NextResponse.json({ success: false, error: "jobType must be playwright or k6" }, { status: 400 });
    }

    // Validate required fields
    if (!jobData.name) {
      return NextResponse.json(
        {
          success: false,
          error: "Missing required field: name is required.",
        },
        { status: 400 }
      );
    }
    const parsedName = jobNameSchema.safeParse(jobData.name);
    if (!parsedName.success) {
      return NextResponse.json({ success: false, error: parsedName.error.issues[0].message }, { status: 400 });
    }
    jobData.name = parsedName.data;

    const cronError = validateJobCron(jobData.cronSchedule);
    const thresholdError = alertThresholdError(jobData.alertConfig);
    if (cronError || thresholdError) {
      return NextResponse.json({ success: false, error: cronError ?? thresholdError }, { status: 400 });
    }

    if (!Array.isArray(jobData.tests) || jobData.tests.length === 0) {
      return NextResponse.json(
        { success: false, error: "At least one test is required to update a job." },
        { status: 400 }
      );
    }

    const invalidTest = jobData.tests.some((test) => !test?.id || !isUuid(test.id));
    if (invalidTest) {
      return NextResponse.json(
        { success: false, error: "Each job test must include a valid test ID." },
        { status: 400 }
      );
    }

    if (hasDuplicateTestIds(jobData.tests)) {
      return NextResponse.json(
        {
          success: false,
          error: "Duplicate test IDs are not allowed in a job.",
        },
        { status: 400 }
      );
    }

    // Check if job exists and belongs to current project
    const existingJob = await db
      .select({
        id: jobs.id,
        projectId: jobs.projectId,
        organizationId: jobs.organizationId,
        jobType: jobs.jobType,
        cronSchedule: jobs.cronSchedule,
        description: jobs.description,
        alertConfig: jobs.alertConfig,
        updatedAt: jobs.updatedAt,
        name: jobs.name,
      })
      .from(jobs)
      .where(and(eq(jobs.id, targetJobId), liveJob()))
      .limit(1);

    if (existingJob.length === 0) {
      return NextResponse.json(
        { success: false, error: "Job not found" },
        { status: 404 }
      );
    }

    // Verify job belongs to current project and organization
    if (
      existingJob[0].projectId !== project.id ||
      existingJob[0].organizationId !== organizationId
    ) {
      return NextResponse.json(
        { success: false, error: "Job not found" },
        { status: 404 }
      );
    }

    // Check permission to update jobs
    const canEdit = checkPermissionWithContext("job", "update", context);

    if (!canEdit) {
      return await permissionDeniedResponse(organizationId, "Insufficient permissions to edit jobs");
    }

    const nameError = await duplicateNameError("job", project.id, jobData.name, {
      id: existingJob[0].id,
      name: existingJob[0].name,
    });
    if (nameError) return NextResponse.json({ success: false, error: nameError }, { status: 409 });

    const requestedProviderIds = jobData.alertConfig?.notificationProviders ?? [];
    let validatedUpdateProviderIds: string[] = [];
    if (requestedProviderIds.length > 0) {
      try {
        validatedUpdateProviderIds = await validateNotificationProviderOwnership({
          providerIds: requestedProviderIds,
          organizationId,
          projectId: project.id,
        });
      } catch {
        return NextResponse.json(
          { success: false, error: "Invalid or unauthorized notification provider IDs" },
          { status: 400 }
        );
      }
    }

    const persistedJobType: "k6" | "playwright" =
      existingJob[0].jobType === "k6" ? "k6" : "playwright";
    if (jobData.jobType && jobData.jobType !== persistedJobType) {
      return NextResponse.json(
        {
          success: false,
          error: "Job type cannot be changed after creation.",
        },
        { status: 400 }
      );
    }

    // Validate that all tests belong to this project and their types are compatible with the job type
    const updateJobType: "k6" | "playwright" = persistedJobType;
    const updateTestIds = jobData.tests!.map((t) => t.id);
    const updateTestRecords = await db
      .select({ id: testsTable.id, type: testsTable.type })
      .from(testsTable)
      .where(
        and(
          inArray(testsTable.id, updateTestIds),
          eq(testsTable.projectId, project.id),
          eq(testsTable.organizationId, organizationId)
        )
      );

    // Check all tests exist
    const foundUpdateTestIds = new Set(updateTestRecords.map((t) => t.id));
    const missingUpdateTests = updateTestIds.filter((id) => !foundUpdateTestIds.has(id));
    if (missingUpdateTests.length > 0) {
      return NextResponse.json(
        {
          success: false,
          error: `Tests not found or not accessible: ${missingUpdateTests.join(", ")}`,
        },
        { status: 400 }
      );
    }

    // Validate test types are compatible with job type
    for (const testRecord of updateTestRecords) {
      if (!isTestTypeCompatibleWithJobType(testRecord.type as TestType, updateJobType)) {
        return NextResponse.json(
          {
            success: false,
            error: getJobTestTypeMismatchError(testRecord.id, testRecord.type as TestType, updateJobType),
          },
          { status: 400 }
        );
      }
    }

    // Same path as PATCH/PUT /api/jobs/[id]: validates the cron, reschedules, syncs notifications. A
    // client-supplied status is never written.
    // An omitted cronSchedule keeps the stored one (as PATCH does); an explicit "" or null clears it.
    // An omitted alertConfig keeps the stored alerts too.
    const scheduleOmitted = jobData.cronSchedule === undefined;
    const effectiveCron = scheduleOmitted ? existingJob[0].cronSchedule : jobData.cronSchedule;
    const descriptionOmitted = jobData.description === undefined;
    const effectiveDescription = descriptionOmitted ? existingJob[0].description ?? "" : jobData.description || "";
    const alertsOmitted = jobData.alertConfig === undefined;
    const result = await updateJob(
      {
        jobId: targetJobId,
        name: jobData.name,
        description: effectiveDescription,
        // An inherited value only applies if the job is unchanged since it was read here.
        ...(scheduleOmitted || descriptionOmitted || alertsOmitted ? { expectedUpdatedAt: existingJob[0].updatedAt?.toISOString() ?? null } : {}),
        cronSchedule: effectiveCron || undefined,
        tests: jobData.tests.map((test) => ({ id: test.id })),
        alertConfig: jobData.alertConfig
          ? { ...jobData.alertConfig, notificationProviders: validatedUpdateProviderIds }
          : alertsOmitted ? existingJob[0].alertConfig ?? undefined : undefined,
      },
      { userId: context.userId, project, organizationId, orgPendingDeletion: context.orgPendingDeletion, inherited: { cronSchedule: scheduleOmitted, description: descriptionOmitted, alertConfig: alertsOmitted } },
    );
    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.message ?? (typeof result.error === "string" ? result.error : "Failed to update job") },
        { status: result.message === JOB_CONFLICT_ERROR || ("code" in result && result.code === "name_taken") ? 409 : 400 }
      );
    }

    return NextResponse.json({
      success: true,
      job: {
        id: targetJobId,
        name: jobData.name,
        description: effectiveDescription,
        cronSchedule: effectiveCron || null,
        nextRunAt: result.job?.nextRunAt ?? null,
        ...(result.job?.warning ? { warning: result.job.warning } : {}),
      },
    });
  } catch (error) {
    console.error("Error updating job:", error);

    // Handle authentication/authorization errors
    if (isAuthError(error)) {
      return NextResponse.json(
        { success: false, error: error instanceof Error ? error.message : "Authentication required" },
        { status: authErrorStatus(error) }
      );
    }

    if (error instanceof Error && error.message.includes("not found")) {
      return NextResponse.json(
        { success: false, error: "Resource not found or access denied" },
        { status: 404 }
      );
    }

    return NextResponse.json(
      { success: false, error: "Failed to update job" },
      { status: 500 }
    );
  }
}
