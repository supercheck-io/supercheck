import {
  JOB_ALERT_MAX_REDELIVERIES,
  PENDING_JOB_ALERT_KEY,
  withPendingJobAlert,
  type PendingJobAlert,
} from './pending-job-alert';
import { isTransientDbError, retryWhileDatabaseIsAway } from './db-retry';
import { canPersistRunCallback } from './run-callback';
import { UnrecoverableError } from 'bullmq';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { liveJob, liveRunOfLiveJob } from '../../db/deletion-visibility';
import * as schema from '../../db/schema'; // Import the schema we copied
import {
  reports,
  jobs,
  runs,
  TestRunStatus,
  alertHistory,
  AlertDeliveryMetadata,
  AlertType,
  AlertStatus,
} from '../../db/schema'; // Specifically import reports table
import {
  eq,
  and,
  or,
  ne,
  notExists,
  notInArray,
  isNull,
  not,
  sql,
  desc,
  inArray,
  type SQL,
} from 'drizzle-orm';
import { ReportMetadata } from '../interfaces'; // Import our interface
import { NotificationProvider } from '../../notification/notification.service';
import { decryptNotificationProviderConfig } from '../../common/notification-provider-crypto';
import { replaceNul } from '../../common/utils/replace-nul';
import { DB_PROVIDER_TOKEN } from '../../db/db.constants';
import type { ExecutionUsageTransaction } from './execution-usage-receipts';
import { RUN_CANCELLATION_MARKER } from '../../common/services/cancellation.service';
import { WORKER_INTERRUPTED_ERROR } from '../../common/security/container-executor.service';

// Re-export from canonical location for backward compatibility.
// All new code should import directly from '../../db/db.constants'.
export { DB_PROVIDER_TOKEN };
export { isTransientDbError };

/** Not a cancelled or restart-interrupted run: those are neither a failure nor a pass. App copy: runSaysNothingSql. */
const runSaysSomething = or(
  isNull(runs.errorDetails),
  notInArray(runs.errorDetails, [
    RUN_CANCELLATION_MARKER,
    WORKER_INTERRUPTED_ERROR,
  ]),
);

type JobAlertClaim = {
  jobId: string;
  runId: string;
  observedAt?: Date;
  redelivery?: boolean;
  shouldAlert: (state: { sent: number; lastSentAt: Date | null }) => boolean;
};

@Injectable()
export class DbService implements OnModuleInit {
  private readonly logger = new Logger(DbService.name);

  constructor(
    @Inject(DB_PROVIDER_TOKEN)
    private dbInstance: PostgresJsDatabase<typeof schema>,
    private configService: ConfigService,
  ) {
    this.logger.log('Drizzle ORM initialized.');
  }

  onModuleInit() {
    // Optional: Test connection on startup
    try {
      this.dbInstance.select({ now: sql`now()` });
      this.logger.log('Database connection successful.');
    } catch (error) {
      const errorToLog =
        error instanceof Error ? error : new Error(String(error));
      this.logger.error('Database connection failed!', errorToLog);
    }
  }

  get db(): PostgresJsDatabase<typeof schema> {
    return this.dbInstance;
  }

  /**
   * Stores or updates report metadata. Waits while the database is briefly away; a final failure is logged, never thrown.
   */
  async storeReportMetadata(metadata: ReportMetadata): Promise<void> {
    const { entityId, entityType, status } = metadata;
    this.logger.debug(
      `Storing report metadata for ${entityType}/${entityId} with status ${status}`,
    );

    // Callers never rethrow from here: a throw would send execution.service into its catch, which rewrites a passed report to 'failed'.
    await retryWhileDatabaseIsAway(
      () => this.writeReportMetadata(metadata),
      (error, attempt) =>
        this.logger.warn(
          `Retrying report metadata write for ${entityType}/${entityId} (attempt ${attempt} failed): ${error instanceof Error ? error.message : String(error)}`,
        ),
    ).catch((error: unknown) =>
      this.logger.error(
        `Error storing report metadata for ${entityType}/${entityId}: ${error instanceof Error ? error.message : String(error)}`,
        error instanceof Error ? error.stack : undefined,
      ),
    );
  }

  private async writeReportMetadata(metadata: ReportMetadata): Promise<void> {
    const { entityId, entityType, reportPath, status, s3Url } = metadata;
    await this.db.transaction(async (tx) => {
      if (!(await canPersistRunCallback(tx))) return;

      for (const id of new Set(
        [entityId, metadata.aliasEntityId].filter((id): id is string => !!id),
      )) {
        await tx
          .insert(reports)
          .values({
            entityId: id,
            entityType,
            reportPath,
            status,
            s3Url,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoUpdate({
            target: [reports.entityType, reports.entityId],
            set: { reportPath, status, s3Url, updatedAt: new Date() },
          });
      }
    });
  }

  /**
   * Updates the status and duration of a run in the runs table
   * @param runId The ID of the run to update
   * @param status The new status to set
   * @param duration The duration of the run (string like "3s" or "1m 30s")
   * @param errorDetails Optional error details to store
   */
  async updateRunStatus(
    runId: string,
    status: TestRunStatus,
    duration?: string,
    errorDetails?: string,
    transaction?: ExecutionUsageTransaction,
    /** The job alert this final status owes; saved with it so a crash before sending cannot lose the alert. */
    pendingAlert?: PendingJobAlert,
    /** When the run ended, if saving it had to wait. */
    finishedAt?: Date,
  ): Promise<void> {
    this.logger.debug(
      `Updating run ${runId} with status ${status} and duration ${duration}`,
    );

    try {
      const now = finishedAt ?? new Date();
      const database = transaction ?? this.dbInstance;
      const updateData: {
        status: TestRunStatus;
        durationMs?: number;
        completedAt?: Date;
        startedAt?: Date;
        errorDetails?: string | null | SQL;
        artifactPaths?: any;
        metadata?: SQL;
      } = {
        status,
      };
      if (pendingAlert)
        updateData.metadata = withPendingJobAlert(runs.metadata, pendingAlert);

      // Add duration if provided - convert string duration to milliseconds. A blocked run never executed, so it
      // keeps no duration even when the caller passes '0': a stored 0 would pull the average run time down.
      if (duration && status !== 'blocked') {
        let durationSeconds = 0;

        if (duration.includes('m')) {
          // Format like "1m 30s"
          const minutes = parseInt(duration.split('m')[0].trim(), 10) || 0;
          const secondsMatch = duration.match(/(\d+)s/);
          const seconds = secondsMatch ? parseInt(secondsMatch[1], 10) : 0;
          durationSeconds = minutes * 60 + seconds;
        } else {
          // Format like "45s" or just number
          const secondsMatch =
            duration.match(/(\d+)s/) || duration.match(/^(\d+)$/);
          durationSeconds = secondsMatch ? parseInt(secondsMatch[1], 10) : 0;
        }

        // Store duration in milliseconds only
        updateData.durationMs = durationSeconds * 1000;
      }

      // Add completedAt timestamp for terminal statuses
      if (['failed', 'passed', 'error', 'blocked'].includes(status)) {
        updateData.completedAt = now;

        // If no duration provided, calculate from startedAt. A blocked run never executed: its
        // startedAt is the queue time, so it gets no duration.
        if (!duration && status !== 'blocked') {
          try {
            const existingRun = await database
              .select({ startedAt: runs.startedAt })
              .from(runs)
              .where(eq(runs.id, runId))
              .limit(1);

            if (existingRun.length > 0 && existingRun[0].startedAt) {
              const durationMs =
                now.getTime() - existingRun[0].startedAt.getTime();
              updateData.durationMs = durationMs;
            }
          } catch (e) {
            this.logger.warn(
              `Could not calculate duration for run ${runId}: ${e}`,
            );
          }
        }
      }

      // Add error details if provided
      if (errorDetails) {
        updateData.errorDetails = replaceNul(errorDetails);
      } else if (status === 'passed' || status === 'failed') {
        // Completion wins a late-cancel race: drop a stale cancellation marker from a finished run, and
        // only that marker (any other recorded detail stays).
        updateData.errorDetails = sql`CASE WHEN ${runs.errorDetails} = ${RUN_CANCELLATION_MARKER} THEN NULL ELSE ${runs.errorDetails} END`;
      }

      // Update the database
      await database
        .update(runs)
        .set(updateData)
        .where(
          and(eq(runs.id, runId), inArray(runs.status, ['queued', 'running'])),
        );

      this.logger.log(
        `Successfully updated run ${runId} with status ${status}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to update run status: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw error;
    }
  }

  /** Merges keys into runs.metadata without clobbering what else is stored there. */
  async mergeRunMetadata(
    runId: string,
    patch: Record<string, unknown>,
  ): Promise<void> {
    await this.dbInstance
      .update(runs)
      .set({
        metadata: sql`coalesce(${runs.metadata}, '{}'::jsonb) || ${JSON.stringify(replaceNul(patch))}::text::jsonb`,
      })
      .where(eq(runs.id, runId));
  }

  /**
   * Takes over job alerts whose worker never finished them. The lease is renewed in the same statement, so
   * concurrent sweeps on several workers never take the same one. Alerts older than a day are dropped.
   */
  async claimDueJobAlerts(limit = 20) {
    const pending = sql`${runs.metadata}->${PENDING_JOB_ALERT_KEY}::text`;
    const due = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          sql`${runs.completedAt} > now() - interval '1 day'`,
          sql`(${pending}->>'dueAt')::numeric < extract(epoch from now())`,
          sql`coalesce((${pending}->>'attempts')::int, 0) < ${JOB_ALERT_MAX_REDELIVERIES}`,
        ),
      )
      .orderBy(runs.completedAt)
      .limit(limit)
      .for('update', { skipLocked: true });
    const claimed = await this.db
      .update(runs)
      .set({
        metadata: withPendingJobAlert(
          runs.metadata,
          sql`(${pending}) || jsonb_build_object('attempts', coalesce((${pending}->>'attempts')::int, 0) + 1)`,
        ),
      })
      .where(inArray(runs.id, due))
      .returning({
        runId: runs.id,
        jobId: runs.jobId,
        completedAt: runs.completedAt,
        errorDetails: runs.errorDetails,
        alert: sql<PendingJobAlert>`${pending}`,
      });
    return claimed;
  }

  /** The run's job alert was handled (sent, or not called for). */
  async clearPendingJobAlert(runId: string): Promise<void> {
    await this.db
      .update(runs)
      .set({ metadata: sql`${runs.metadata} - ${PENDING_JOB_ALERT_KEY}::text` })
      .where(
        and(
          eq(runs.id, runId),
          sql`${runs.metadata} ? ${PENDING_JOB_ALERT_KEY}::text`,
        ),
      );
  }

  /** Channels that already received this run's success alert, so a redelivery skips them. */
  async getSuccessAlertedProviders(runId: string): Promise<Set<string>> {
    const rows = await this.db
      .select({ provider: alertHistory.provider })
      .from(alertHistory)
      .where(
        and(
          eq(alertHistory.runId, runId),
          eq(alertHistory.type, 'job_success'),
          eq(alertHistory.status, 'sent'),
        ),
      );
    return new Set(rows.map((row) => row.provider));
  }

  /**
   * Gets a job by ID including alert configuration with RBAC filtering
   * @param jobId The ID of the job to retrieve
   * @param organizationId The organization ID for RBAC filtering
   * @param projectId The project ID for RBAC filtering
   */
  async getJobById(
    jobId: string,
    organizationId?: string,
    projectId?: string,
  ): Promise<any> {
    try {
      // Build where condition with RBAC filtering if context is provided
      const whereConditions = [eq(schema.jobs.id, jobId), liveJob()];

      if (organizationId) {
        whereConditions.push(eq(schema.jobs.organizationId, organizationId));
      }
      if (projectId) {
        whereConditions.push(eq(schema.jobs.projectId, projectId));
      }

      const job = await this.db.query.jobs.findFirst({
        where:
          whereConditions.length > 1
            ? and(...whereConditions)
            : whereConditions[0],
      });

      if (!job && (organizationId || projectId)) {
        this.logger.warn(
          `Job ${jobId} not found or access denied for organization ${organizationId}, project ${projectId}`,
        );
        return null;
      }

      // A job being deleted reads as missing: callers skip alerts and bookkeeping for it.
      return job ?? null;
    } catch (error) {
      this.logger.error(
        `Failed to get job ${jobId}: ${(error as Error).message}`,
      );
      throw error;
    }
  }

  /** True once the job's delete request has committed (the job is flagged); false on a lookup error. */
  async isJobDeleting(jobId: string | null | undefined): Promise<boolean> {
    if (!jobId) return false;
    try {
      const [row] = await this.db
        .select({ id: schema.jobs.id })
        .from(schema.jobs)
        .where(and(eq(schema.jobs.id, jobId), not(liveJob())))
        .limit(1);
      return !!row;
    } catch (error) {
      this.logger.warn(
        `Could not check deletion state of job ${jobId}: ${(error as Error).message}`,
      );
      return false;
    }
  }

  /**
   * Gets the last run for a job
   * @param jobId The ID of the job to get the last run for
   */
  async getLastRunForJob(jobId: string): Promise<any> {
    try {
      const lastRun = await this.db.query.runs.findFirst({
        where: eq(schema.runs.jobId, jobId),
        orderBy: [desc(schema.runs.completedAt)],
      });
      return lastRun;
    } catch (error) {
      this.logger.error(
        `Failed to get last run for job ${jobId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Gets project information by ID
   * @param projectId The project ID
   */
  async getProjectById(
    projectId: string,
  ): Promise<{ id: string; name: string; organizationId: string } | null> {
    try {
      const project = await this.db.query.projects.findFirst({
        where: eq(schema.projects.id, projectId),
        columns: { id: true, name: true, organizationId: true },
      });
      return project ?? null;
    } catch (error) {
      this.logger.error(
        `Failed to get project ${projectId}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * Gets notification providers by IDs with RBAC filtering
   * @param providerIds Array of provider IDs
   * @param organizationId The organization ID for RBAC filtering
   * @param projectId The project ID for RBAC filtering
   */
  async getNotificationProviders(
    providerIds: string[],
    organizationId?: string,
    projectId?: string,
  ): Promise<NotificationProvider[]> {
    try {
      if (!providerIds || providerIds.length === 0) {
        return [];
      }

      // Build where conditions with RBAC filtering
      const conditions: SQL[] = [
        inArray(schema.notificationProviders.id, providerIds),
        eq(schema.notificationProviders.isEnabled, true),
      ];

      if (organizationId) {
        conditions.push(
          eq(schema.notificationProviders.organizationId, organizationId),
        );
      }
      if (projectId) {
        conditions.push(eq(schema.notificationProviders.projectId, projectId));
      }

      const providers = await this.db.query.notificationProviders.findMany({
        where: and(...conditions),
      });

      this.logger.debug(
        `Found ${providers?.length || 0} notification providers for org ${organizationId}, project ${projectId}`,
      );

      // Map the database result to NotificationProvider interface
      return (providers || []).map((provider) => ({
        id: provider.id,
        type: provider.type,
        config: decryptNotificationProviderConfig(
          provider.config,
          provider.projectId ?? undefined,
        ),
      }));
    } catch (error) {
      this.logger.error(
        `Failed to get notification providers: ${(error as Error).message}`,
      );
      // Not an empty list: the caller would take the alert as not called for instead of keeping it owed.
      throw error;
    }
  }

  /**
   * Saves an alert history record to the database
   */
  async saveAlertHistory(
    jobId: string,
    type: AlertType,
    provider: string,
    status: AlertStatus,
    message: string,
    errorMessage?: string,
    jobNameOverride?: string,
    deliveryMetadata?: AlertDeliveryMetadata,
    id?: string,
    runId?: string,
    /** When the run behind the alert finished; incident recovery compares it, not sentAt. */
    observedAt?: Date,
  ): Promise<{ id: string; status: AlertStatus }> {
    try {
      let jobName = jobNameOverride;

      if (!jobName) {
        // Get the actual job name - no need for RBAC filtering here since we're just getting the name
        const job = (await this.getJobById(jobId)) as { name?: string } | null;
        jobName = job?.name || `Job ${jobId}`;
      }

      const [created] = await this.db
        .insert(alertHistory)
        .values({
          ...(id ? { id } : {}),
          projectId: sql`(select project_id from jobs where id = ${jobId})`,
          jobId,
          runId,
          type,
          provider,
          status,
          message,
          sentAt: new Date(),
          observedAt,
          errorMessage,
          deliveryMetadata,
          target: jobName,
          targetType: 'job',
        })
        // A caller-supplied id makes a retry after a lost acknowledgement a no-op.
        .onConflictDoNothing()
        .returning({ id: alertHistory.id, status: alertHistory.status });

      this.logger.log(
        `Successfully saved alert history for job ${jobId} with status: ${status}`,
      );
      return created ?? { id: id as string, status };
    } catch (error) {
      this.logger.error(
        `Failed to save alert history for job ${jobId}:`,
        error,
      );
      throw new Error('Internal Server Error');
    }
  }

  /**
   * Get recent runs for a job to check alert thresholds. `finishedBy` leaves out runs that finished later, so a
   * redelivered alert is judged on the history its run had. `withoutBlocked` leaves out runs that never started, so
   * they do not hide the runs around them.
   */
  async getRecentRunsForJob(
    jobId: string,
    limit: number = 5,
    finishedBy?: Date,
    withoutBlocked = false,
  ) {
    try {
      const runs = await this.db
        .select({
          id: schema.runs.id,
          status: schema.runs.status,
          errorDetails: schema.runs.errorDetails,
          createdAt: schema.runs.createdAt,
          completedAt: schema.runs.completedAt,
        })
        .from(schema.runs)
        .where(
          and(
            eq(schema.runs.jobId, jobId),
            runSaysSomething,
            inArray(sql<string>`${schema.runs.status}`, [
              'passed',
              'failed',
              'error',
              ...(withoutBlocked ? [] : ['blocked']),
              'skipped',
            ]),
            finishedBy
              ? sql`coalesce(${schema.runs.completedAt}, ${schema.runs.createdAt}) <= ${finishedBy.toISOString()}::timestamptz`
              : undefined,
          ),
        )
        .orderBy(desc(schema.runs.createdAt), desc(schema.runs.id))
        .limit(limit);

      return runs;
    } catch (error) {
      this.logger.error(
        `Failed to get recent runs for job ${jobId}: ${(error as Error).message}`,
      );
      throw error; // An empty history would decide the alert wrongly; see getNotificationProviders.
    }
  }

  /**
   * Failure alerts actually delivered since the job's current failing streak began (its last non-failing run).
   * One alert fans out to a row per provider, so the count is the busiest provider's, not the row total.
   */
  /**
   * Paging channels with an open page for this job: their newest job alert row is a delivered failure or
   * timeout (a delivered success means it was already resolved).
   */
  async getOpenJobPages(
    jobId: string,
    providerIds: string[],
  ): Promise<Set<string>> {
    if (providerIds.length === 0) return new Set();
    try {
      const rows = await this.db
        .selectDistinctOn([schema.alertHistory.provider], {
          provider: schema.alertHistory.provider,
          type: schema.alertHistory.type,
          status: schema.alertHistory.status,
        })
        .from(schema.alertHistory)
        .where(
          and(
            eq(schema.alertHistory.jobId, jobId),
            inArray(schema.alertHistory.provider, providerIds),
            inArray(schema.alertHistory.type, [
              'job_failed',
              'job_timeout',
              'job_success',
            ]),
            eq(schema.alertHistory.status, 'sent'),
          ),
        )
        // By when each send finished (delivery metadata), not when its row was reserved: a failure reserved
        // before a resolve but delivered after it has reopened the page.
        .orderBy(
          schema.alertHistory.provider,
          desc(
            sql`coalesce((${schema.alertHistory.deliveryMetadata}->'delivery'->>'sentAt')::timestamptz, ${schema.alertHistory.sentAt})`,
          ),
        );
      return new Set(
        rows
          .filter((row) => row.type !== 'job_success')
          .map((row) => row.provider),
      );
    } catch (error) {
      this.logger.error(
        `Failed to read open pages for job ${jobId}: ${(error as Error).message}`,
      );
      throw error; // Nothing is sent yet, so the owed alert is retried and the page still gets its resolve.
    }
  }

  async getJobAlertStreakState(
    jobId: string,
    redelivery?: { runId: string; finishedAt: Date },
  ): Promise<{ sent: number; lastSentAt: Date | null; unknown?: boolean }> {
    try {
      return await this.queryJobAlertStreak(
        jobId,
        this.db,
        redelivery?.runId,
        redelivery?.finishedAt,
      );
    } catch (error) {
      // Unknown history must not silence a failing job, nor alert on every run: flag it so the caller
      // falls back to the positional rule.
      this.logger.error(
        `Failed to read alert history for job ${jobId}: ${(error as Error).message}`,
      );
      return { sent: 0, lastSentAt: null, unknown: true };
    }
  }

  // 'pending' counts: a slot reserved by another run is treated as an alert, because that run still sends it (its
  // worker, or the redelivery after a crash).
  private async queryJobAlertStreak(
    jobId: string,
    database: Pick<typeof this.db, 'select'>,
    excludeRunId?: string,
    /** Redelivery: only the streak the run finished in counts, not what later runs started. */
    finishedAt?: Date,
  ): Promise<{ sent: number; lastSentAt: Date | null }> {
    // The cutoff is a subquery so the count sees one snapshot. It is when the last non-failing run finished
    // (creation time while unfinished), so an alert for an earlier failure delivered after that run was
    // created still belongs to the old streak.
    const endedAt = sql`coalesce(${runs.completedAt}, ${runs.createdAt})`;
    const at = finishedAt
      ? sql`${finishedAt.toISOString()}::timestamptz`
      : undefined;
    const nonFailingRun = (pick: SQL, when?: SQL) =>
      database
        .select({ at: sql<Date | null>`${pick}` })
        .from(runs)
        .where(
          and(
            eq(runs.jobId, jobId),
            inArray(sql<string>`${runs.status}`, [
              'passed',
              'blocked',
              'skipped',
            ]),
            when,
          ),
        );
    const since = nonFailingRun(
      sql`max(${endedAt})`,
      at && sql`${endedAt} <= ${at}`,
    );
    const until =
      at && nonFailingRun(sql`min(${endedAt})`, sql`${endedAt} > ${at}`);
    // An alert belongs to the streak its run finished in: a redelivered one is sent much later, maybe after a pass.
    const alertAt = sql`coalesce(${alertHistory.observedAt}, ${alertHistory.sentAt})`;
    const perProvider = database
      .select({
        incidentOnly: sql<boolean>`false`,
        sent: sql<number>`count(*)::int`,
        lastSentAt: sql<Date | null>`max(${alertHistory.sentAt})`,
      })
      .from(alertHistory)
      .where(
        and(
          eq(alertHistory.jobId, jobId),
          inArray(sql<string>`${alertHistory.status}`, ['sent', 'pending']),
          inArray(sql<string>`${alertHistory.type}`, [
            'job_failed',
            'job_timeout',
          ]),
          sql`${alertAt} > coalesce((${since}), '-infinity'::timestamptz)`,
          until
            ? sql`${alertAt} < coalesce((${until}), 'infinity'::timestamptz)`
            : undefined,
          // A re-driven run is judged as if it had not alerted, so its failed provider can be reclaimed.
          excludeRunId
            ? sql`${alertHistory.runId} IS DISTINCT FROM ${excludeRunId}`
            : undefined,
        ),
      )
      .groupBy(alertHistory.provider);
    // A channel-free alert belongs to the run and has no delivery row.
    const incidents = database
      .select({
        incidentOnly: sql<boolean>`true`,
        sent: sql<number>`count(*)::int`,
        lastSentAt: sql<Date | null>`max(${endedAt})`,
      })
      .from(runs)
      .where(
        and(
          eq(runs.jobId, jobId),
          sql`${runs.metadata} @> '{"jobIncidentClaimed":true}'::jsonb`,
          // A channel added before redelivery can take over this run's alert.
          notExists(
            database
              .select({ id: alertHistory.id })
              .from(alertHistory)
              .where(
                and(
                  eq(alertHistory.jobId, runs.jobId),
                  eq(alertHistory.runId, runs.id),
                  inArray(alertHistory.status, ['sent', 'pending']),
                  inArray(alertHistory.type, ['job_failed', 'job_timeout']),
                ),
              ),
          ),
          sql`${endedAt} > coalesce((${since}), '-infinity'::timestamptz)`,
          until
            ? sql`${endedAt} < coalesce((${until}), 'infinity'::timestamptz)`
            : undefined,
          excludeRunId ? sql`${runs.id} <> ${excludeRunId}` : undefined,
        ),
      );
    const counts = await perProvider.unionAll(incidents);
    let delivered = 0;
    let incidentOnly = 0;
    let lastSentAt: Date | null = null;
    for (const row of counts) {
      if (row.incidentOnly) incidentOnly = row.sent;
      else delivered = Math.max(delivered, row.sent);
      if (!row.lastSentAt) continue;
      const at = new Date(row.lastSentAt);
      if (!lastSentAt || at > lastSentAt) lastSentAt = at;
    }
    return { sent: delivered + incidentOnly, lastSentAt };
  }

  private async canClaimJobAlert(
    tx: Pick<typeof this.db, 'select' | 'execute'>,
    input: JobAlertClaim,
  ) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`job-alert:${input.jobId}`}, 0))`,
    );
    return input.shouldAlert(
      await this.queryJobAlertStreak(
        input.jobId,
        tx,
        input.runId,
        input.redelivery ? input.observedAt : undefined,
      ),
    );
  }

  async claimJobIncident(input: JobAlertClaim): Promise<boolean> {
    const { jobId, runId } = input;
    return this.db.transaction(async (tx) => {
      if (!(await this.canClaimJobAlert(tx, input))) return false;
      const claimed = await tx
        .update(runs)
        .set({
          metadata: sql`coalesce(${runs.metadata}, '{}'::jsonb) || '{"jobIncidentClaimed":true}'::jsonb`,
        })
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.jobId, jobId),
            input.redelivery
              ? undefined
              : sql`${runs.metadata}->>'jobIncidentClaimed' is distinct from 'true'`,
          ),
        )
        .returning({ id: runs.id });
      return claimed.length > 0;
    });
  }

  async releaseJobIncident(jobId: string, runId: string): Promise<void> {
    await this.db
      .update(runs)
      .set({ metadata: sql`${runs.metadata} - 'jobIncidentClaimed'` })
      .where(and(eq(runs.jobId, jobId), eq(runs.id, runId)));
  }

  /**
   * Reserves the failure-alert slot for (job, run, provider) before anything is sent. Under a per-job lock it
   * re-reads the streak, asks `shouldAlert` whether this alert is still allowed, and inserts a 'pending' row
   * per provider. A provider whose row already exists for this run (sent, or reserved by another attempt) is
   * not returned; only a 'failed' row is reclaimed, and on a redelivery also the 'pending' one its dead worker
   * left. Returns provider id -> alert row id for the claimed ones.
   * Throws when the database cannot be used, so the caller decides whether to send unreserved.
   */
  async claimJobAlertSlots(
    input: JobAlertClaim & {
      type: 'job_failed' | 'job_timeout';
      providerIds: string[];
      message: string;
      jobName: string;
    },
  ): Promise<Map<string, string>> {
    const { jobId, runId, type, providerIds, message, jobName } = input;
    return this.db.transaction(async (tx) => {
      if (!(await this.canClaimJobAlert(tx, input)))
        return new Map<string, string>();
      const claimed = await tx
        .insert(alertHistory)
        .values(
          providerIds.map((provider) => ({
            projectId: sql`(select project_id from jobs where id = ${jobId})`,
            jobId,
            runId,
            type,
            provider,
            status: 'pending' as const,
            message,
            sentAt: new Date(),
            observedAt: input.observedAt,
            target: jobName,
            targetType: 'job',
          })),
        )
        .onConflictDoUpdate({
          target: [
            alertHistory.jobId,
            alertHistory.runId,
            alertHistory.provider,
          ],
          targetWhere: sql`${alertHistory.type} IN ('job_failed', 'job_timeout') AND ${alertHistory.runId} IS NOT NULL`,
          set: {
            status: 'pending',
            sentAt: new Date(),
            observedAt: input.observedAt,
            message,
            errorMessage: null,
            deliveryMetadata: null,
          },
          // A 401/403 (terminal) failure is never reclaimed: the key is wrong until someone fixes it.
          setWhere: or(
            sql`${alertHistory.status} = 'failed' AND coalesce((${alertHistory.deliveryMetadata} -> 'delivery' ->> 'terminal')::boolean, false) = false`,
            // Its holder had the whole lease to finish. A crash after sending but before recording repeats the alert.
            input.redelivery ? eq(alertHistory.status, 'pending') : undefined,
          ),
        })
        .returning({ id: alertHistory.id, provider: alertHistory.provider });
      return new Map(claimed.map((row) => [row.provider, row.id]));
    });
  }

  /** Records the delivery outcome on a row reserved by claimJobAlertSlots. */
  async finishJobAlert(
    id: string,
    status: AlertStatus,
    errorMessage?: string,
    deliveryMetadata?: AlertDeliveryMetadata,
  ): Promise<void> {
    await this.db
      .update(alertHistory)
      .set({
        status,
        errorMessage: errorMessage ?? null,
        deliveryMetadata: deliveryMetadata ?? null,
      })
      // A sender that outlived its lease must not turn its successor's delivery into a failure.
      .where(and(eq(alertHistory.id, id), ne(alertHistory.status, 'sent')));
  }

  /**
   * A run of an organization that is pending deletion (or of a deleted project) must not start. Marks it cancelled so the
   * claim below refuses it and the caller finalizes it. A DB predicate, not a cache: this admits work, and a stale
   * "pending" would otherwise cancel a run of an organization whose deletion was just cancelled.
   */
  private async cancelRunOfPendingTenant(runId: string): Promise<void> {
    await this.db
      .update(runs)
      .set({ errorDetails: RUN_CANCELLATION_MARKER })
      .where(
        and(
          eq(runs.id, runId),
          inArray(runs.status, ['queued', 'running']),
          sql`EXISTS (SELECT 1 FROM projects p JOIN organization o ON o.id = p.organization_id WHERE p.id = ${runs.projectId} AND (o.deletion_requested_at IS NOT NULL OR p.status = 'deleted'))`,
        ),
      );
  }

  /**
   * `scope` is the tenant the queue payload claims for the run. A mismatch with the stored run throws an
   * UnrecoverableError without executing or writing (a legacy run with no stored project skips the check).
   */
  async claimRunExecution(
    runId: string,
    scope?: { organizationId?: string; projectId?: string },
  ): Promise<boolean> {
    if (scope && (scope.organizationId || scope.projectId)) {
      const [owner] = await this.db
        .select({
          projectId: runs.projectId,
          organizationId: schema.projects.organizationId,
        })
        .from(runs)
        .leftJoin(schema.projects, eq(schema.projects.id, runs.projectId))
        .where(eq(runs.id, runId))
        .limit(1);
      if (
        owner?.projectId &&
        ((scope.projectId && scope.projectId !== owner.projectId) ||
          (scope.organizationId &&
            scope.organizationId !== owner.organizationId))
      ) {
        // The payload is the untrusted side: fail the queue job without touching the stored run, which may be live
        // elsewhere. Not `false`, which callers treat as a cancellation.
        throw new UnrecoverableError(
          `[${runId}] Queue payload tenant does not match the run; refusing to execute`,
        );
      }
    }
    await this.cancelRunOfPendingTenant(runId);
    const [claimed] = await this.db
      .update(runs)
      .set({
        status: 'running',
        startedAt: sql`coalesce(${runs.startedAt}, now())`,
        // Worker-only marker: the app sets startedAt at insert, so it cannot tell "claimed" apart.
        metadata: sql`coalesce(${runs.metadata}, '{}'::jsonb) || jsonb_build_object('executionClaimedAt', coalesce(${runs.metadata}->>'executionClaimedAt', to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')))`,
      })
      .where(
        and(
          eq(runs.id, runId),
          inArray(runs.status, ['queued', 'running']),
          or(
            isNull(runs.errorDetails),
            ne(runs.errorDetails, RUN_CANCELLATION_MARKER),
          ),
        ),
      )
      .returning({ id: runs.id });
    return !!claimed;
  }

  /**
   * Finalize a run whose cancellation was requested before any execution started. The caller has
   * already ruled out a live execution; the marker comparison keeps this from touching a run that
   * finished normally.
   */
  async finalizeCancelledRun(runId: string): Promise<boolean> {
    const [finalized] = await this.db
      .update(runs)
      .set({ status: 'error', completedAt: new Date() })
      .where(
        and(
          eq(runs.id, runId),
          inArray(runs.status, ['queued', 'running']),
          eq(runs.errorDetails, RUN_CANCELLATION_MARKER),
        ),
      )
      .returning({ id: runs.id, jobId: runs.jobId });
    if (!finalized) return false;
    if (finalized.jobId) {
      try {
        await this.syncJobStatusFromRuns(finalized.jobId);
      } catch (error) {
        // The run is already finalized; leave the job status for the next run to write rather than guess.
        this.logger.error(
          `Failed to update job status after cancelling run ${runId}:`,
          error,
        );
      }
    }
    return true;
  }

  /**
   * Fail a run that never started, unless the user cancelled it. The marker guard sits in the same
   * write, so a cancel landing between a separate check and the write cannot be overwritten.
   */
  async failRunUnlessCancelled(
    runId: string,
    reason: string,
    options: { onlyUnclaimed?: boolean } = {},
  ): Promise<boolean> {
    const [failed] = await this.db
      .update(runs)
      .set({
        status: 'failed',
        durationMs: 0,
        completedAt: new Date(),
        errorDetails: reason,
        // Nothing sends the job alert from here, so it is recorded as owed and the stalled-run sweep sends it.
        metadata: sql`CASE WHEN ${runs.jobId} IS NULL THEN ${runs.metadata} ELSE ${withPendingJobAlert(
          runs.metadata,
          sql`jsonb_build_object('finalStatus', 'failed', 'durationSeconds', 0, 'location', ${runs.location}, 'totalTests', 1, 'passedTests', 0, 'withReason', true)`,
          0,
        )} END`,
      })
      .where(
        and(
          eq(runs.id, runId),
          inArray(runs.status, ['queued', 'running']),
          or(
            isNull(runs.errorDetails),
            ne(runs.errorDetails, RUN_CANCELLATION_MARKER),
          ),
          // Fast-fail path: a worker that claimed the run meanwhile owns it; never fail its live run.
          options.onlyUnclaimed
            ? sql`${runs.metadata}->>'executionClaimedAt' IS NULL`
            : undefined,
        ),
      )
      .returning({ id: runs.id, jobId: runs.jobId });
    if (!failed) {
      if (options.onlyUnclaimed && (await this.isRunStarted(runId))) {
        const live = await this.db.query.runs.findFirst({
          where: and(
            eq(runs.id, runId),
            inArray(runs.status, ['queued', 'running']),
          ),
          columns: { id: true },
        });
        if (live) return false;
      }
      await this.finalizeCancelledRun(runId);
      return true;
    }
    if (failed.jobId) {
      try {
        await this.syncJobStatusFromRuns(failed.jobId);
      } catch (error) {
        // The run is already failed; the stalled-run sweep settles the job if this write was lost.
        this.logger.error(
          `Failed to update job status after failing run ${runId}:`,
          error,
        );
      }
    }
    return true;
  }

  /** A committed terminal result makes a redelivered queue task a replay. */
  async getTerminalRun(runId: string) {
    return this.db.query.runs.findFirst({
      where: and(
        eq(runs.id, runId),
        inArray(runs.status, ['passed', 'failed', 'error', 'blocked']),
      ),
      columns: { id: true, status: true, errorDetails: true },
    });
  }

  /** Whether a worker already claimed the run (metadata.executionClaimedAt, set by claimRunExecution). */
  async isRunStarted(runId: string): Promise<boolean> {
    const run = await this.db.query.runs.findFirst({
      where: eq(runs.id, runId),
      columns: { metadata: true },
    });
    return !!run?.metadata?.executionClaimedAt;
  }

  // Still used by the k6 processor.
  async getRunStatusesForJob(
    jobId: string,
  ): Promise<
    (
      | 'pending'
      | 'running'
      | 'passed'
      | 'failed'
      | 'error'
      | 'queued'
      | 'blocked'
    )[]
  > {
    try {
      const result = await this.db
        .select({ status: runs.status })
        .from(runs)
        .where(eq(runs.jobId, jobId));

      return result.map((r) => r.status).filter((s) => s !== null);
    } catch (error) {
      this.logger.error(`Failed to get run statuses for job ${jobId}:`, error);
      return [];
    }
  }

  /**
   * Recompute a job's status from its runs in one statement: running while any run is queued or
   * running, otherwise the newest finished run with a result. A blocked run never ran, so it changes
   * neither the status nor lastRunAt; a cancelled or interrupted run says nothing, so it only moves
   * lastRunAt. A job left running with only such runs goes back to pending. Call after the run's own
   * row is written. Throws on failure so callers can decide; with no runs the status is left unchanged.
   */
  async syncJobStatusFromRuns(jobId: string): Promise<void> {
    await this.db.execute(sql`
      WITH latest AS (
        SELECT completed_at FROM runs
         WHERE job_id = ${jobId} AND status IN ('passed', 'failed', 'error')
         ORDER BY created_at DESC NULLS LAST, id DESC LIMIT 1),
      result AS (
        SELECT status FROM runs
         WHERE job_id = ${jobId} AND status IN ('passed', 'failed', 'error')
           AND (error_details IS NULL OR error_details NOT IN (${RUN_CANCELLATION_MARKER}, ${WORKER_INTERRUPTED_ERROR}))
         ORDER BY created_at DESC NULLS LAST, id DESC LIMIT 1)
      UPDATE jobs SET last_run_at = GREATEST(jobs.last_run_at, (SELECT completed_at FROM latest)),
      status = CASE
        WHEN EXISTS (SELECT 1 FROM runs WHERE job_id = ${jobId} AND status IN ('queued', 'running')) THEN 'running'
        WHEN EXISTS (SELECT 1 FROM result) THEN (SELECT status FROM result)
        WHEN jobs.status = 'running' AND EXISTS (SELECT 1 FROM runs WHERE job_id = ${jobId}) THEN 'pending'
        ELSE jobs.status
      END
      WHERE id = ${jobId}`);
  }

  /**
   * Settle jobs left at running with no queued or running run, such as after a run ended on a path
   * that missed the job update. Bounded per call and idempotent; returns how many jobs it settled.
   */
  async settleJobsWithoutActiveRuns(limit = 100): Promise<number> {
    const stuck = await this.db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.status, 'running'),
          sql`NOT EXISTS (SELECT 1 FROM runs WHERE runs.job_id = ${jobs.id} AND runs.status IN ('queued', 'running'))`,
          sql`EXISTS (SELECT 1 FROM runs WHERE runs.job_id = ${jobs.id} AND runs.status IN ('passed', 'failed', 'error', 'blocked'))`,
        ),
      )
      .limit(limit);
    // The sync re-checks for active runs in its own statement, so a run started meanwhile keeps the job running.
    let settled = 0;
    for (const { id } of stuck) {
      try {
        await this.syncJobStatusFromRuns(id);
        settled++;
      } catch (error) {
        // One failing job must not hold back the rest of the batch.
        this.logger.error(`Failed to settle job ${id}:`, error);
      }
    }
    return settled;
  }

  // ===============================
  // Requirement Coverage Methods
  // ===============================

  /**
   * Get all requirement IDs linked to tests in a job
   * @param jobId The job ID
   * @param organizationId For RBAC filtering
   */
  async getRequirementsByJobTests(
    jobId: string,
    organizationId: string,
  ): Promise<string[]> {
    try {
      // Get tests from job via jobTests, then find linked requirements
      const result = await this.db
        .select({ requirementId: schema.testRequirements.requirementId })
        .from(schema.testRequirements)
        .innerJoin(
          schema.jobTests,
          eq(schema.testRequirements.testId, schema.jobTests.testId),
        )
        .innerJoin(
          schema.requirements,
          eq(schema.testRequirements.requirementId, schema.requirements.id),
        )
        .where(
          and(
            eq(schema.jobTests.jobId, jobId),
            eq(schema.requirements.organizationId, organizationId),
          ),
        );

      // Return unique requirement IDs
      const uniqueIds = [...new Set(result.map((r) => r.requirementId))];
      this.logger.debug(
        `Found ${uniqueIds.length} requirements linked to job ${jobId}`,
      );
      return uniqueIds;
    } catch (error) {
      this.logger.error(
        `Failed to get requirements for job ${jobId}: ${(error as Error).message}`,
      );
      return [];
    }
  }

  /**
   * Get all tests linked to a requirement with their latest run status
   * Determines test status by finding the most recent completed job run containing that test
   * @param requirementId The requirement ID
   * @param organizationId For RBAC filtering
   */
  async getLinkedTestsWithStatus(
    requirementId: string,
    _organizationId: string,
  ): Promise<Array<{ testId: string; status: 'passed' | 'failed' | null }>> {
    try {
      // Get all tests linked to this requirement
      const linkedTests = await this.db
        .select({ testId: schema.testRequirements.testId })
        .from(schema.testRequirements)
        .where(eq(schema.testRequirements.requirementId, requirementId));

      if (linkedTests.length === 0) {
        return [];
      }

      // For each test, find the latest completed job run that includes this test
      const results: Array<{
        testId: string;
        status: 'passed' | 'failed' | null;
      }> = [];

      for (const { testId } of linkedTests) {
        // Find jobs that include this test
        const jobsWithTest = await this.db
          .select({ jobId: schema.jobTests.jobId })
          .from(schema.jobTests)
          .where(eq(schema.jobTests.testId, testId));

        if (jobsWithTest.length === 0) {
          results.push({ testId, status: null });
          continue;
        }

        // Latest terminal run of these jobs that ran the test. A job run records per-test outcomes in
        // metadata.testStatuses; k6 records membership separately.
        const jobIds = jobsWithTest.map((j) => j.jobId);
        const latestRun = await this.db
          .select({
            status: schema.runs.status,
            testStatus: sql<
              string | null
            >`${schema.runs.metadata}->'testStatuses'->>${testId}::text`,
          })
          .from(schema.runs)
          .where(
            and(
              liveRunOfLiveJob(schema.runs.jobId),
              sql`${schema.runs.jobId} IN (${sql.join(
                jobIds.map((id) => sql`${id}`),
                sql`, `,
              )})`,
              sql`${schema.runs.status} IN ('passed', 'failed', 'error')`,
              // Stored as a failure, but with no test outcomes; it must not decide coverage.
              runSaysSomething,
              // A k6 job can replace its only test. Match the performance record from execution time.
              sql`(not exists (select 1 from ${schema.jobs} j where j.id = ${schema.runs}.job_id and j.job_type = 'k6')
                or exists (select 1 from ${schema.k6PerformanceRuns} k where k.run_id = ${schema.runs}.id and k.test_id = ${testId}))`,
              // A run that recorded outcomes, but none for this test, did not run it (for example, it joined the job later).
              sql`(COALESCE(${schema.runs.metadata}->'testStatuses', '{}'::jsonb) = '{}'::jsonb OR ${schema.runs.metadata}->'testStatuses'->>${testId}::text IS NOT NULL)`,
            ),
          )
          .orderBy(
            sql`${schema.runs.completedAt} DESC NULLS LAST`,
            desc(schema.runs.id),
          )
          .limit(1);

        const status =
          latestRun.length > 0
            ? (latestRun[0].testStatus ?? latestRun[0].status)
            : null;
        results.push({
          testId,
          status:
            status === 'passed'
              ? 'passed'
              : status === 'failed' || status === 'error'
                ? 'failed'
                : null,
        });
      }

      return results;
    } catch (error) {
      this.logger.error(
        `Failed to get linked tests for requirement ${requirementId}: ${(error as Error).message}`,
      );
      return [];
    }
  }

  /**
   * Update requirement coverage snapshot
   * @param requirementId The requirement to update
   * @param organizationId For RBAC (used in logging)
   * @param stats Coverage statistics
   */
  async updateRequirementCoverageSnapshot(
    requirementId: string,
    _organizationId: string,
    stats: {
      status: 'covered' | 'failing' | 'missing';
      linkedTestCount: number;
      passedTestCount: number;
      failedTestCount: number;
      lastFailedTestId?: string;
      lastFailedAt?: Date;
    },
  ): Promise<void> {
    try {
      const now = new Date();

      // One atomic upsert: concurrent job completions for the same requirement cannot lose an insert to the unique key.
      const values = {
        status: stats.status,
        linkedTestCount: stats.linkedTestCount,
        passedTestCount: stats.passedTestCount,
        failedTestCount: stats.failedTestCount,
        lastFailedTestId: stats.lastFailedTestId ?? null,
        lastFailedAt: stats.lastFailedAt ?? null,
        lastEvaluatedAt: now,
        updatedAt: now,
      };
      await this.db
        .insert(schema.requirementCoverageSnapshots)
        .values({ requirementId, ...values })
        .onConflictDoUpdate({
          target: schema.requirementCoverageSnapshots.requirementId,
          set: values,
        });

      this.logger.debug(
        `Updated coverage for requirement ${requirementId}: ${stats.status}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to update coverage for requirement ${requirementId}: ${(error as Error).message}`,
      );
      // Don't throw - coverage update failures shouldn't break job completion
    }
  }
}
