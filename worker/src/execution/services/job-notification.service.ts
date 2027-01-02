import { randomUUID } from 'crypto';
import { publicJobFailureReason } from '../../common/run-failure-reason';
import { Injectable, Logger } from '@nestjs/common';
import { RUN_CANCELLATION_MARKER } from '../../common/services/cancellation.service';
import { AlertStatus, AlertType, TestRunStatus } from '../../db/schema';
import { DbService } from './db.service';
import { closedAsStalled } from './run-callback';
import { WORKER_INTERRUPTED_ERROR } from '../../common/security/container-executor.service';
import { isPagingPreset } from '../../notification/preset-lifecycle';
import {
  NotificationPayload,
  NotificationService,
} from '../../notification/notification.service';
import {
  type AlertHistoryTriageCandidate,
  SreAlertTriageQueueService,
} from '../../monitor/services/sre-alert-triage-queue.service';

type SimpleResult = { success: boolean } | { status: 'passed' | 'failed' };

export interface JobNotificationParams {
  jobId: string;
  organizationId?: string;
  projectId?: string;
  runId: string;
  finalStatus: TestRunStatus | 'timeout';
  durationSeconds: number;
  results?: SimpleResult[];
  jobType?: string;
  location?: string | null;
  errorMessage?: string | null;
  /** The run produced a report, so errorMessage is the customer's own test failure. */
  hasReport?: boolean;
  /** The user cancelled the run: it is neither a failure to alert on nor part of a streak. */
  cancelled?: boolean;
  /** Set when the worker that finished the run died before alerting: when the run finished. */
  redeliveredFor?: Date;
}

// A cancelled or restart-interrupted run must not count toward or reset a streak.
function isCancelledRun(run: { errorDetails?: string | null }) {
  return (
    run.errorDetails === RUN_CANCELLATION_MARKER ||
    run.errorDetails === WORKER_INTERRUPTED_ERROR
  );
}

/** The longest row of passes that finished after `since`. Runs that say nothing do not end a row, and a pass does not count when a run that started after it had failed by then. */
function passedInARow(
  runs: {
    status: string;
    createdAt?: Date | null;
    completedAt?: Date | null;
    errorDetails?: string | null;
  }[],
  since: Date,
): number {
  const failures = runs.filter(
    (run) =>
      !isCancelledRun(run) &&
      (run.status === 'failed' || run.status === 'error'),
  );
  let row = 0;
  let longest = 0;
  for (const run of runs) {
    if (!run.completedAt || run.completedAt <= since || isCancelledRun(run))
      continue;
    const passedAt = run.completedAt;
    if (
      run.status === 'passed' &&
      failures.some(
        (failure) =>
          failure.createdAt &&
          run.createdAt &&
          failure.createdAt > run.createdAt &&
          failure.completedAt &&
          failure.completedAt <= passedAt,
      )
    )
      continue;
    if (run.status === 'passed') longest = Math.max(longest, ++row);
    else if (run.status === 'failed' || run.status === 'error') row = 0;
  }
  return longest;
}

/** A run that started after this one has failed: that failure is the job's state now, so this pass recovers nothing. */
function hasNewerFailure(
  runs: {
    id: string;
    status: string;
    createdAt?: Date | null;
    errorDetails?: string | null;
  }[],
  runId: string,
  limit: number,
): boolean {
  const current = runs.find((run) => run.id === runId);
  // Pushed out of a full window of newest runs: it speaks for the job only if none of them failed.
  if (!current)
    return (
      runs.length >= limit &&
      runs.some(
        (run) =>
          !isCancelledRun(run) &&
          (run.status === 'failed' || run.status === 'error'),
      )
    );
  const startedAt = current.createdAt;
  if (!startedAt) return false;
  return runs.some(
    (run) =>
      run.id !== runId &&
      !isCancelledRun(run) &&
      (run.status === 'failed' || run.status === 'error') &&
      !!run.createdAt &&
      run.createdAt > startedAt,
  );
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

// Mirrors the monitor rule in monitor-evaluator.ts (evaluateAndSendAlert): alert at the threshold, then
// every max(5, 2 x threshold) failures after the last alert, max 3 alerts actually sent per streak. The cap
// counts sent alerts, not failures: with failure alerts off, a long streak must still alert on a timeout.
const MAX_FAILURE_ALERTS_PER_STREAK = 3;
const ALERT_HISTORY_SAVE_ATTEMPTS = 3;
const ALERT_HISTORY_RETRY_MS = 200;

function failureAlertInterval(threshold: number) {
  return Math.max(5, threshold * 2);
}

export function maxFailureAlertStreak(threshold: number) {
  const t = Math.max(1, threshold || 1);
  return t + failureAlertInterval(t) * (MAX_FAILURE_ALERTS_PER_STREAK - 1);
}

export function isFailureAlertStreak(
  consecutiveFailures: number,
  threshold: number,
  alertsSent: number,
  failuresSinceLastAlert: number,
) {
  const t = Math.max(1, threshold || 1);
  if (consecutiveFailures < t || alertsSent >= MAX_FAILURE_ALERTS_PER_STREAK)
    return false;
  return alertsSent === 0 || failuresSinceLastAlert >= failureAlertInterval(t);
}

// Fallback when alert history cannot be read: alert at the threshold, then every interval, max 3 per streak.
function isPositionalFailureAlert(
  consecutiveFailures: number,
  threshold: number,
) {
  const t = Math.max(1, threshold || 1);
  const interval = failureAlertInterval(t);
  const after = consecutiveFailures - t;
  return (
    after >= 0 &&
    after % interval === 0 &&
    after / interval < MAX_FAILURE_ALERTS_PER_STREAK
  );
}

@Injectable()
export class JobNotificationService {
  private readonly logger = new Logger(JobNotificationService.name);

  constructor(
    private readonly dbService: DbService,
    private readonly notificationService: NotificationService,
    private readonly sreAlertTriageQueueService: SreAlertTriageQueueService,
  ) {}

  /** Signal a recovery once: when the pass streak reaches the threshold right after a failed run. */
  private async signalRecoveryIfRecovered(
    jobId: string,
    runId: string,
    recoveryThreshold: number,
    redeliveredFor?: Date,
  ): Promise<void> {
    // Without blocked runs: a job whose runs were blocked after it failed recovers on its next pass.
    let recentRuns = await this.dbService.getRecentRunsForJob(
      jobId,
      recoveryThreshold + 1,
      undefined,
      true,
    );
    if (hasNewerFailure(recentRuns, runId, recoveryThreshold + 1)) return;
    // Later passes must not hide that this run was the one that recovered the job.
    if (redeliveredFor)
      recentRuns = await this.dbService.getRecentRunsForJob(
        jobId,
        recoveryThreshold + 1,
        redeliveredFor,
        true,
      );
    // The passing run's finish time: failures are compared on run time, not on when this code ran.
    const recoveredAt =
      recentRuns.find((run) => run.id === runId)?.completedAt ?? new Date();
    let passes = 1;
    let afterFailure = false;
    for (const run of recentRuns) {
      if (run.id === runId || isCancelledRun(run)) continue;
      if (run.status === 'passed') {
        passes++;
        continue;
      }
      afterFailure = run.status === 'failed' || run.status === 'error';
      break;
    }
    if (passes !== recoveryThreshold || !afterFailure) return;
    const queued = await this.sreAlertTriageQueueService.enqueueSourceRecovery({
      sourceType: 'job',
      sourceId: jobId,
      recoveredAt: recoveredAt.toISOString(),
    });
    // Job runs have no retry loop (the streak check only matches this one run), so a dropped signal can
    // only be surfaced here. The recovery alert below is independent and still goes out.
    if (!queued) {
      this.logger.error(
        `Recovery signal for job ${jobId} was not queued; its incident stays open until resolved manually`,
      );
    }
  }

  async handleJobNotifications(params: JobNotificationParams): Promise<void> {
    // Recovery closed the run while this worker was cut off: the stored result, and its alert, are recovery's.
    if (await closedAsStalled(this.dbService.db).catch(() => false)) return;
    try {
      await this.deliver(params);
    } catch {
      return; // Already logged. The alert stays owed, so the sweep sends it.
    }
    try {
      await this.dbService.clearPendingJobAlert(params.runId);
    } catch (error) {
      this.logger.warn(
        `Could not mark the alert of run ${params.runId} as handled; the sweep checks it again: ${getErrorMessage(error)}`,
      );
    }
  }

  /** Sends the job alerts of finished runs whose worker died, or failed, before it sent them. */
  async redeliverPendingAlerts(): Promise<number> {
    const due = await this.dbService.claimDueJobAlerts();
    await Promise.all(
      due.map(({ runId, jobId, completedAt, errorDetails, alert }) =>
        this.handleJobNotifications({
          jobId: jobId ?? '',
          runId,
          finalStatus: alert.finalStatus,
          durationSeconds: alert.durationSeconds,
          results: Array.from({ length: alert.totalTests }, (_, i) => ({
            success: i < alert.passedTests,
          })),
          jobType: alert.jobType,
          location: alert.location,
          errorMessage: alert.withReason ? errorDetails : undefined,
          hasReport: alert.hasReport,
          redeliveredFor: completedAt ?? undefined,
        }),
      ),
    );
    return due.length;
  }

  private async deliver({
    jobId,
    organizationId,
    projectId,
    runId,
    finalStatus,
    durationSeconds,
    results,
    jobType,
    location,
    errorMessage,
    hasReport,
    cancelled,
    redeliveredFor,
  }: JobNotificationParams): Promise<void> {
    try {
      if (!jobId || cancelled) {
        this.logger.debug('No jobId provided for notification handling');
        return;
      }

      const job = (await this.dbService.getJobById(
        jobId,
        organizationId,
        projectId,
      )) as {
        id: string;
        name: string;
        projectId?: string;
        deletingAt?: Date | null;
        alertConfig?: {
          enabled: boolean;
          incidentEnabled?: boolean;
          notificationProviders: string[];
          runbookUrl?: string;
          failureThreshold: number;
          recoveryThreshold: number;
          alertOnFailure: boolean;
          alertOnSuccess: boolean;
          alertOnTimeout: boolean;
          customMessage?: string;
        } | null;
      } | null;

      // A job being deleted reads as missing (getJobById); a finish that races the delete request sends nothing.
      if (!job || job.deletingAt) {
        this.logger.debug(
          `Job ${jobId} is missing or being deleted; no alerts`,
        );
        return;
      }

      // Before the alert checks: an open incident must auto-resolve even with alerts or channels off.
      if (finalStatus === 'passed') {
        await this.signalRecoveryIfRecovered(
          jobId,
          runId,
          job.alertConfig?.recoveryThreshold || 1,
          redeliveredFor,
        );
      }

      if (!job.alertConfig?.enabled) {
        this.logger.debug(
          `No alerts configured for job ${jobId} - alertConfig: ${JSON.stringify(job?.alertConfig)}`,
        );
        return;
      }

      const alertConfig = job.alertConfig;

      const providers = await this.dbService.getNotificationProviders(
        alertConfig.notificationProviders,
        organizationId,
        projectId,
      );

      if (
        providers.length === 0 &&
        (alertConfig.incidentEnabled === false || finalStatus === 'passed')
      )
        return;

      let projectName: string | undefined;
      let effectiveJobType = jobType;
      if (job.projectId) {
        const project: { name: string } | null =
          await this.dbService.getProjectById(job.projectId);
        projectName = project?.name;
      }

      if (!effectiveJobType) {
        effectiveJobType = (job as { jobType?: string })?.jobType ?? undefined;
      }

      const recentRunsLimit = Math.max(
        alertConfig.recoveryThreshold || 1,
        // +1 so the count can pass the last alert point (otherwise it saturates there).
        maxFailureAlertStreak(alertConfig.failureThreshold) + 1,
      );
      // A pass is judged as for its incident: a run that never started does not break the recovery.
      const withoutBlocked = finalStatus === 'passed';
      const recentRuns = await this.dbService.getRecentRunsForJob(
        jobId,
        recentRunsLimit,
        redeliveredFor,
        withoutBlocked,
      );
      // What finished after the run of a redelivered alert; the same list otherwise.
      const latestRuns = redeliveredFor
        ? await this.dbService.getRecentRunsForJob(
            jobId,
            recentRunsLimit,
            undefined,
            withoutBlocked,
          )
        : recentRuns;

      // A timeout is a failed run for the streak; alertOnTimeout only picks the alert type.
      const normalizedStatus =
        finalStatus === 'error' || finalStatus === 'timeout'
          ? 'failed'
          : finalStatus;

      let consecutiveSuccesses = normalizedStatus === 'passed' ? 1 : 0;
      // A newer run may already have alerted: this run counts as "since the alert" only if it finished after it.
      const currentRun = recentRuns.find((run) => run.id === runId);
      const currentAt = currentRun?.completedAt ?? redeliveredFor ?? new Date();

      const countFailureStreak = (lastSentAt: Date | null) => {
        let consecutiveFailures = 1;
        let failuresSinceLastAlert =
          lastSentAt && currentAt <= lastSentAt ? 0 : 1;
        for (const run of recentRuns) {
          if (run.id === runId || isCancelledRun(run)) continue;
          if (run.status !== 'failed' && run.status !== 'error') break;
          consecutiveFailures++;
          // Count by completion: a run created before the alert that failed after it is a failure since it.
          const failedAt = run.completedAt ?? run.createdAt;
          if (lastSentAt && failedAt && failedAt > lastSentAt)
            failuresSinceLastAlert++;
        }
        return { consecutiveFailures, failuresSinceLastAlert };
      };

      const shouldAlertOnStreak = (state: {
        sent: number;
        lastSentAt: Date | null;
        unknown?: boolean;
      }) => {
        const counts = countFailureStreak(state.lastSentAt);
        return state.unknown
          ? isPositionalFailureAlert(
              counts.consecutiveFailures,
              alertConfig.failureThreshold,
            )
          : isFailureAlertStreak(
              counts.consecutiveFailures,
              alertConfig.failureThreshold,
              state.sent,
              state.lastSentAt
                ? counts.failuresSinceLastAlert
                : counts.consecutiveFailures,
            );
      };

      let consecutiveFailures = 0;
      let alertState: Awaited<ReturnType<DbService['getJobAlertStreakState']>> =
        { sent: 0, lastSentAt: null };
      if (normalizedStatus === 'failed') {
        alertState = await this.dbService.getJobAlertStreakState(
          jobId,
          redeliveredFor && { runId, finishedAt: redeliveredFor },
        );
        consecutiveFailures = countFailureStreak(
          alertState.lastSentAt,
        ).consecutiveFailures;
      } else if (normalizedStatus === 'passed') {
        for (const run of recentRuns) {
          if (run.id === runId || isCancelledRun(run)) continue;
          if (run.status !== 'passed') break;
          consecutiveSuccesses++;
        }
      }

      const shouldNotifyFailure =
        alertConfig.alertOnFailure !== false &&
        normalizedStatus === 'failed' &&
        shouldAlertOnStreak(alertState);

      // A pass finishing after a newer failure must neither alert success nor resolve that failure's page.
      const supersededPass =
        normalizedStatus === 'passed' &&
        hasNewerFailure(latestRuns, runId, recentRunsLimit);
      const shouldNotifySuccess =
        alertConfig.alertOnSuccess &&
        normalizedStatus === 'passed' &&
        consecutiveSuccesses >= alertConfig.recoveryThreshold &&
        !supersededPass;

      // Same threshold, cadence and cap as failures; only the alert type differs.
      const shouldNotifyTimeout =
        alertConfig.alertOnTimeout &&
        finalStatus === 'timeout' &&
        shouldAlertOnStreak(alertState);

      // A paging service gets exactly one resolve per page: on a passing run (past the recovery threshold) and
      // only while its last job alert was a delivered failure or timeout, whether or not success alerts are on.
      const pagingProviders = providers.filter((provider) =>
        isPagingPreset(provider.config?.preset),
      );
      const recovered =
        normalizedStatus === 'passed' &&
        !shouldNotifyFailure &&
        !shouldNotifyTimeout &&
        !supersededPass &&
        consecutiveSuccesses >= alertConfig.recoveryThreshold;
      const openPages =
        recovered && pagingProviders.length > 0
          ? await this.dbService.getOpenJobPages(
              jobId,
              pagingProviders.map((provider) => provider.id),
            )
          : new Set<string>();
      const resolvePages = pagingProviders.filter((provider) =>
        openPages.has(provider.id),
      );

      if (
        !shouldNotifyFailure &&
        !shouldNotifySuccess &&
        !shouldNotifyTimeout &&
        resolvePages.length === 0
      ) {
        this.logger.debug(
          `No notification conditions met for job ${jobId} - status: ${normalizedStatus}, consecutive failures: ${consecutiveFailures}, consecutive successes: ${consecutiveSuccesses}`,
        );
        return;
      }

      const totalTests = results?.length ?? 0;
      const passedTests =
        results?.filter((item) => {
          if ('success' in item) {
            return item.success;
          }
          return item.status === 'passed';
        }).length ?? 0;
      const failedTests =
        totalTests > 0 ? totalTests - passedTests : totalTests;

      const safeDuration = Math.max(0, durationSeconds);

      let payloadType: NotificationPayload['type'];
      let alertType: AlertType;
      let severity: NotificationPayload['severity'];
      let title: string;
      let message: string;

      const isError = finalStatus === 'error';

      if (shouldNotifyTimeout) {
        payloadType = 'job_timeout';
        alertType = 'job_timeout';
        severity = 'warning';
        title = `Job Timeout - ${job.name}`;
        message = `Job "${job.name}" timed out after ${safeDuration} seconds.`;
      } else if (shouldNotifyFailure) {
        payloadType = 'job_failed';
        alertType = 'job_failed';
        severity = 'error';
        if (isError) {
          title = `Job Error - ${job.name}`;
          message = `Job "${job.name}" encountered an error during execution.`;
        } else {
          title = `Job Failed - ${job.name}`;
          message = `Job "${job.name}" has failed.`;
        }
      } else {
        payloadType = 'job_success';
        alertType = 'job_success';
        severity = 'success';
        title = `Job Completed - ${job.name}`;
        message = `Job "${job.name}" has completed successfully.`;
      }

      const payload: NotificationPayload = {
        type: payloadType,
        title,
        // The custom message describes a failure, so a success or recovery always states what happened.
        message:
          (alertType !== 'job_success' && alertConfig.customMessage) || message,
        targetName: job.name,
        targetId: job.id,
        severity,
        timestamp: redeliveredFor ?? new Date(),
        projectId: job.projectId,
        projectName,
        metadata: {
          duration: safeDuration,
          status: shouldNotifyTimeout ? 'timeout' : normalizedStatus,
          totalTests,
          passedTests,
          failedTests,
          runId,
          consecutiveFailures,
          consecutiveSuccesses,
          type: effectiveJobType,
          location: location ?? undefined,
          runbookUrl:
            alertType === 'job_success' ? undefined : alertConfig.runbookUrl,
          errorMessage: publicJobFailureReason(errorMessage, hasReport),
        },
      };

      if (providers.length === 0 && alertType !== 'job_success') {
        const claimed = await this.dbService.claimJobIncident({
          jobId,
          runId,
          observedAt: currentAt,
          redelivery: !!redeliveredFor,
          shouldAlert: shouldAlertOnStreak,
        });
        if (!claimed) return;
        try {
          const queued =
            await this.sreAlertTriageQueueService.enqueueSourceFailure({
              sourceType: 'job',
              sourceId: jobId,
              type: alertType,
              message: payload.message.slice(0, 2000),
              firedAt: currentAt.toISOString(),
            });
          if (!queued) throw new Error('Job incident was not queued');
        } catch (error) {
          try {
            await this.dbService.releaseJobIncident(jobId, runId);
          } catch (releaseError) {
            this.logger.error(
              `Failed to release incident claim for job ${jobId} run ${runId}: ${getErrorMessage(releaseError)}`,
            );
          }
          throw error;
        }
        return;
      }

      // Failure alerts reserve their (run, provider) slot before sending, under a per-job lock that re-checks
      // the cap, so concurrent or retried runs cannot over-send. Other alerts, and failure alerts when the
      // reservation itself cannot be made, are recorded after sending.
      // Success goes to every chosen channel when success alerts are on, but a paging service only gets it
      // while it has a page to resolve (otherwise every passing run would send it a resolve).
      let sendTo =
        alertType === 'job_success'
          ? providers.filter((provider) =>
              isPagingPreset(provider.config?.preset)
                ? openPages.has(provider.id)
                : shouldNotifySuccess,
            )
          : providers;
      // A paging service shares one dedup key per job: if a newer run has failed since this one, its page is the
      // open one now, and this run's resolve would close it. Re-read just before sending.
      if (
        alertType === 'job_success' &&
        sendTo.some((provider) => isPagingPreset(provider.config?.preset))
      ) {
        const latest = await this.dbService.getRecentRunsForJob(jobId, 5);
        const thisRunAt = currentRun?.createdAt ?? currentAt;
        const newerFailure = latest.some(
          (run) =>
            run.id !== runId &&
            !isCancelledRun(run) &&
            (run.status === 'failed' || run.status === 'error') &&
            run.createdAt !== null &&
            run.createdAt > thisRunAt,
        );
        if (newerFailure) {
          sendTo = sendTo.filter(
            (provider) => !isPagingPreset(provider.config?.preset),
          );
        }
      }
      if (redeliveredFor) {
        if (alertType === 'job_success') {
          const alerted =
            await this.dbService.getSuccessAlertedProviders(runId);
          sendTo = sendTo.filter((provider) => !alerted.has(provider.id));
        } else if (
          passedInARow(latestRuns, redeliveredFor) >=
          (alertConfig.recoveryThreshold || 1)
        ) {
          // The job has recovered since: that pass sent no resolve, so a page opened now would stay open.
          sendTo = sendTo.filter(
            (provider) => !isPagingPreset(provider.config?.preset),
          );
        }
      }
      if (sendTo.length === 0) return;
      const reservedRows = new Map<string, string>();
      if (alertType === 'job_failed' || alertType === 'job_timeout') {
        try {
          const claimed = await this.dbService.claimJobAlertSlots({
            jobId,
            runId,
            type: alertType,
            providerIds: sendTo.map((provider) => provider.id),
            message: payload.message,
            jobName: job.name,
            observedAt: currentAt,
            redelivery: !!redeliveredFor,
            shouldAlert: (state) => shouldAlertOnStreak(state),
          });
          if (claimed.size === 0) {
            this.logger.debug(
              `Failure alert for job ${jobId} run ${runId} not sent: cap reached or already claimed`,
            );
            return;
          }
          claimed.forEach((id, providerId) => reservedRows.set(providerId, id));
          sendTo = sendTo.filter((provider) => claimed.has(provider.id));
        } catch (claimError) {
          this.logger.error(
            `Failed to reserve alert slot for job ${jobId}; sending unreserved: ${getErrorMessage(claimError)}`,
          );
        }
      }

      const notificationResults =
        await this.notificationService.sendNotificationToMultipleProviders(
          sendTo,
          payload,
        );

      this.logger.log(
        `Sent notifications for job ${jobId}: ${notificationResults.success} success, ${notificationResults.failed} failed`,
      );

      try {
        const createdAlertHistoryRows: AlertHistoryTriageCandidate[] = [];
        for (const result of notificationResults.results) {
          const status: AlertStatus =
            result.success || result.partial ? 'sent' : 'failed';
          // One failed insert must not drop the remaining rows or the triage enqueue.
          try {
            // The streak cap counts these rows: without a stored 'sent' row the next failing run alerts again.
            const reservedId = reservedRows.get(result.provider.id);
            const alertRowId = reservedId ?? randomUUID();
            for (let attempt = 1; ; attempt++) {
              try {
                if (reservedId) {
                  await this.dbService.finishJobAlert(
                    reservedId,
                    status,
                    result.error,
                    result.deliveryMetadata,
                  );
                  createdAlertHistoryRows.push({ id: reservedId, status });
                } else {
                  createdAlertHistoryRows.push(
                    await this.dbService.saveAlertHistory(
                      jobId,
                      alertType,
                      result.provider.id,
                      status,
                      payload.message,
                      result.error,
                      job.name,
                      result.deliveryMetadata,
                      alertRowId,
                      runId,
                      currentAt,
                    ),
                  );
                }
                break;
              } catch (insertError) {
                if (attempt >= ALERT_HISTORY_SAVE_ATTEMPTS) throw insertError;
                await new Promise((resolve) =>
                  setTimeout(resolve, ALERT_HISTORY_RETRY_MS * attempt),
                );
              }
            }
          } catch (rowError) {
            this.logger.error(
              `Failed to save alert history row for job ${jobId}: ${getErrorMessage(rowError)}`,
            );
          }
        }
        await this.sreAlertTriageQueueService.enqueueAlertHistoryRows(
          createdAlertHistoryRows,
        );
      } catch (historyError) {
        this.logger.error(
          `Failed to save alert history for job ${jobId}: ${getErrorMessage(historyError)}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to handle job notifications for job ${jobId}: ${getErrorMessage(error)}`,
      );
      throw error;
    }
  }
}
