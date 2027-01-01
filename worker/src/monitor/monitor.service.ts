import { Injectable, Logger } from '@nestjs/common';
import { isSelfHostedEnvironment } from '../common/runtime-mode';
import { HttpService } from '@nestjs/axios'; // Import HttpService
import { AxiosError, AxiosRequestConfig, Method } from 'axios'; // Import Method from axios
import * as tls from 'tls';
import { randomUUID } from 'node:crypto';
import { evaluateCycleWarnings } from './monitor-cycle-warnings';
import { completeAiModel } from './ai-endpoint-warnings';
import { completeMcpTools } from './mcp-cycle-evaluation';
import { executeMcpCheck, MCP_DEFAULT_TIMEOUT_SECONDS } from './mcp-check';
import { createMcpMonitorRequest } from './mcp-monitor-transport';
import { firstValueFrom } from 'rxjs'; // To convert Observable to Promise
import { MonitorJobDataDto } from './dto/monitor-job.dto';
import { MonitorExecutionResult } from './types/monitor-result.type';
import { DbService } from '../db/db.service';
import { ExecutionService } from '../execution/services/execution.service';
import {
  ExecutionCapacityError,
  ExecutionEntitlementError,
} from '../execution/services/execution-admission.service';
import { UsageTrackerService } from '../execution/services/usage-tracker.service';
import {
  isTransientDbError,
  retryWhileDatabaseIsAway,
} from '../execution/services/db-retry';
import { RedisService } from '../execution/services/redis.service';
import * as schema from '../db/schema'; // Assuming your schema is here and WILL contain monitorResults
import type {
  MonitorConfig,
  MonitorResultStatus,
  MonitorResultDetails,
  monitorResultsSelectSchema,
} from '../db/schema';
import type { z } from 'zod';
import { and, desc, eq, sql } from 'drizzle-orm';
import { monitorDownReason } from './monitor-down-reason';
import { MonitorAlertService } from './services/monitor-alert.service';
import { ValidationService } from '../common/validation/validation.service';
import {
  EnhancedValidationService,
  SecurityConfig,
} from '../common/validation/enhanced-validation.service';
import {
  redactTargetUrl,
  redactUrlsInText,
} from '../common/validation/data-sanitizer';
import {
  CredentialSecurityService,
  CredentialData,
} from '../common/security/credential-security.service';
import {
  StandardizedErrorHandler,
  ErrorContext,
} from '../common/errors/standardized-error-handler';
import { ResourceManagerService } from '../common/resources/resource-manager.service';
import { WORKER_INTERRUPTED_ERROR } from '../common/security/container-executor.service';
import { decodeStoredTestScript } from '../common/utils/test-script';
import { replaceNul } from '../common/utils/replace-nul';
import {
  LocationService,
  MonitoringLocation,
} from '../common/location/location.service';

// Import shared constants
import {
  TIMEOUTS,
  TIMEOUTS_SECONDS,
  MEMORY_LIMITS,
  SECURITY,
} from '../common/constants';

// Import shared validation utilities
import {
  validatePingTarget,
  validatePortCheckTarget,
  expectsRedirect,
  isExpectedStatus,
  sanitizeResponseBody,
  limitResponseHeaders,
  sanitizeResponseHeaders,
  getErrorMessage,
} from '../common/validation';
import { VariableResolverService } from '../common/services/variable-resolver.service';
import {
  requestPinnedMonitorTarget,
  resolvePublicAddress,
  vettedLookup,
} from '../common/utils/pinned-monitor-request';
import { isIP, type LookupFunction } from 'node:net';
import { connectAttemptMs } from '../common/utils/pinned-lookup';
import { allowInternalMonitorTargets } from '../common/utils/url-validator';
import {
  AI_ENDPOINT_DEFAULT_TIMEOUT_SECONDS,
  executeAiEndpointCheck,
} from './ai-endpoint-check';
import {
  resolveMonitorSecret,
  SECRET_OVER_HTTP_MESSAGE,
  secretTransportAllowed,
} from './monitor-secret';
import { scrubSecrets, secretEchoForms } from '../common/utils/scrub-secrets';
import {
  MonitorRedirectError,
  isDnsError,
  isTimeoutError,
  isWorkerNetworkFailure,
  networkErrorCodes,
} from '../common/utils/network-error';
import {
  MonitorEvaluator,
  sslHost,
  type GroupAlertEvaluation,
  type GroupReceipt,
  GROUP_NOTIFICATION_BUSY,
} from './monitor-evaluator';
import { lastResultsOf } from './skipped-location';
import { markSuperseded, notSuperseded } from './superseded-result';
import {
  failureStart,
  frozenFailureCounters,
  nextOutageKey,
} from '../monitor-control/sequence-counters';
import { isMonitorInMaintenance } from './maintenance';
import { countMetric } from '../common/sentry-reporter';

// Use the Monitor type from schema
// Use the MonitorResult type from schema
type MonitorResult = z.infer<typeof monitorResultsSelectSchema>;

const RESULT_SAVE_ATTEMPTS = 3;
// Postgres 23503; drizzle wraps the driver error, so the code can sit on the cause.
export const isForeignKeyViolation = (error: unknown): boolean => {
  for (
    let e = error as { code?: string; cause?: unknown } | undefined, i = 0;
    e && i < 3;
    e = e.cause as typeof e, i++
  ) {
    if (e.code === '23503') return true;
  }
  return false;
};
const RESULT_SAVE_BACKOFF_MS = 250;
// How long a UDP probe waits for a reply or an ICMP port-unreachable before reporting open|filtered.
const UDP_SILENCE_WAIT_MS = 2000;
// Connect failures in which the port accepted nothing (a TCP check that tried several addresses).
const NO_CONNECT_CODES = new Set([
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);
// The completed marker only guards late sibling completions within a job's lifetime (attempts x 15-min lock + backoff + busy retries, under ~80 min); later duplicates are still guarded by the persisted group receipt (monitor_group_evaluations) in the DB.
export const AGGREGATION_COMPLETED_TTL_SECONDS = 2 * 60 * 60;
/** Same bound as the cycle path's MAX_NOTIFY_ATTEMPTS (not imported: monitor-control depends on this module). */
const MAX_GROUP_NOTIFY_ATTEMPTS = 5;

/** Decodes with the charset of the Content-Type header, else the one the page names itself; UTF-8 without a known one. */
function decodeBody(body: Buffer, contentType: unknown): string {
  const type = typeof contentType === 'string' ? contentType : '';
  const bom = body.toString('hex', 0, 3);
  const charset =
    // Like a browser: a byte order mark wins over everything else.
    (bom === 'efbbbf'
      ? 'utf-8'
      : bom.startsWith('fffe')
        ? 'utf-16le'
        : bom.startsWith('feff')
          ? 'utf-16be'
          : undefined) ??
    /(?:^|;)\s*charset\s*=\s*["']?([^\s;"']+)/i.exec(type)?.[1] ??
    // Like a browser: in the first 1024 bytes, and never UTF-16, since the tag itself could be read.
    (!type || /html/i.test(type)
      ? /<meta\s[^>]*?charset\s*=\s*["']?(?!utf-16)([^\s;"'/>]+)/i.exec(
          body.toString('latin1', 0, 1024),
        )?.[1]
      : undefined);
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return new TextDecoder().decode(body);
  }
}

function serializeResponseData(value: unknown, contentType?: unknown): string {
  if (Buffer.isBuffer(value)) return decodeBody(value, contentType);
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value);
  }

  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? serialized : '';
  } catch {
    return '';
  }
}

export class MonitorAggregationBusyError extends Error {
  readonly retryAfterMs = 60_000;
  constructor() {
    super('Monitor aggregation lease is busy or no longer owned');
  }
}

/** Least time a network retry needs to be worth running; below it a connect cannot finish. */
const MIN_RETRY_MS = 1000;

/** The configured check timeout, capped at the per-check ceiling the app's cycle deadline is sized for. */
export const checkTimeoutSeconds = (
  configured: number | undefined,
  fallback: number,
): number =>
  Math.min(configured ?? fallback, TIMEOUTS_SECONDS.MONITOR_CHECK_MAX);

/** The runner stopped before the check finished, so this location has no result for the target. */
export class CheckInterruptedError extends Error {}
const MAX_CONSECUTIVE_INTERRUPTED_CHECKS = 3;
const INTERRUPTED_CHECKS_TTL_SECONDS = 7 * 86400;
const RUNNER_FAILED_ERROR =
  'The test runner failed before the test could finish';

@Injectable()
export class MonitorService {
  private readonly logger = new Logger(MonitorService.name);
  private readonly evaluator: MonitorEvaluator;

  constructor(
    private readonly dbService: DbService,
    private readonly httpService: HttpService,
    private readonly monitorAlertService: MonitorAlertService,
    private readonly validationService: ValidationService,
    private readonly enhancedValidationService: EnhancedValidationService,
    private readonly credentialSecurityService: CredentialSecurityService,
    private readonly errorHandler: StandardizedErrorHandler,
    private readonly resourceManager: ResourceManagerService,
    private readonly executionService: ExecutionService,
    private readonly locationService: LocationService,
    private readonly usageTrackerService: UsageTrackerService,
    private readonly redisService: RedisService,
    private readonly variableResolverService: VariableResolverService,
  ) {
    this.evaluator = new MonitorEvaluator(dbService, monitorAlertService);
  }

  // Skipping work for a pending organization tolerates a few seconds of staleness in either direction (one extra
  // or one skipped check), so a short per-process cache keeps this off the per-check query path.
  private readonly pendingOrganizationCache = new Map<
    string,
    { pending: boolean; at: number }
  >();

  private async isOrganizationPendingDeletion(
    organizationId: string,
  ): Promise<boolean> {
    const hit = this.pendingOrganizationCache.get(organizationId);
    if (hit && Date.now() - hit.at < 10_000) return hit.pending;
    const [row] = await this.dbService.db
      .select({ at: schema.organization.deletionRequestedAt })
      .from(schema.organization)
      .where(eq(schema.organization.id, organizationId))
      .limit(1);
    if (this.pendingOrganizationCache.size > 5000)
      this.pendingOrganizationCache.clear();
    const pending = !!row?.at;
    this.pendingOrganizationCache.set(organizationId, {
      pending,
      at: Date.now(),
    });
    return pending;
  }

  async executeMonitor(
    queuedJobData: MonitorJobDataDto,
    location: MonitoringLocation = process.env.WORKER_LOCATION?.toLowerCase() ||
      'local',
  ): Promise<MonitorExecutionResult | null> {
    // Removed log - only log warnings, errors, and status changes
    let jobData = queuedJobData;

    // Check if monitor is paused before execution
    try {
      const monitor = await this.dbService.db.query.monitors.findFirst({
        where: eq(schema.monitors.id, jobData.monitorId),
      });

      if (!monitor) {
        this.logger.warn(
          `Monitor ${jobData.monitorId} not found in database, skipping execution`,
        );
        return {
          monitorId: jobData.monitorId,
          location,
          status: 'error',
          checkedAt: new Date(),
          responseTimeMs: undefined,
          details: { errorMessage: 'Monitor not found' },
          isUp: false,
          error: 'Monitor not found',
        };
      }

      if (monitor.status === 'paused' || monitor.deletingAt) {
        // Paused or being deleted: not an error, and no result (a deleting monitor must not grow its history or alert)
        return null;
      }
      // Pending organization deletion is read-only: no new checks, no results, no alerts.
      if (
        monitor.organizationId &&
        (await this.isOrganizationPendingDeletion(monitor.organizationId))
      ) {
        return null;
      }
      if (!monitor.organizationId && !isSelfHostedEnvironment()) {
        // A cloud monitor with no organization can never be authorized, so it would be skipped silently
        // forever and look healthy. Make that visible.
        this.logger.error(
          `Monitor ${jobData.monitorId} has no organization and cannot run; fix or remove it`,
        );
      }
      const billing = await this.usageTrackerService.shouldBlockExecution(
        monitor.organizationId ?? '',
        {
          checkSpendingLimit: jobData.type === 'synthetic_test',
          monitorId: jobData.monitorId,
        },
      );
      if (billing.blocked) {
        // Billing holds are not probe failures and must not trigger downtime
        // alerts or charge synthetic execution minutes.
        this.logger.warn(
          `Monitor ${jobData.monitorId} skipped: ${billing.reason}`,
        );
        return null;
      }
      // The queued job is a snapshot from when it was enqueued. A type change since then would skip the capability
      // and spending checks made for the old type, so skip this check (no result); the next cycle is routed for the
      // new type. A target or config edit is run as saved now, not as queued (except the timeout, below).
      if (monitor.type !== queuedJobData.type) return null;
      jobData = {
        ...queuedJobData,
        target: monitor.target,
        config: monitor.config ?? queuedJobData.config,
      };
      // The cycle deadline was sized from the queued timeout, so an edit must not lengthen the probe past it.
      if (
        jobData.config &&
        queuedJobData.config?.timeoutSeconds !== jobData.config.timeoutSeconds
      ) {
        jobData.config = { ...jobData.config };
        if (queuedJobData.config?.timeoutSeconds === undefined)
          delete jobData.config.timeoutSeconds;
        else
          jobData.config.timeoutSeconds = queuedJobData.config.timeoutSeconds;
      }
    } catch (dbError) {
      this.logger.error(
        `Failed to check monitor status for ${jobData.monitorId}: ${getErrorMessage(dbError)}`,
      );
      // Do not run a paid probe when its current authorization is unknown.
      return null;
    }

    let status: MonitorResultStatus = 'error';
    let details: MonitorResultDetails = {};
    let responseTimeMs: number | undefined;
    let isUp = false;
    let executionError: string | undefined;
    let testExecutionId: string | undefined;
    let testReportS3Url: string | undefined;
    const interruptedKey = `monitor:interrupted:${jobData.monitorId}:${location ?? ''}`;
    const startedAtMs = Date.now();

    try {
      switch (jobData.type) {
        case 'heartbeat':
          // Heartbeats are judged by the sweep (heartbeat-sweep.service.ts), never run as a check.
          this.logger.warn(
            `Refusing to run heartbeat monitor ${jobData.monitorId} as a check job`,
          );
          return null;
        case 'http_request':
          ({ status, details, responseTimeMs, isUp } =
            await this.retryOnNetworkError(
              (timeoutSeconds) =>
                this.executeHttpRequest(
                  jobData.target,
                  this.withTimeout(jobData.config, timeoutSeconds),
                  jobData.monitorId,
                ),
              // Capped like every other check (and like the app's cycle deadline); older configs may store more.
              jobData.config?.aiEndpoint
                ? checkTimeoutSeconds(
                    jobData.config.timeoutSeconds,
                    AI_ENDPOINT_DEFAULT_TIMEOUT_SECONDS,
                  )
                : checkTimeoutSeconds(
                    jobData.config?.timeoutSeconds,
                    TIMEOUTS_SECONDS.HTTP_REQUEST_DEFAULT,
                  ),
            ));
          break;
        case 'website': {
          // Website monitoring - allow user configuration but provide sensible defaults
          const websiteConfig = {
            ...jobData.config,
            // Allow method override from user config, default to GET for websites
            method: jobData.config?.method || 'GET',
            // Allow user-configured status codes, default to 200-299 for websites
            expectedStatusCodes:
              jobData.config?.expectedStatusCodes || '200-299',
          };
          // One start time for the whole check: the retry and the SSL probe share a single budget.
          const websiteStartedAt = Date.now();
          ({ status, details, responseTimeMs, isUp } =
            await this.retryOnNetworkError(
              (timeoutSeconds) =>
                this.executeHttpRequest(
                  jobData.target,
                  this.withTimeout(websiteConfig, timeoutSeconds),
                  jobData.monitorId,
                ),
              checkTimeoutSeconds(
                websiteConfig.timeoutSeconds,
                TIMEOUTS_SECONDS.HTTP_REQUEST_DEFAULT,
              ),
            ));

          // SSL checking - check independently of website success for better monitoring
          // SSL Check off or not HTTPS: drop a probe-failure marker left from an earlier run
          if (
            jobData.config?.sslProbeFailure &&
            !(
              jobData.config?.enableSslCheck &&
              /^https:\/\//i.test(jobData.target)
            )
          ) {
            await this.clearSslProbeFailure(jobData.monitorId);
          }
          if (
            jobData.config?.enableSslCheck &&
            /^https:\/\//i.test(jobData.target)
          ) {
            let shouldCheckSsl = true;
            try {
              shouldCheckSsl = await this.shouldPerformSslCheck(
                jobData.monitorId,
                jobData.config,
                jobData.target,
              );
            } catch (sslFreqError) {
              this.logger.warn(
                `SSL frequency check failed for monitor ${jobData.monitorId}, defaulting to check SSL:`,
                sslFreqError,
              );
              shouldCheckSsl = true; // Default to checking SSL if frequency logic fails
            }

            if (shouldCheckSsl) {
              try {
                // The probe shares the check's time budget, so a slow site cannot take twice the timeout.
                const budgetMs =
                  checkTimeoutSeconds(
                    jobData.config.timeoutSeconds,
                    TIMEOUTS_SECONDS.HTTP_REQUEST_DEFAULT,
                  ) * 1000;
                const remainingSeconds =
                  Math.max(1000, budgetMs - (Date.now() - websiteStartedAt)) /
                  1000;
                const sslResult = await this.executeSslCheck(jobData.target, {
                  sslDaysUntilExpirationWarning:
                    jobData.config.sslDaysUntilExpirationWarning ??
                    SECURITY.SSL_DEFAULT_WARNING_DAYS,
                  timeoutSeconds: Math.min(
                    jobData.config.timeoutSeconds ??
                      TIMEOUTS_SECONDS.SSL_CHECK_DEFAULT,
                    remainingSeconds,
                  ),
                });

                // Stamp only when a certificate was read, so a failed handshake is retried next check.
                if (sslResult.details?.sslCertificate) {
                  await this.recordSslCheck(
                    jobData.monitorId,
                    jobData.target,
                    sslResult.details.sslCertificate,
                  );
                }

                // Merge SSL certificate info into the website check details
                if (sslResult.details?.sslCertificate) {
                  details.sslCertificate = sslResult.details.sslCertificate;
                }

                if (sslResult.isUp) {
                  // Expiring soon: warn, don't fail the website check
                  if (sslResult.details?.warningMessage) {
                    details.sslWarning = sslResult.details.warningMessage;
                  }
                } else if (!sslResult.details?.sslCertificate) {
                  // No certificate read (timeout, reset): the probe failed, not the certificate.
                  // Not stamped as checked, so it retries on the next run; the first failure time
                  // is kept so a probe that never recovers still alerts (see checkSslExpirationAlert).
                  const failedSince = await this.recordSslProbeFailure(
                    jobData.monitorId,
                    jobData.target,
                  );
                  if (failedSince) details.sslProbeFailedSince = failedSince;
                  details.sslWarning = `SSL check could not complete: ${
                    (sslResult.details?.errorMessage as string) ||
                    'unknown error'
                  }`;
                } else {
                  // Expired, not yet valid, untrusted chain or hostname mismatch: fail the check
                  if (isUp) {
                    // Website was up but SSL failed - combine the statuses
                    status = 'down';
                    isUp = false;
                    const websiteStatus = details.statusCode
                      ? ` (HTTP ${details.statusCode})`
                      : '';
                    details.errorMessage = `Website accessible${websiteStatus}, but SSL certificate check failed: ${
                      (sslResult.details?.errorMessage as string) ||
                      'SSL certificate invalid'
                    }`;
                  } else {
                    // Website was already down - just add SSL info
                    details.sslError =
                      sslResult.details?.errorMessage ||
                      'SSL certificate check failed';
                  }
                }
              } catch (sslError) {
                this.logger.warn(
                  `SSL check failed for website monitor ${jobData.monitorId}: ${getErrorMessage(sslError)}`,
                );
                details.sslWarning = `SSL check failed: ${getErrorMessage(sslError)}`;
              }
            } else {
              this.logger.debug(
                `Skipping SSL check for monitor ${jobData.monitorId} - not due for check`,
              );
            }
          }
          break;
        }
        case 'mcp_server':
          ({ status, details, responseTimeMs, isUp } =
            await this.executeMcpMonitor(
              jobData.target,
              jobData.config,
              jobData.monitorId,
            ));
          break;
        case 'ping_host':
          ({ status, details, responseTimeMs, isUp } =
            await this.retryOnNetworkError(
              (timeoutSeconds) =>
                this.executePingHost(
                  jobData.target,
                  this.withTimeout(jobData.config, timeoutSeconds),
                ),
              checkTimeoutSeconds(
                jobData.config?.timeoutSeconds,
                TIMEOUTS_SECONDS.PING_HOST_DEFAULT,
              ),
            ));
          break;
        case 'port_check':
          ({ status, details, responseTimeMs, isUp } =
            await this.retryOnNetworkError(
              (timeoutSeconds) =>
                this.executePortCheck(
                  jobData.target,
                  this.withTimeout(jobData.config, timeoutSeconds),
                ),
              checkTimeoutSeconds(
                jobData.config?.timeoutSeconds,
                TIMEOUTS_SECONDS.PORT_CHECK_DEFAULT,
              ),
            ));
          break;

        case 'synthetic_test': {
          const syntheticResult = await this.executeSyntheticTest(
            jobData.monitorId,
            jobData.config,
            location,
          );
          status = syntheticResult.status;
          details = syntheticResult.details;
          responseTimeMs = syntheticResult.responseTimeMs;
          isUp = syntheticResult.isUp;
          // Preserve test execution metadata for synthetic monitors
          testExecutionId = syntheticResult.testExecutionId;
          testReportS3Url = syntheticResult.testReportS3Url;
          break;
        }

        default: {
          const _exhaustiveCheck: never = jobData.type;
          this.logger.warn(`Unsupported monitor type: ${String(jobData.type)}`);
          executionError = `Unsupported monitor type: ${String(jobData.type)}`;
          status = 'error';
          isUp = false;
          // Use the exhaustive check to ensure all cases are handled
          return _exhaustiveCheck;
        }
      }
      // A synthetic check resets its own count: it can end here without having run.
      if (jobData.type !== 'synthetic_test')
        this.resetInterruptedChecks(interruptedKey);
    } catch (error) {
      // A busy organization slot is not a target failure; let the processor
      // defer the check instead of recording a false down result.
      if (error instanceof ExecutionCapacityError) throw error;
      // Only this location has no result: the processor drops it and still judges the others. One interrupted too
      // often is recorded as an error, so the monitor cannot stay silent; a synthetic check counts its own.
      if (
        error instanceof CheckInterruptedError &&
        (jobData.type === 'synthetic_test' ||
          (await this.countInterruptedCheck(interruptedKey)) <
            MAX_CONSECUTIVE_INTERRUPTED_CHECKS)
      )
        throw error;
      if (error instanceof ExecutionEntitlementError) {
        // No entitlement or allowance is not a target failure: skip the check
        // like a billing hold instead of recording a false down result.
        this.logger.warn(
          `Skipping monitor ${jobData.monitorId}: ${error.message}`,
        );
        return null;
      }
      this.logger.error(
        `Error executing monitor ${jobData.monitorId}: ${getErrorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );
      executionError = getErrorMessage(error);
      status = 'error';
      isUp = false;
      if (details) {
        // Ensure details is defined before assigning to it
        details.errorMessage = getErrorMessage(error);
      } else {
        details = { errorMessage: getErrorMessage(error) };
      }
    }

    const result: MonitorExecutionResult = {
      monitorId: jobData.monitorId,
      location,
      status,
      checkedAt: new Date(),
      responseTimeMs,
      details: {
        ...details,
        location: this.locationService.getLocationDisplayName(location),
        // Orders overlapping cycles: responseTimeMs covers one request, not the certificate check or a retry.
        startedAtMs,
      },
      isUp,
      error: executionError,
      testExecutionId,
      testReportS3Url,
    };

    // The service now returns the result instead of saving it.
    // The processor will handle sending this result back to the Next.js app.
    // Status changes are logged by the evaluator.
    return result;
  }

  /**
   * Execute monitor from multiple locations if multi-location monitoring is enabled.
   * Returns array of results, one for each location.
   */
  async executeMonitorWithLocations(
    jobData: MonitorJobDataDto,
  ): Promise<MonitorExecutionResult[]> {
    const monitor = await this.dbService.db.query.monitors.findFirst({
      where: eq(schema.monitors.id, jobData.monitorId),
    });

    if (!monitor) {
      this.logger.warn(
        `Monitor ${jobData.monitorId} not found, returning single default location result`,
      );
      const result = await this.executeMonitor(jobData);
      return result ? [result] : [];
    }

    const monitorConfig = monitor.config ?? null;
    const locationConfig = monitorConfig?.locationConfig ?? null;
    const locations =
      this.locationService.getEffectiveLocations(locationConfig);

    // Ensure the job data includes the latest monitor configuration (including synthetic metadata)
    const resolvedJobData: MonitorJobDataDto = {
      ...jobData,
      config: jobData.config ?? monitorConfig ?? undefined,
    };

    this.logger.debug(
      `Executing monitor ${jobData.monitorId} from ${locations.length} location(s): ${locations.join(', ')}`,
    );

    // Synthetic locations share the organization's execution capacity in legacy mode.
    if (resolvedJobData.type === 'synthetic_test') {
      const results: MonitorExecutionResult[] = [];
      const interrupted = new Map<MonitoringLocation, CheckInterruptedError>();
      for (const location of locations) {
        try {
          const result = await this.executeMonitor(resolvedJobData, location);
          if (result) results.push(result);
        } catch (error) {
          // Only this location has no result; the others still count.
          if (!(error instanceof CheckInterruptedError)) throw error;
          interrupted.set(location, error);
        }
      }
      const [first] = interrupted.values();
      if (
        first &&
        (results.length === 0 ||
          // Unreadable: no result either, since a retry would run (and bill) the finished checks again.
          (await this.skippedDecide(monitor, results, [
            ...interrupted.keys(),
          ]).catch(() => true)))
      )
        throw first;
      return results;
    }

    // Lightweight checks do not acquire an execution slot.
    const results = await Promise.all(
      locations.map((location) =>
        this.executeMonitor(resolvedJobData, location),
      ),
    );

    // Filter out null results (paused or deleting monitors)
    return results.filter((r) => r !== null);
  }

  /** True when these results change the monitor's status only because `skipped` never ran; see lastResultsOf. */
  private async skippedDecide(
    monitor: Pick<
      typeof schema.monitors.$inferSelect,
      'id' | 'frequencyMinutes' | 'config'
    > & { status: string },
    results: { location: string; isUp: boolean }[],
    skipped: string[],
  ): Promise<boolean> {
    if (skipped.length === 0) return false;
    const locationConfig = monitor.config?.locationConfig;
    const verdict = (extra: Record<string, boolean>) => {
      const statuses = {
        ...Object.fromEntries(
          results.map((result) => [result.location, result.isUp]),
        ),
        ...extra,
      };
      const up =
        locationConfig?.enabled && locationConfig.locations?.length
          ? this.locationService.calculateAggregatedStatus(
              statuses,
              locationConfig,
              Object.keys(statuses),
            ) === 'up'
          : Object.values(statuses).some(Boolean);
      return up ? 'up' : 'down';
    };
    const alone = verdict({});
    return (
      alone !== monitor.status &&
      alone !==
        verdict(await lastResultsOf(this.dbService.db, monitor, skipped))
    );
  }

  /**
   * Save results from multiple locations and calculate aggregated status.
   */
  async saveMonitorResults(
    results: MonitorExecutionResult[],
    options?: {
      persisted?: boolean;
      executionGroupId?: string;
      /** Regions enqueued for this cycle; aggregation judges these, not regions skipped for lack of a live worker. */
      expectedLocations?: MonitoringLocation[];
      /** Surface insert errors instead of logging them (the caller must not re-run the check). */
      rethrow?: boolean;
      /** Single-location checks: the saved result's id, the cycle key when there is no group. */
      cycleKey?: string;
    },
  ): Promise<void> {
    if (results.length === 0) {
      this.logger.warn('No results to save');
      return;
    }
    results = replaceNul(results);

    const monitorId = results[0].monitorId;
    let monitor = await this.getMonitorById(monitorId);

    if (!monitor) {
      this.logger.warn(`Monitor ${monitorId} not found, skipping save`);
      return;
    }

    // Save all location results in parallel
    // Single-location: the saved row's id, so the alert evaluation reads this check's counters.
    let resultId = results.length === 1 ? options?.cycleKey : undefined;
    if (!options?.persisted) {
      const ids = results.map(() => randomUUID());
      const stored = await Promise.all(
        results.map((result, i) =>
          this.saveMonitorResultToDb(result, options?.rethrow ?? false, ids[i]),
        ),
      );
      // Every region's row lost to another worker's copy of this check: that worker evaluates it.
      if (!stored.some(Boolean)) return;
      if (results.length === 1) resultId = ids[0];
    }

    // MCP tool-list change and AI endpoint warnings, once per cycle; they log and swallow their own failures.
    // Not awaited: a slow warning channel must not delay the failure alert below (warnings are at most once).
    void evaluateCycleWarnings(
      this.dbService.db,
      this.monitorAlertService,
      monitor,
      options?.executionGroupId ?? options?.cycleKey ?? randomUUID(),
      new Date(Math.max(...results.map((r) => r.checkedAt.getTime()))),
      results,
    ).catch((error: unknown) =>
      this.logger.warn(
        `Cycle warnings failed for monitor ${monitorId}: ${getErrorMessage(error)}`,
      ),
    );

    // Calculate aggregated status
    const monitorConfig = monitor.config ?? null;
    const locationConfig = monitorConfig?.locationConfig ?? null;

    // Build location statuses map from results
    const locationStatuses = results.reduce(
      (acc, result) => {
        acc[result.location] = result.isUp;
        return acc;
      },
      {} as Record<MonitoringLocation, boolean>,
    );

    // Determine overall status based on threshold
    let overallStatus: 'up' | 'down' = 'down';
    if (
      locationConfig &&
      locationConfig.enabled &&
      locationConfig.locations &&
      locationConfig.locations.length > 0
    ) {
      const aggregatedStatus = this.locationService.calculateAggregatedStatus(
        locationStatuses,
        locationConfig,
        options?.expectedLocations,
      );
      overallStatus =
        aggregatedStatus === 'partial' ? 'down' : aggregatedStatus;

      this.logger.debug(
        `Aggregated status for monitor ${monitorId}: ${aggregatedStatus} (${Object.values(locationStatuses).filter(Boolean).length}/${results.length} locations up)`,
      );
    } else {
      // Single location mode - use the first result
      overallStatus = results[0].isUp ? 'up' : 'down';
    }

    // Update monitor status with aggregated result
    let previousStatus = monitor.status;
    const checkedAt = results[0].checkedAt;
    let groupEvaluation:
      | (GroupAlertEvaluation & {
          executionGroupId: string;
          receipt: GroupReceipt;
        })
      | undefined;
    if (options?.executionGroupId) {
      const prepared = await this.prepareGroupEvaluation(
        monitorId,
        options.executionGroupId,
        overallStatus,
        checkedAt,
        results.length,
      );
      if (!prepared) return;
      monitor = prepared.monitor;
      previousStatus = prepared.evaluation.previousStatus;
      overallStatus = prepared.evaluation.currentStatus;
      groupEvaluation = {
        ...prepared.evaluation,
        executionGroupId: options.executionGroupId,
        receipt: prepared.receipt,
      };
    } else {
      await this.updateMonitorStatus(monitorId, overallStatus, checkedAt);
    }

    // Handle alerts based on aggregated status using consolidated alert logic
    // Always evaluate alerts (not just on status change) so threshold counting works correctly
    const currentStatus = overallStatus;

    // Calculate location summary for alert reason
    const configuredSet =
      locationConfig?.enabled && locationConfig.locations?.length
        ? Array.from(new Set(locationConfig.locations))
        : undefined;
    const configuredLocations = configuredSet
      ? options?.expectedLocations?.length
        ? Array.from(new Set(options.expectedLocations))
        : configuredSet
      : Object.keys(locationStatuses);
    const skippedLocations = (configuredSet ?? []).filter(
      (location) => !configuredLocations.includes(location),
    );
    const missingLocations = configuredLocations.filter(
      (location) => !(location in locationStatuses),
    );
    const upCount = configuredLocations.filter(
      (location) => locationStatuses[location] === true,
    ).length;
    const downCount = configuredLocations.length - upCount;
    const locationCount = configuredLocations.length;
    const missingNote = missingLocations.length
      ? ` (no results from ${missingLocations.join(', ')})`
      : '';
    const skippedNote = skippedLocations.length
      ? ` (not run: ${skippedLocations.join(', ')})`
      : '';
    const reason =
      currentStatus === 'down'
        ? monitorDownReason(
            results.filter((result) => !result.isUp),
            { down: downCount, total: locationCount },
            `${missingNote}${skippedNote}`,
          )
        : locationCount === 1
          ? 'Monitor has recovered'
          : `Monitor has recovered (${upCount}/${locationCount} locations up)`;

    // Up regions only (> 0 ms), like the stored response-time stats: a failed region's time is not a response.
    const respondingTimes = results
      .filter((r) => r.isUp && (r.responseTimeMs ?? 0) > 0)
      .map((r) => r.responseTimeMs as number);
    const avgResponseTime = respondingTimes.length
      ? respondingTimes.reduce((sum, ms) => sum + ms, 0) /
        respondingTimes.length
      : 0;

    if (previousStatus !== currentStatus) {
      this.logger.log(
        `Monitor ${monitorId} status changed: ${previousStatus} -> ${currentStatus}`,
      );
    }

    // Lease the send: a retry within the lease finds it held and sends nothing; a failed send releases it.
    const claimToken = groupEvaluation
      ? await this.evaluator.claimGroupNotification(
          monitorId,
          groupEvaluation.executionGroupId,
          groupEvaluation.receipt,
        )
      : undefined;
    // A live lease means the alert is not sent yet: fail as busy so the job retries after the lease, instead of
    // completing and leaving a dead sender's alert undelivered.
    if (claimToken === GROUP_NOTIFICATION_BUSY)
      throw new MonitorAggregationBusyError();
    if (groupEvaluation && !claimToken) return;
    try {
      // Use consolidated alert evaluation method with threshold support
      const outcome = await this.evaluateAndSendAlert({
        monitorId,
        monitor,
        previousStatus,
        currentStatus,
        reason,
        preparedAlertState: groupEvaluation?.alertState,
        observedAt: checkedAt,
        resultId,
        metadata: {
          responseTime: avgResponseTime,
          locationResults: results.map((r) => ({
            location: r.location,
            isUp: r.isUp,
            responseTime: r.responseTimeMs,
          })),
        },
      });
      // `monitor` was read before this check's status write. When this check just sent the down alert, that alert
      // covers the expired certificate; below the failure threshold no alert went out, so the notice still does.
      const committed =
        outcome?.alertSent && outcome.alertType === 'failure'
          ? { ...monitor, status: currentStatus }
          : monitor;
      for (const result of results) {
        await this.checkSslExpirationAlert(result, committed);
      }
      // A failed delivery (e.g. a recovery hold that could not be written) must not write the receipt: fail as busy
      // so the job retries, bounded like the cycle path, then give up loudly.
      if (groupEvaluation && outcome?.deliveryFailed) {
        const redis = this.redisService.getClient();
        const key = `monitor:group:notify-attempts:${monitorId}:${groupEvaluation.executionGroupId}`;
        // One transaction, so a crash between the two cannot leave the counter without a TTL.
        const replies = await redis
          .multi()
          .incr(key)
          .expire(key, AGGREGATION_COMPLETED_TTL_SECONDS)
          .exec();
        const failed = replies?.find(([error]) => error);
        if (!replies || failed)
          throw (
            failed?.[0] ??
            new Error(`Counting notify attempts for ${key} failed`)
          );
        const attempts = Number(replies[0][1]);
        if (attempts < MAX_GROUP_NOTIFY_ATTEMPTS)
          throw new MonitorAggregationBusyError();
        this.logger.error(
          `Giving up delivering the alert for group ${groupEvaluation.executionGroupId} after ${attempts} failed attempts`,
        );
      }
    } catch (error) {
      if (groupEvaluation && claimToken)
        await this.evaluator
          .releaseGroupNotification(
            monitorId,
            groupEvaluation.executionGroupId,
            groupEvaluation.receipt,
            claimToken,
          )
          .catch((releaseError: unknown) =>
            this.logger.warn(
              `Unable to release group notification lease for ${groupEvaluation.executionGroupId}: ${getErrorMessage(releaseError)}`,
            ),
          );
      throw error;
    }
    if (groupEvaluation)
      await this.evaluator.markGroupNotified(
        monitorId,
        groupEvaluation.executionGroupId,
        groupEvaluation.receipt,
      );
  }

  /**
   * Records a result observed outside a check (the heartbeat sweep) through the single-location path:
   * result row with its counters and outage key, monitor status, then threshold evaluation and alerts.
   * Holds no lock on the monitor row. Throws when the row cannot be saved, so the caller retries.
   * Returns whether an alert went out, or was due and no channel accepted it; the caller repeats it with
   * `storedResultId`.
   */
  async recordExternalResult(
    monitor: { id: string },
    result: MonitorExecutionResult,
    options: {
      /** The row stored by an earlier try: only update status and alert from it, also when a newer row exists. */
      storedResultId?: string;
      /** Only send the alert again: the monitor has moved on from this result. */
      keepStatus?: boolean;
      /** A failure was recorded just before this result, so it is a recovery whatever the status says. */
      afterFailure?: boolean;
    } = {},
  ): Promise<{ alertSent: boolean; deliveryFailed: boolean }> {
    const current = await this.getMonitorById(monitor.id);
    // Paused or disabled after the caller read it: nothing is recorded.
    if (!current || current.status === 'paused' || !current.enabled)
      return { alertSent: false, deliveryFailed: false };
    // A heartbeat goes back to pending on resume or restore, and a new one may first report /fail. Its first
    // missed run or /fail is a real outage: a new failure sequence (counters and outage key not carried over from
    // before a pause), alerted as from up. A first ping (pending -> up) still does not alert.
    const freshOutage =
      current.type === 'heartbeat' &&
      current.status === 'pending' &&
      !result.isUp;
    const resultId =
      options.storedResultId ??
      (await this.insertResultWithRetry(result, freshOutage));
    if (!resultId) return { alertSent: false, deliveryFailed: false };
    const currentStatus = result.isUp ? 'up' : 'down';
    // A failed status write must fail the observation, so the sweep does not consume it (the retry after the
    // lease may store a second result row for it: rare, same class as the stale-claim duplicate).
    if (!options.keepStatus)
      await this.updateMonitorStatus(
        current.id,
        currentStatus,
        result.checkedAt,
        true,
      );
    const previousStatus = options.afterFailure
      ? 'down'
      : freshOutage
        ? 'up'
        : current.status;
    const outcome = await this.evaluateAndSendAlert({
      monitorId: current.id,
      monitor: current,
      previousStatus,
      currentStatus,
      reason: result.isUp
        ? 'Monitor has recovered'
        : (result.details?.errorMessage ?? 'Monitor is down'),
      observedAt: result.checkedAt,
      resultId,
      metadata: {
        responseTime: result.responseTimeMs,
        locationResults: [
          {
            location: result.location,
            isUp: result.isUp,
            responseTime: result.responseTimeMs,
          },
        ],
      },
    });
    return {
      alertSent: outcome.alertSent,
      deliveryFailed: outcome.deliveryFailed === true,
    };
  }

  private isMultiLocationEvaluation(
    ...args: Parameters<MonitorEvaluator['isMultiLocationEvaluation']>
  ) {
    return this.evaluator.isMultiLocationEvaluation(...args);
  }

  private prepareGroupEvaluation(
    ...args: Parameters<MonitorEvaluator['prepareGroupEvaluation']>
  ) {
    return this.evaluator.prepareGroupEvaluation(...args);
  }

  /**
   * Closes an open monitor cycle without a verdict. Used when a check was skipped for a reason that
   * says nothing about the target (no execution slot, no entitlement), so the cycle deadline does
   * not turn the silent region into a failed result and an alert.
   */
  async abortMonitorCycle(cycleId: string): Promise<void> {
    const now = new Date();
    await this.dbService.db
      .update(schema.monitorCycles)
      .set({ status: 'aborted', closedAt: now, notifiedAt: now })
      .where(
        and(
          eq(schema.monitorCycles.id, cycleId),
          eq(schema.monitorCycles.status, 'open'),
        ),
      );
  }

  /** A skipped expected check cannot establish uptime or downtime for the group. */
  async skipDistributedMonitorGroup(
    monitorId: string,
    executionGroupId: string,
    monitorCycle = false,
  ): Promise<void> {
    try {
      if (monitorCycle) {
        const [cycle] = await this.dbService.db
          .select({
            monitorId: schema.monitorCycles.monitorId,
            status: schema.monitorCycles.status,
          })
          .from(schema.monitorCycles)
          .where(eq(schema.monitorCycles.id, executionGroupId))
          .limit(1);
        if (cycle) {
          if (cycle.monitorId !== monitorId || cycle.status !== 'open') return;
          const now = new Date();
          await this.dbService.db
            .update(schema.monitorCycles)
            .set({ status: 'aborted', closedAt: now, notifiedAt: now })
            .where(
              and(
                eq(schema.monitorCycles.id, executionGroupId),
                eq(schema.monitorCycles.monitorId, monitorId),
                eq(schema.monitorCycles.status, 'open'),
              ),
            );
          return;
        }
      }
      const redis = this.redisService.getClient();
      await this.withAggregationLease(monitorId, async (assertOwned) => {
        if (await redis.get(`monitor:aggr:completed:${executionGroupId}`))
          return;
        await assertOwned();
        await redis.set(
          `monitor:aggr:aborted:${executionGroupId}`,
          '1',
          'EX',
          7 * 86400,
        );
      });
    } catch (error) {
      this.logger.warn(
        `Unable to close skipped group ${executionGroupId}: ${getErrorMessage(error)}`,
      );
      // Only a busy lease is worth waiting for. Any other failure (a database or Redis outage) keeps its own
      // cause, so the caller's job fails and retries within its attempts and the real reason is not lost behind
      // an endless "busy" retry.
      throw error;
    }
  }

  async saveDistributedMonitorResult(
    result: MonitorExecutionResult,
    options: {
      executionGroupId?: string;
      expectedLocations?: MonitoringLocation[];
      persisted?: boolean;
      monitorCycle?: boolean;
    },
  ): Promise<void> {
    result = replaceNul(result);
    const executionGroupId = options.executionGroupId;
    const expectedLocations =
      options.expectedLocations && options.expectedLocations.length > 0
        ? Array.from(new Set(options.expectedLocations))
        : undefined;

    const persistedResult: MonitorExecutionResult =
      executionGroupId || expectedLocations
        ? {
            ...result,
            details: {
              ...(result.details ?? {}),
              ...(executionGroupId ? { executionGroupId } : {}),
              ...(expectedLocations ? { expectedLocations } : {}),
            },
          }
        : result;

    // A monitor purged mid-check has nowhere to record the result: drop it without evaluating or alerting.
    const outcome: { lost?: boolean } = {};
    const insertedId = options.persisted
      ? null
      : await this.insertResultWithRetry(persistedResult, false, outcome);
    if (!options.persisted && !insertedId) {
      // The winner may crash before it records its arrival; the hint is idempotent (a re-arm of the same
      // row, a no-op once the cycle is closed), so the loser leaves it too instead of waiting for the deadline.
      if (outcome.lost && executionGroupId) {
        if (options.monitorCycle)
          await this.recordCycleArrival(
            executionGroupId,
            result.monitorId,
            result.location,
          );
        // Legacy group: if the winner died before evaluating and this was the last region, nobody else will.
        else
          await this.evaluateLegacyGroup(
            result.monitorId,
            executionGroupId,
            expectedLocations,
          );
      }
      return;
    }

    if (!executionGroupId) {
      await this.saveMonitorResults([persistedResult], {
        persisted: true,
        expectedLocations,
        ...(insertedId ? { cycleKey: insertedId } : {}),
      });
      return;
    }

    // Control-plane cycle: the result row is saved; hand evaluation to the control plane.
    if (
      options.monitorCycle &&
      (await this.recordCycleArrival(
        executionGroupId,
        result.monitorId,
        result.location,
      ))
    ) {
      // A late region of a cycle the closure judged early: finish its tool-list (MCP) or served-model (AI) check once every region is in.
      if ((result.details as { ai?: unknown } | undefined)?.ai)
        await completeAiModel(
          this.dbService.db,
          this.monitorAlertService,
          result.monitorId,
          executionGroupId,
        );
      if ((result.details as { mcp?: unknown } | undefined)?.mcp)
        await completeMcpTools(
          this.dbService.db,
          this.monitorAlertService,
          result.monitorId,
          executionGroupId,
        );
      return;
    }

    await this.evaluateLegacyGroup(
      result.monitorId,
      executionGroupId,
      expectedLocations,
    );
  }

  /**
   * A queued scheduled check that went stale never ran, so its region leaves the group's expected set (like a
   * region with no live worker) and the regions that did run are judged without it. A cycle shrinks its persisted
   * set and wakes the control plane; the legacy path records the region in Redis and re-evaluates the group now,
   * because the other regions may already have reported.
   */
  async dropStaleRegion(
    monitorId: string,
    executionGroupId: string,
    location: string,
    monitorCycle = false,
    expectedLocations?: MonitoringLocation[],
  ): Promise<void> {
    const expected =
      expectedLocations && Array.from(new Set(expectedLocations));
    if (monitorCycle) {
      // Row-locked like the closer, so concurrent drops of different regions cannot overwrite each other.
      const outcome = await this.dbService.db.transaction(async (tx) => {
        const [cycle] = await tx
          .select({
            monitorId: schema.monitorCycles.monitorId,
            status: schema.monitorCycles.status,
            expectedLocations: schema.monitorCycles.expectedLocations,
          })
          .from(schema.monitorCycles)
          .where(eq(schema.monitorCycles.id, executionGroupId))
          .limit(1)
          .for('no key update');
        if (!cycle) return 'absent' as const;
        if (cycle.monitorId !== monitorId || cycle.status !== 'open')
          return 'done' as const;
        const remaining = cycle.expectedLocations.filter((l) => l !== location);
        const now = new Date();
        await tx
          .update(schema.monitorCycles)
          .set(
            remaining.length === 0
              ? { status: 'aborted', closedAt: now, notifiedAt: now }
              : { expectedLocations: remaining },
          )
          .where(eq(schema.monitorCycles.id, executionGroupId));
        // Wakes the control plane (the remaining regions may already be complete) and tells it that this one was
        // skipped, so in the same transaction.
        if (remaining.length > 0)
          await this.insertCycleArrival(tx, executionGroupId, location);
        return 'done' as const;
      });
      if (outcome !== 'absent') return;
    }
    const redis = this.redisService.getClient();
    const key = `monitor:aggr:dropped:${executionGroupId}`;
    // One transaction, so a crash between the two cannot leave the key without a TTL.
    const replies = await redis
      .multi()
      .sadd(key, location)
      .expire(key, 7 * 86400)
      .exec();
    // exec() resolves even when a queued command failed; surface it so the closure retry runs.
    const failed = replies?.find(([error]) => error);
    if (!replies || failed)
      throw (
        failed?.[0] ?? new Error('Dropped-region transaction was discarded')
      );
    await this.evaluateLegacyGroup(monitorId, executionGroupId, expected);
  }

  private async evaluateLegacyGroup(
    monitorId: string,
    executionGroupId: string,
    expectedLocations?: MonitoringLocation[],
  ): Promise<void> {
    const monitor = await this.getMonitorById(monitorId);
    if (!monitor) {
      return;
    }

    const monitorConfig = monitor.config ?? null;
    const locationConfig = monitorConfig?.locationConfig ?? null;
    const redis = this.redisService.getClient();
    const completedKey = `monitor:aggr:completed:${executionGroupId}`;
    const abortedKey = `monitor:aggr:aborted:${executionGroupId}`;
    if ((await redis.get(completedKey)) || (await redis.get(abortedKey)))
      return;
    // Regions dropped as stale never ran, so they are not expected (like regions with no live worker).
    const dropped = new Set(
      await redis.smembers(`monitor:aggr:dropped:${executionGroupId}`),
    );
    const expected = (
      expectedLocations && expectedLocations.length > 0
        ? expectedLocations
        : this.locationService.getEffectiveLocations(locationConfig)
    ).filter((location) => !dropped.has(location));
    if (expected.length === 0) {
      await redis.set(abortedKey, '1', 'EX', 7 * 86400);
      return;
    }

    // Define the type for the rows we're selecting
    type MonitorResultRow = {
      monitorId: string;
      location: string;
      status: string;
      checkedAt: Date;
      responseTimeMs: number | null;
      details: unknown;
      isUp: boolean;
      testExecutionId: string | null;
      testReportS3Url: string | null;
    };

    // The indexed, persisted group survives slow checks, retries, and Redis expiry.
    const groupRows = await this.dbService.db
      .select({
        monitorId: schema.monitorResults.monitorId,
        location: schema.monitorResults.location,
        status: schema.monitorResults.status,
        checkedAt: schema.monitorResults.checkedAt,
        responseTimeMs: schema.monitorResults.responseTimeMs,
        details: schema.monitorResults.details,
        isUp: schema.monitorResults.isUp,
        testExecutionId: schema.monitorResults.testExecutionId,
        testReportS3Url: schema.monitorResults.testReportS3Url,
      })
      .from(schema.monitorResults)
      .where(
        and(
          eq(schema.monitorResults.monitorId, monitorId),
          eq(schema.monitorResults.executionGroupId, executionGroupId),
        ),
      )
      .orderBy(desc(schema.monitorResults.checkedAt));

    // Build map of latest results by location
    const latestByLocation = new Map<MonitoringLocation, MonitorResultRow>();
    for (const row of groupRows) {
      const rowLocation = row.location;
      if (!latestByLocation.has(rowLocation)) {
        latestByLocation.set(rowLocation, row);
      }
    }

    if (expected.some((location) => !latestByLocation.has(location))) {
      this.logger.debug(
        `Waiting for persisted location results. ` +
          `Expected: ${expected.join(', ')}. ` +
          `Got: ${Array.from(latestByLocation.keys()).join(', ')}. ` +
          `ExecutionGroupId: ${executionGroupId}`,
      );
      return;
    }

    this.logger.log(
      `All locations reported for monitor ${monitorId}. Aggregating results...`,
    );

    const aggregatedResults: MonitorExecutionResult[] = expected
      .map((location) => latestByLocation.get(location))
      .filter(
        (
          row,
        ): row is MonitorResultRow & {
          location: MonitoringLocation;
        } => Boolean(row),
      )
      .map((row) => ({
        monitorId: row.monitorId,
        location: row.location,
        status: row.status as MonitorResultStatus,
        checkedAt: row.checkedAt,
        responseTimeMs: row.responseTimeMs ?? undefined,
        details: (row.details as MonitorResultDetails) ?? undefined,
        isUp: row.isUp,
        testExecutionId: row.testExecutionId ?? undefined,
        testReportS3Url: row.testReportS3Url ?? undefined,
      }));

    if (aggregatedResults.length === 0) {
      return;
    }

    this.logger.log(
      `Calling saveMonitorResults for monitor ${monitorId} with ${aggregatedResults.length} results`,
    );
    await this.withAggregationLease(monitorId, async (assertOwned) => {
      if ((await redis.get(completedKey)) || (await redis.get(abortedKey)))
        return;
      await assertOwned();
      if (await this.skippedDecide(monitor, aggregatedResults, [...dropped])) {
        await redis.set(abortedKey, '1', 'EX', 7 * 86400);
        return;
      }
      await this.saveMonitorResults(aggregatedResults, {
        persisted: true,
        executionGroupId,
        expectedLocations: dropped.size ? expected : expectedLocations,
      });
      await assertOwned();
      await redis
        .set(completedKey, '1', 'EX', AGGREGATION_COMPLETED_TTL_SECONDS)
        .catch((error: unknown) =>
          this.logger.warn(
            `Unable to mark aggregated group ${executionGroupId} complete: ${getErrorMessage(error)}`,
          ),
        );
    });
    this.logger.log(
      `Successfully aggregated and saved results for monitor ${monitorId}`,
    );
  }

  /**
   * Records a wake-up hint for the control plane. Returns false when no cycle row exists
   * for this monitor (legacy evaluation continues). The cycle row, not worker env, decides
   * the mode; a result for a closed or aborted cycle stays diagnostic and never re-evaluates
   * it. A cycle owned by another monitor is treated as absent so a result cannot re-arm it.
   */
  private async recordCycleArrival(
    cycleId: string,
    monitorId: string,
    location: string,
  ): Promise<boolean> {
    try {
      const [cycle] = await this.dbService.db
        .select({
          status: schema.monitorCycles.status,
          monitorId: schema.monitorCycles.monitorId,
          expectedLocations: schema.monitorCycles.expectedLocations,
          observedLocations: schema.monitorCycles.observedLocations,
        })
        .from(schema.monitorCycles)
        .where(eq(schema.monitorCycles.id, cycleId))
        .limit(1);
      if (!cycle) return false;
      if (cycle.monitorId !== monitorId) {
        this.logger.warn(
          `Ignoring cycle ${cycleId}: it belongs to monitor ${cycle.monitorId}, not ${monitorId}`,
        );
        return false;
      }
      if (cycle.status !== 'open') {
        // The cycle was judged without this result. With several locations the counters live on the monitor instead.
        // An older worker may have judged a cycle that lists no observed locations.
        if (
          cycle.status === 'closed' &&
          cycle.expectedLocations.length === 1 &&
          cycle.observedLocations &&
          !cycle.observedLocations.includes(location)
        )
          await markSuperseded(
            this.dbService.db,
            monitorId,
            cycleId,
            sql`${schema.monitorResults.details}->>'synthetic' is distinct from 'true'`,
          );
        return true;
      }
      await this.insertCycleArrival(this.dbService.db, cycleId, location);
    } catch (error) {
      // The result is already saved; retry the hint without re-executing the check.
      this.logger.warn(
        `Unable to record cycle arrival ${cycleId}/${location}: ${getErrorMessage(error)}`,
      );
      throw new MonitorAggregationBusyError();
    }
    return true;
  }

  private async insertCycleArrival(
    db: Pick<DbService['db'], 'insert'>,
    cycleId: string,
    location: string,
  ): Promise<void> {
    await db
      .insert(schema.monitorCycleArrivals)
      .values({ cycleId, location })
      .onConflictDoUpdate({
        target: [
          schema.monitorCycleArrivals.cycleId,
          schema.monitorCycleArrivals.location,
        ],
        // A retried region may report a different outcome; re-arm the hint.
        set: { processedAt: null },
      });
  }

  private async withAggregationLease(
    monitorId: string,
    aggregate: (assertOwned: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const redis = this.redisService.getClient();
    const lockKey = `monitor:aggr:lock:${monitorId}`;
    const token = randomUUID();
    const leaseMs = 60_000;
    if ((await redis.set(lockKey, token, 'PX', leaseMs, 'NX')) !== 'OK') {
      throw new MonitorAggregationBusyError();
    }
    const renewScript =
      'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("PEXPIRE", KEYS[1], ARGV[2]) end return 0';
    const assertOwned = async () => {
      if ((await redis.eval(renewScript, 1, lockKey, token, leaseMs)) !== 1) {
        throw new MonitorAggregationBusyError();
      }
    };
    let renewal: Promise<void> = Promise.resolve();
    const timer = setInterval(() => {
      renewal = renewal.then(assertOwned).catch((error: unknown) => {
        this.logger.warn(
          `Unable to renew monitor aggregation lease ${monitorId}: ${getErrorMessage(error)}`,
        );
      });
    }, leaseMs / 3);
    timer.unref();
    try {
      await aggregate(assertOwned);
    } finally {
      clearInterval(timer);
      await renewal;
      await redis
        .eval(
          'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end return 0',
          1,
          lockKey,
          token,
        )
        .catch((error: unknown) =>
          this.logger.warn(
            `Unable to release monitor aggregation lease ${monitorId}: ${getErrorMessage(error)}`,
          ),
        );
    }
  }

  private async executeMcpMonitor(
    target: string,
    config: MonitorConfig | undefined,
    monitorId: string,
  ): Promise<{
    status: MonitorResultStatus;
    details: MonitorResultDetails;
    responseTimeMs?: number;
    isUp: boolean;
  }> {
    const urlValidation = this.enhancedValidationService.validateAndSanitizeUrl(
      target,
      {
        allowInternalTargets: allowInternalMonitorTargets(),
        maxStringLength: 2048,
        allowedProtocols: ['http:', 'https:'],
      },
    );
    if (!urlValidation.valid) {
      return {
        status: 'error',
        details: { errorMessage: urlValidation.error || 'Invalid target URL' },
        isUp: false,
      };
    }
    const timeoutSeconds =
      config?.timeoutSeconds ?? MCP_DEFAULT_TIMEOUT_SECONDS;
    return this.resourceManager.executeWithResourceLimits(
      `mcp_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`,
      () =>
        executeMcpCheck(urlValidation.sanitized || target, config ?? {}, {
          request: createMcpMonitorRequest(),
          resolveSecret: (key) =>
            resolveMonitorSecret(this.dbService.db, monitorId, key),
          storedTarget: target,
        }),
      {
        // The check enforces its own deadline; the grace lets it report "timeout", not a system error.
        timeoutMs: timeoutSeconds * 1000 + 5000,
        maxMemoryMB: MEMORY_LIMITS.MAX_MEMORY_PER_REQUEST_MB,
      },
    );
  }

  /** Delay before re-running a check that got no answer; an instance field so tests can zero it. */
  private networkRetryDelayMs = 2000;

  /**
   * A check that got no answer (DNS, unreachable, no response) may have hit a blip in the worker's own network,
   * so run it once more before recording the target down. Only fast failures (DNS, unreachable) are retried, so the
   * pair stays well inside the cycle deadline. The retry is used only if it is up; otherwise the first result (and
   * its error text) is kept.
   *
   * Both attempts share one absolute deadline of `budgetSeconds` (the check's timeout, which the app's cycle
   * deadline is sized from, so the check never outlasts it). The retry runs with only what is left after the
   * pause, and is skipped when that is under MIN_RETRY_MS: a connect cannot finish in less, so it would only delay
   * the result. Ping tries two ports, each with that timeout, so a ping can still take up to about twice the budget;
   * the cycle deadline (grace + 2 × timeout) covers that.
   */
  private async retryOnNetworkError<
    T extends { isUp: boolean; networkError?: boolean },
  >(
    check: (timeoutSeconds?: number) => Promise<T>,
    budgetSeconds: number,
  ): Promise<T> {
    const deadline = Date.now() + budgetSeconds * 1000;
    const first = await check();
    if (!first.networkError) return first;
    if (deadline - Date.now() - this.networkRetryDelayMs < MIN_RETRY_MS)
      return first;
    await new Promise((resolve) =>
      setTimeout(resolve, this.networkRetryDelayMs),
    );
    const remainingMs = deadline - Date.now();
    if (remainingMs < MIN_RETRY_MS) return first;
    try {
      const retry = await check(remainingMs / 1000);
      return retry.isUp ? retry : first;
    } catch (error) {
      // A retry the worker could not run leaves the first attempt's answer.
      if (error instanceof CheckInterruptedError) return first;
      throw error;
    }
  }

  /** The config with the retry's remaining time as its timeout; unchanged for the first attempt. */
  private withTimeout(
    config: MonitorConfig | undefined,
    timeoutSeconds?: number,
  ): MonitorConfig | undefined {
    return timeoutSeconds === undefined
      ? config
      : { ...config, timeoutSeconds };
  }

  private async executeHttpRequest(
    target: string,
    config?: MonitorConfig,
    monitorId?: string,
  ): Promise<{
    status: MonitorResultStatus;
    details: MonitorResultDetails;
    responseTimeMs?: number;
    isUp: boolean;
    /** No answer from the target (DNS, unreachable, no response): may be the worker's own network. */
    networkError?: boolean;
  }> {
    const operationId = `http_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
    const errorContext: ErrorContext = {
      monitorType: 'http_request',
      target: target,
      correlationId: operationId,
    };

    try {
      // 🔴 CRITICAL: Enhanced validation with security config
      const securityConfig: SecurityConfig = {
        allowInternalTargets: allowInternalMonitorTargets(),
        maxStringLength: 2048,
        allowedProtocols: ['http:', 'https:'],
      };

      const urlValidation =
        this.enhancedValidationService.validateAndSanitizeUrl(
          target,
          securityConfig,
        );
      if (!urlValidation.valid) {
        const error = this.errorHandler.createValidationError(
          urlValidation.error || 'Invalid target URL',
          { target, validation: urlValidation },
          errorContext,
        );

        return {
          status: 'error',
          details: {
            errorMessage: error.actionable.userMessage,
            errorType: 'validation_error',
            correlationId: error.correlationId,
          },
          isUp: false,
        };
      }

      const sanitizedTarget = urlValidation.sanitized || target;

      // 🔴 CRITICAL: Validate configuration
      if (config) {
        const configValidation =
          this.enhancedValidationService.validateConfiguration(config);
        if (!configValidation.valid) {
          const error = this.errorHandler.createValidationError(
            configValidation.error || 'Invalid monitor configuration',
            { config, validation: configValidation },
            errorContext,
          );

          return {
            status: 'error',
            details: {
              // The reason names the field (e.g. an oversized header), never its value.
              errorMessage: configValidation.error
                ? `Invalid monitor configuration: ${configValidation.error.slice(0, 300)}`
                : error.actionable.userMessage,
              errorType: 'validation_error',
              correlationId: error.correlationId,
            },
            isUp: false,
          };
        }
      }

      // 🟡 Execute with resource management
      return await this.resourceManager.executeWithResourceLimits(
        operationId,
        async () =>
          config?.aiEndpoint
            ? executeAiEndpointCheck(sanitizedTarget, config, {
                execute: (cfg) => firstValueFrom(this.httpService.request(cfg)),
                resolveSecret: (key) =>
                  resolveMonitorSecret(this.dbService.db, monitorId ?? '', key),
              })
            : this.performHttpRequest(
                sanitizedTarget,
                config,
                errorContext,
                monitorId,
              ),
        {
          // The check enforces its own limit; the grace lets it report "timeout", not a system error.
          timeoutMs:
            checkTimeoutSeconds(
              config?.timeoutSeconds,
              config?.aiEndpoint
                ? AI_ENDPOINT_DEFAULT_TIMEOUT_SECONDS
                : TIMEOUTS_SECONDS.HTTP_REQUEST_DEFAULT,
            ) *
              1000 +
            5000,
          maxMemoryMB: MEMORY_LIMITS.MAX_MEMORY_PER_REQUEST_MB,
        },
      );
    } catch (error) {
      if (error instanceof CheckInterruptedError) throw error;
      const standardError = this.errorHandler.mapError(error, errorContext);

      return {
        status: 'error',
        details: {
          errorMessage: standardError.actionable.userMessage,
          errorType: 'system_error',
          correlationId: standardError.correlationId,
        },
        isUp: false,
      };
    }
  }

  private async performHttpRequest(
    target: string,
    config?: MonitorConfig,
    _errorContext?: ErrorContext,
    monitorId?: string,
  ): Promise<{
    status: MonitorResultStatus;
    details: MonitorResultDetails;
    responseTimeMs?: number;
    isUp: boolean;
    /** No answer from the target (DNS, unreachable, no response): may be the worker's own network. */
    networkError?: boolean;
  }> {
    // 🔴 CRITICAL: Secure logging - mask sensitive data
    const logConfig = this.credentialSecurityService.maskCredentials({
      target,
      method: config?.method || 'GET',
      hasAuth: !!config?.auth,
      hasHeaders: !!config?.headers,
    });

    this.logger.debug('HTTP Request execution starting:', logConfig);

    let responseTimeMs: number | undefined;
    let details: MonitorResultDetails = {};
    let status: MonitorResultStatus = 'error';
    let isUp = false;
    // A target may echo the credential back; scrub the project secret from stored text.
    let resolvedSecretForms: string[] = [];
    let networkError = false;
    // A redirect hop already answered: the request may have been processed, so it must not be replayed.
    let answeredHops = 0;

    const timeout = config?.timeoutSeconds
      ? checkTimeoutSeconds(
          config.timeoutSeconds,
          TIMEOUTS_SECONDS.HTTP_REQUEST_DEFAULT,
        ) * 1000
      : TIMEOUTS.HTTP_REQUEST_DEFAULT_MS;
    const httpMethod = (config?.method || 'GET').toUpperCase() as Method;
    // Rows saved before the app checked types can hold a number here, or a text flag below; still evaluate them.
    const keyword = String(config?.keywordInBody ?? '');

    // Use high-resolution timer for more accurate timing
    const startTime = process.hrtime.bigint();

    // 🟡 Get connection pool for better resource management
    const url = new URL(target);
    const connectionPool = this.resourceManager.getConnectionPool(
      url.hostname,
      parseInt(url.port) || (url.protocol === 'https:' ? 443 : 80),
      url.protocol as 'http:' | 'https:',
    );

    // The worker's own heap or connection limit says nothing about the target.
    let connection: ReturnType<ResourceManagerService['acquireConnection']>;
    try {
      connection = this.resourceManager.acquireConnection(connectionPool.id);
    } catch (error) {
      this.logger.warn(
        `[${monitorId}] Check not run: ${getErrorMessage(error)}`,
      );
      throw new CheckInterruptedError(
        'The check did not run because the monitoring worker was busy',
      );
    }

    try {
      // Build request configuration
      const requestConfig: AxiosRequestConfig = {
        method: httpMethod,
        url: target,
        timeout,
        // Default headers with security considerations
        headers: {
          'User-Agent': 'Supercheck-Monitor/1.0',
          Accept: 'application/json, text/plain, */*',
          'Accept-Encoding': 'gzip, deflate',
          Connection: 'keep-alive',
          ...config?.headers,
        },
        // Enable automatic decompression for proper response parsing
        decompress: true,
        // Raw bytes: the charset is known only from the response headers (see decodeBody)
        responseType: 'arraybuffer',
        // Accept all status codes, we'll handle validation
        validateStatus: () => true,
        // Limit response size for memory management
        maxContentLength:
          this.resourceManager.getResourceStats().limits.maxResponseSizeMB *
          1024 *
          1024,
        maxBodyLength:
          this.resourceManager.getResourceStats().limits.maxResponseSizeMB *
          1024 *
          1024,
      };

      // A project secret supplies the bearer token or basic password; never logged.
      let auth = config?.auth;
      if (auth?.secretKey && auth.type !== 'none') {
        if (!secretTransportAllowed(target)) {
          return {
            status: 'error',
            details: { errorMessage: SECRET_OVER_HTTP_MESSAGE },
            isUp: false,
          };
        }
        const secret = await resolveMonitorSecret(
          this.dbService.db,
          monitorId ?? '',
          auth.secretKey,
        );
        if (!secret.ok) {
          return {
            status: 'error',
            details: { errorMessage: secret.message },
            isUp: false,
          };
        }
        resolvedSecretForms = secretEchoForms(
          secret.value,
          auth.type === 'basic' ? (auth.username ?? '') : undefined,
        );
        auth =
          auth.type === 'basic'
            ? { ...auth, password: secret.value }
            : { ...auth, token: secret.value };
      }

      // 🔴 CRITICAL: Secure authentication handling
      if (auth && auth.type !== 'none') {
        // Create credential object for secure handling
        const credentialData: CredentialData = {
          type: auth.type,
          username: auth.username,
          password: auth.password,
          token: auth.token,
        };

        // Validate credential strength
        const credentialValidation =
          this.credentialSecurityService.validateCredentialStrength(
            credentialData,
          );
        if (!credentialValidation.valid) {
          this.logger.warn(
            'Weak credential detected for HTTP request:',
            credentialValidation.warnings,
          );
        }

        if (auth.type === 'basic' && auth.username && auth.password != null) {
          requestConfig.auth = {
            username: auth.username,
            password: auth.password,
          };

          // Secure logging
          this.logger.debug(
            `Using Basic authentication for user: ${String(this.credentialSecurityService.maskCredentials(auth.username))}`,
          );
        } else if (auth.type === 'bearer' && auth.token) {
          (requestConfig.headers as Record<string, string>)['Authorization'] =
            `Bearer ${auth.token}`;

          // Secure logging
          this.logger.debug('Using Bearer authentication');
        } else {
          this.logger.warn(
            `Invalid auth configuration: type=${auth.type}, has credentials=${!!(auth.username || auth.token)}`,
          );
        }
      }

      // Handle request body for methods that support it
      if (
        ['POST', 'PUT', 'PATCH', 'DELETE'].includes(httpMethod) &&
        config?.body
      ) {
        // Helper function to check if header exists (case-insensitive)
        const getHeaderValue = (headerName: string): string | undefined => {
          const lowerHeaderName = headerName.toLowerCase();
          const headers = requestConfig.headers as Record<string, string>;
          for (const [key, value] of Object.entries(headers)) {
            if (key.toLowerCase() === lowerHeaderName) {
              return value;
            }
          }
          return undefined;
        };

        // Set content type if not already set
        const existingContentType = getHeaderValue('Content-Type');
        if (!existingContentType) {
          // Try to detect content type
          try {
            JSON.parse(config.body);
            (requestConfig.headers as Record<string, string>)['Content-Type'] =
              'application/json';
          } catch {
            (requestConfig.headers as Record<string, string>)['Content-Type'] =
              'text/plain';
          }
        }

        requestConfig.data = config.body;
        // Axios trims or quotes a string sent as JSON; the body must arrive exactly as typed.
        if (typeof config.body === 'string') {
          requestConfig.transformRequest = (data: unknown) => data;
        }
      }

      // Execute request with connection tracking
      const response = await requestPinnedMonitorTarget(
        requestConfig,
        {
          allowInternalTargets: allowInternalMonitorTargets(),
          maxRedirects: SECURITY.MAX_REDIRECTS,
          // A monitor that expects the redirect itself; one that also accepts a 2xx checks the destination.
          isFinalRedirect: () => expectsRedirect(config?.expectedStatusCodes),
        },
        async (validatedConfig) => {
          const hop = await firstValueFrom(
            this.httpService.request(validatedConfig),
          );
          answeredHops += 1;
          return hop;
        },
      );

      // Calculate response time in milliseconds with high precision
      const endTime = process.hrtime.bigint();
      responseTimeMs = Math.round(Number(endTime - startTime) / 1000000);

      // Track connection usage
      connection.trackRequest(responseTimeMs);

      // 🔴 CRITICAL: Sanitize response data before processing
      const responseBody = serializeResponseData(
        response.data,
        response.headers?.['content-type'],
      );
      const _sanitizedResponseData =
        this.credentialSecurityService.maskCredentials(
          responseBody.substring(
            0,
            MEMORY_LIMITS.MAX_SANITIZED_RESPONSE_LENGTH,
          ),
        );

      details = {
        statusCode: response.status,
        statusText: response.statusText,
        // Session material (Set-Cookie, tokens) must not be persisted or shown to viewers
        responseHeaders: sanitizeResponseHeaders(response.headers),
        responseSize: Buffer.isBuffer(response.data)
          ? response.data.length
          : Buffer.byteLength(responseBody),
      };

      if (isExpectedStatus(response.status, config?.expectedStatusCodes)) {
        status = 'up';
        isUp = true;

        if (keyword) {
          // Perform case-insensitive keyword matching for better reliability
          const shouldBePresent =
            String(config?.keywordInBodyShouldBePresent) !== 'false';
          // Keyword matching uses the full body; only the stored snippet is sanitized
          const keywordFound = responseBody
            .toLowerCase()
            .includes(keyword.toLowerCase());

          // Store sanitized response for debugging. A redirect's page repeats its address, which can hold a sign-in code.
          const isRedirect = response.status >= 300 && response.status < 400;
          if (!isRedirect) {
            details.responseBodySnippet = sanitizeResponseBody(
              responseBody,
              MEMORY_LIMITS.RESPONSE_BODY_SNIPPET_LENGTH,
            );
          }
          const shown = isRedirect
            ? ''
            : ` Response: ${details.responseBodySnippet}`;

          this.logger.debug(
            `Keyword search: looking for '${keyword}' in response body (${responseBody.length} chars): found=${keywordFound}`,
          );

          if (shouldBePresent && !keywordFound) {
            status = 'down';
            isUp = false;
            details.errorMessage = `Keyword '${keyword}' not found in response body.${shown}`;
          } else if (!shouldBePresent && keywordFound) {
            status = 'down';
            isUp = false;
            details.errorMessage = `Keyword '${keyword}' was found in response but should be absent.${shown}`;
          }
        }
      } else {
        status = 'down';
        isUp = false;
        details.errorMessage = `Received status code: ${response.status}, expected: ${config?.expectedStatusCodes || '200-299'}`;
      }
    } catch (error) {
      // Calculate response time even for errors to track timeout scenarios
      const errorTime = process.hrtime.bigint();
      responseTimeMs = Math.round(Number(errorTime - startTime) / 1000000);

      if (error instanceof AxiosError) {
        // Build detailed error message for better debugging
        const errorParts: string[] = [];
        if (error.code) errorParts.push(`Code: ${error.code}`);
        if (error.message && error.message !== 'Error')
          errorParts.push(error.message);
        if (
          error.cause instanceof Error &&
          error.cause.message !== error.message
        ) {
          errorParts.push(`Cause: ${error.cause.message}`);
        }
        const detailedError =
          errorParts.length > 0
            ? errorParts
                .join(' - ')
                // Node's advice to whoever runs the process means nothing to the monitor's owner.
                .replace(
                  /; if the root CA is installed locally, [^-]*--use-system-ca/g,
                  '',
                )
            : 'Unknown network error';

        this.logger.warn(
          `HTTP Request to ${redactTargetUrl(target)} failed: ${detailedError}`,
        );
        // Persisted and shown in alerts: a URL echoed by the error must not leak query secrets.
        details.errorMessage = redactUrlsInText(detailedError);
        if (error.response) {
          details.statusCode = error.response.status;
          details.statusText = error.response.statusText;
        }

        if (
          error.code === 'ECONNABORTED' ||
          // The wall-clock AbortSignal.timeout set by requestPinnedMonitorTarget.
          error.code === 'ERR_CANCELED' ||
          isTimeoutError(error)
        ) {
          status = 'timeout';
          isUp = false;
          // Axios words its own time limit as "canceled" (the wall-clock abort) or "timeout of 5000ms exceeded".
          if (
            error.code === 'ERR_CANCELED' ||
            /^timeout of \d+ms exceeded$/.test(error.message)
          ) {
            const seconds = timeout / 1000;
            details.errorMessage = `Request timed out after ${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
          }
          // Keep the actual measured time, don't override with timeout value
          // responseTimeMs already calculated above from startTime
        } else if (
          error.code === AxiosError.ERR_BAD_RESPONSE &&
          /maxContentLength/.test(error.message)
        ) {
          // Axios aborts the download, so the status line is only on the underlying request.
          const received = (
            error.request as { res?: { statusCode?: number } } | undefined
          )?.res?.statusCode;
          const limitMb =
            this.resourceManager.getResourceStats().limits.maxResponseSizeMB;
          details.errorMessage = `Response too large: the body exceeded the ${limitMb} MB limit`;
          details.responseTooLarge = true;
          if (received !== undefined) details.statusCode = received;
          if (received === undefined || keyword) {
            // Without a status or the full body the check cannot be judged either way.
            status = 'error';
          } else if (
            received >= 300 &&
            received < 400 &&
            !expectsRedirect(config?.expectedStatusCodes)
          ) {
            // A redirect with an oversized body is not followed, so the destination was never checked.
            status = 'error';
            details.errorMessage = `Response too large to verify the redirect (status ${received})`;
          } else if (isExpectedStatus(received, config?.expectedStatusCodes)) {
            status = 'up';
            isUp = true;
          } else {
            status = 'down';
            details.errorMessage += `. Received status code: ${received}, expected: ${config?.expectedStatusCodes || '200-299'}`;
          }
        } else {
          // Check if the received status is unexpected, even on an AxiosError path
          if (
            error.response &&
            !isExpectedStatus(
              error.response.status,
              config?.expectedStatusCodes,
            )
          ) {
            status = 'down';
            details.errorMessage = details.errorMessage
              ? `${details.errorMessage}. `
              : '';
            details.errorMessage += `Received status code: ${error.response.status}, expected: ${config?.expectedStatusCodes || '200-299'}`;
          } else if (!error.response) {
            // Network error, no response from server
            status = 'down';
            // A refusal, reset or TLS error is the target answering; only DNS or an unreachable route may be the worker's.
            networkError = answeredHops === 0 && isWorkerNetworkFailure(error);
          }
          isUp = false;
        }
      } else if (isTimeoutError(error)) {
        details.errorMessage = redactUrlsInText(getErrorMessage(error));
        status = 'timeout';
        isUp = false;
      } else if (isDnsError(error)) {
        details.errorMessage = `DNS lookup failed: could not resolve the host (${networkErrorCodes(error)[0]})`;
        status = 'down';
        isUp = false;
        networkError = answeredHops === 0;
      } else if (error instanceof MonitorRedirectError) {
        details.errorMessage = error.message;
        status = 'down';
        isUp = false;
      } else {
        this.logger.error(
          `Unexpected error during HTTP Request to ${redactTargetUrl(target)}: ${getErrorMessage(error)}`,
          error instanceof Error ? error.stack : undefined,
        );
        details.errorMessage =
          redactUrlsInText(getErrorMessage(error)) ||
          'An unexpected error occurred';
        status = 'error';
        isUp = false;
        // Keep the actual measured time for unexpected errors
        // responseTimeMs already calculated above from startTime
      }
    } finally {
      // 🔴 CRITICAL: Always release the connection to prevent connection leaks
      this.resourceManager.releaseConnection(connectionPool.id, connection);
    }

    this.logger.debug(
      `HTTP Request completed: ${redactTargetUrl(target)}, Status: ${status}, Response Time: ${responseTimeMs}ms`,
    );
    if (resolvedSecretForms.length)
      details = scrubSecrets(details, resolvedSecretForms);
    if (details.responseHeaders)
      details.responseHeaders = limitResponseHeaders(details.responseHeaders);
    return { status, details, responseTimeMs, isUp, networkError };
  }

  private async executePingHost(
    target: string,
    config?: MonitorConfig,
  ): Promise<{
    status: MonitorResultStatus;
    details: MonitorResultDetails;
    responseTimeMs?: number;
    isUp: boolean;
    /** Neither port answered and both failures are DNS or unreachable: may be the worker's own network. */
    networkError?: boolean;
  }> {
    // Validate target to prevent command injection
    const validation = validatePingTarget(target);
    if (!validation.valid) {
      return {
        status: 'error',
        details: {
          errorMessage: validation.error,
          errorType: 'validation_error',
        },
        isUp: false,
      };
    }

    const timeout =
      checkTimeoutSeconds(
        config?.timeoutSeconds,
        TIMEOUTS_SECONDS.PING_HOST_DEFAULT,
      ) * 1000;
    this.logger.debug(`Ping Host: ${target}, Timeout: ${timeout}ms`);

    const startTime = process.hrtime.bigint();
    let status: MonitorResultStatus = 'error';
    let details: MonitorResultDetails = {};
    let isUp = false;
    let responseTimeMs: number | undefined;
    let networkError = false;

    try {
      // Use TCP connectivity check instead of system ping command
      // This avoids EPERM errors from spawning the ping binary without CAP_NET_RAW
      // We'll attempt to connect to common ports (443 first, then 80)
      const { createConnection } = await import('net');

      const tcpPorts = [443, 80];
      let answeredPort: number | undefined;
      let refused = false;
      let answerMs: number | undefined;
      let lastError: Error | null = null;
      const portErrors: unknown[] = [];

      // Resolved once, within the check timeout: a second lookup per port would stack that wait again.
      // A lookup failure still reports the host as down.
      let lookup: Awaited<ReturnType<typeof vettedLookup>> | undefined;
      try {
        lookup = await vettedLookup(
          target,
          allowInternalMonitorTargets(),
          timeout,
        );
      } catch (lookupError) {
        lastError = lookupError as Error;
      }

      for (const port of lookup ? tcpPorts : []) {
        // Timed per attempt: a 443 timeout must not inflate the latency of the 80 attempt that answers.
        const attemptStart = process.hrtime.bigint();
        try {
          await new Promise<void>((resolve, reject) => {
            const socket = createConnection({
              host: target,
              lookup,
              autoSelectFamily: true,
              autoSelectFamilyAttemptTimeout: connectAttemptMs(timeout),
              port: port,
              timeout: timeout,
            });

            const timeoutHandle = setTimeout(() => {
              socket.destroy();
              reject(new Error(`Connection timeout on port ${port}`));
            }, timeout);

            socket.on('connect', () => {
              clearTimeout(timeoutHandle);
              socket.destroy();
              resolve();
            });

            socket.on('error', (error) => {
              clearTimeout(timeoutHandle);
              reject(error);
            });
          });
          answeredPort = port;
        } catch (portError) {
          lastError = portError as Error;
          portErrors.push(portError);
          // A refusal (RST) comes from the host itself, so the host is alive even though the port is closed.
          // Any refusing address proves the host is up, even if another family is unreachable.
          if (networkErrorCodes(portError).includes('ECONNREFUSED')) {
            answeredPort = port;
            refused = true;
          }
        }
        if (answeredPort !== undefined) {
          answerMs = Math.round(
            Number(process.hrtime.bigint() - attemptStart) / 1000000,
          );
          break;
        }
      }

      const endTime = process.hrtime.bigint();
      responseTimeMs =
        answerMs ?? Math.round(Number(endTime - startTime) / 1000000);

      if (answeredPort !== undefined) {
        status = 'up';
        isUp = true;
        details = {
          responseTimeMs: responseTimeMs,
          connectionMethod: 'tcp',
          port: answeredPort,
          message: refused
            ? `Host is reachable: it refused the TCP connection on port ${answeredPort}, so it is alive but nothing listens there`
            : `Host is reachable via TCP on port ${answeredPort}`,
        };
      } else {
        status = 'down';
        isUp = false;
        // Neither port answered and both failures are DNS or unreachable: may be the worker's own network.
        networkError = lookup
          ? portErrors.length === tcpPorts.length &&
            portErrors.every((e) => isWorkerNetworkFailure(e))
          : isWorkerNetworkFailure(lastError);
        details = {
          errorMessage: lastError
            ? `Host unreachable: ${getErrorMessage(lastError)}`
            : 'Host unreachable on common ports (443, 80)',
          connectionMethod: 'tcp',
          responseTimeMs,
        };
      }
    } catch (error) {
      const errorTime = process.hrtime.bigint();
      responseTimeMs = Math.round(Number(errorTime - startTime) / 1000000);

      this.logger.warn(`Ping to ${target} failed: ${getErrorMessage(error)}`);

      if (isTimeoutError(error)) {
        status = 'timeout';
        details.errorMessage = `Host unreachable - timeout after ${timeout}ms`;
      } else {
        status = 'error';
        details.errorMessage = getErrorMessage(error);
      }

      isUp = false;
      details.responseTimeMs = responseTimeMs;
    }

    this.logger.debug(
      `Ping completed: ${target}, Status: ${status}, Response Time: ${responseTimeMs}ms`,
    );
    return { status, details, responseTimeMs, isUp, networkError };
  }

  /** Is the host alive? A connect or a refusal on 443 or 80 says yes; both ports are tried in parallel. */
  private async probeHostAlive(
    target: string,
    lookup: LookupFunction,
    budgetMs: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { createConnection } = await import('net');
    const attempts = [443, 80].map(
      (port) =>
        new Promise<boolean>((resolve) => {
          const socket = createConnection({
            host: target,
            lookup,
            autoSelectFamily: true,
            autoSelectFamilyAttemptTimeout: connectAttemptMs(budgetMs),
            port,
          });
          const timer = setTimeout(() => {
            socket.destroy();
            resolve(false);
          }, budgetMs);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              socket.destroy();
              resolve(false);
            },
            { once: true },
          );
          socket.on('connect', () => {
            clearTimeout(timer);
            socket.destroy();
            resolve(true);
          });
          socket.on('error', (error) => {
            clearTimeout(timer);
            resolve(networkErrorCodes(error).includes('ECONNREFUSED'));
          });
        }),
    );
    return (await Promise.all(attempts)).some(Boolean);
  }

  private async executePortCheck(
    target: string,
    config?: MonitorConfig,
  ): Promise<{
    status: MonitorResultStatus;
    details: MonitorResultDetails;
    responseTimeMs?: number;
    isUp: boolean;
    /** No answer from the target (DNS, unreachable, no response): may be the worker's own network. */
    networkError?: boolean;
  }> {
    const port = config?.port;
    const protocol = (config?.protocol || 'tcp').toLowerCase();
    const expectClosed = String(config?.expectClosed) === 'true'; // When true, success = port is closed (older rows can hold the text)
    const timeout =
      checkTimeoutSeconds(
        config?.timeoutSeconds,
        TIMEOUTS_SECONDS.PORT_CHECK_DEFAULT,
      ) * 1000;

    if (!port) {
      return {
        status: 'error',
        isUp: false,
        details: { errorMessage: 'Port not provided for port_check' },
      };
    }

    // Validate target, port, and protocol
    const validation = validatePortCheckTarget(target, port, protocol);
    if (!validation.valid) {
      return {
        status: 'error',
        details: {
          errorMessage: validation.error,
          errorType: 'validation_error',
        },
        isUp: false,
      };
    }

    this.logger.debug(
      `Port Check: ${target}, Port: ${port}, Protocol: ${protocol}, ExpectClosed: ${expectClosed}, Timeout: ${timeout}ms`,
    );

    const startTime = process.hrtime.bigint();
    let status: MonitorResultStatus = 'error';
    let details: MonitorResultDetails = {};
    let isUp = false;
    let responseTimeMs: number | undefined;
    let networkError = false;

    // With expectClosed the liveness probe runs alongside the connect and shares its timeout.
    let aliveProbe: Promise<boolean> | undefined;
    const probeAbort = new AbortController();
    try {
      const allowInternal = allowInternalMonitorTargets();
      if (protocol === 'tcp') {
        const lookup = await vettedLookup(target, allowInternal, timeout);
        if (expectClosed) {
          aliveProbe = this.probeHostAlive(
            target,
            lookup,
            timeout,
            probeAbort.signal,
          ).catch(() => false);
        }
        // TCP port check using net module
        const net = await import('net');

        await new Promise<void>((resolve, reject) => {
          const socket = new net.Socket();

          const timeoutHandle = setTimeout(() => {
            socket.destroy();
            reject(new Error(`Connection timeout after ${timeout}ms`));
          }, timeout);

          socket.connect(
            {
              port,
              host: target,
              lookup,
              autoSelectFamily: true,
              autoSelectFamilyAttemptTimeout: connectAttemptMs(timeout),
            },
            () => {
              clearTimeout(timeoutHandle);
              socket.destroy();
              resolve();
            },
          );

          socket.on('error', (error) => {
            clearTimeout(timeoutHandle);
            socket.destroy();
            reject(error);
          });
        });

        // If we reach here, connection was successful (port is open)
        const endTime = process.hrtime.bigint();
        responseTimeMs = Math.round(Number(endTime - startTime) / 1000000);

        if (expectClosed) {
          // Port was expected to be closed, but it's open - this is a failure
          status = 'down';
          isUp = false;
          details = {
            port,
            protocol,
            connectionSuccessful: true,
            responseTimeMs,
            expectClosed: true,
            errorMessage: 'Port is open but was expected to be closed',
          };
        } else {
          // Normal behavior - open port is success
          status = 'up';
          isUp = true;
          details = {
            port,
            protocol,
            connectionSuccessful: true,
            responseTimeMs,
          };
        }
      } else if (protocol === 'udp') {
        const dgram = await import('dgram');
        // UDP has no handshake, so there is no fallback: probe the first vetted address.
        const resolved = await resolvePublicAddress(
          target,
          allowInternal,
          timeout,
        );
        const socketType = resolved.family === 6 ? 'udp6' : 'udp4';
        // The kernel reports an ICMP port-unreachable only on a connected socket, as ECONNREFUSED on
        // the next socket call. It arrives within a round trip, so silence is not worth the full timeout.
        const waitMs = Math.min(timeout, UDP_SILENCE_WAIT_MS);
        const reply = await new Promise<'answered' | 'silent'>(
          (resolve, reject) => {
            const client = dgram.createSocket(socketType);
            let done = false;
            const finish = (error?: Error, outcome?: 'answered' | 'silent') => {
              if (done) return;
              done = true;
              clearTimeout(timeoutHandle);
              client.close(() => (error ? reject(error) : resolve(outcome!)));
            };
            const timeoutHandle = setTimeout(
              () => finish(undefined, 'silent'),
              waitMs,
            );
            client.on('error', (error) => finish(error));
            client.on('message', () => finish(undefined, 'answered'));
            // connect() reports failure through 'error'; send only on an established association.
            client.once('connect', () => {
              if (done) return;
              client.send(Buffer.from('ping'), (error) => {
                if (error) finish(error);
              });
            });
            try {
              client.connect(port, resolved.address);
            } catch (error) {
              finish(error as Error);
            }
          },
        );

        const endTime = process.hrtime.bigint();
        responseTimeMs = Math.round(Number(endTime - startTime) / 1000000);
        const verdict =
          reply === 'answered'
            ? 'Port is open (the service replied)'
            : 'Port is open or filtered (no reply and no ICMP port-unreachable)';
        const note =
          reply === 'answered'
            ? undefined
            : 'open|filtered: UDP services often stay silent, and a firewall that drops packets looks the same. Only an ICMP port-unreachable proves a port closed.';

        if (expectClosed) {
          status = 'down';
          isUp = false;
          details = {
            port,
            protocol,
            packetSent: true,
            responseTimeMs,
            expectClosed: true,
            errorMessage: `${verdict} but was expected to be closed`,
            ...(note && { note }),
          };
        } else {
          status = 'up';
          isUp = true;
          details = {
            port,
            protocol,
            packetSent: true,
            responseTimeMs,
            message: verdict,
            ...(note && { note }),
          };
        }
      }
    } catch (error) {
      const endTime = process.hrtime.bigint();
      responseTimeMs = Math.round(Number(endTime - startTime) / 1000000);

      this.logger.warn(
        `Port Check to ${target}:${port} (${protocol}) failed: ${getErrorMessage(error)}`,
      );

      // A multi-address connect failure is an AggregateError with an empty message; the code may sit on an inner error.
      // Every address must agree: one refusing and another unreachable is not a closed port.
      const inner = (error as { errors?: NodeJS.ErrnoException[] }).errors;
      const innerCodes = new Set((inner ?? []).map((e) => e.code));
      // Node copies the first attempt's code onto the AggregateError, so the inner codes decide when present.
      const errorCode: string | undefined = inner?.length
        ? innerCodes.size === 1
          ? [...innerCodes][0]
          : undefined
        : (error as NodeJS.ErrnoException).code;
      const codes = networkErrorCodes(error);

      // Addresses disagree (some timed out, others refused or unreachable): no address accepted, judged like a timeout.
      const noAddressAccepted =
        !errorCode &&
        codes.includes('ETIMEDOUT') &&
        codes.every((code) => NO_CONNECT_CODES.has(code));
      if (isTimeoutError(error) || noAddressAccepted) {
        // A filtered port drops the SYN, but so does a powered-off host: only pass if the host answers elsewhere.
        // An address that refused already proves the host is up.
        const hostAlive =
          codes.includes('ECONNREFUSED') ||
          (aliveProbe ? await aliveProbe : false);
        responseTimeMs = Math.round(
          Number(process.hrtime.bigint() - startTime) / 1000000,
        );
        if (expectClosed && hostAlive) {
          status = 'up';
          isUp = true;
          details.filtered = true;
          details.expectClosed = true;
          details.note =
            'No response before the timeout: the port is filtered, which counts as closed';
        } else if (expectClosed) {
          status = 'down';
          isUp = false;
          details.errorMessage =
            'Host unreachable: the port did not answer and the host did not respond on ports 443 or 80';
        } else if (noAddressAccepted) {
          status = 'down';
          details.errorMessage = `No address accepted the connection (${[...new Set(codes)].join(', ')})`;
          isUp = false;
        } else {
          status = 'timeout';
          details.errorMessage = `Connection timeout after ${timeout}ms`;
          isUp = false;
        }
      } else if (errorCode === 'ECONNREFUSED') {
        if (expectClosed) {
          // Port is closed as expected - this is SUCCESS!
          status = 'up';
          isUp = true;
          details.connectionRefused = true;
          details.expectClosed = true;
          // Clear error message since this is expected behavior
          delete details.errorMessage;
        } else {
          // Normal behavior - connection refused is failure
          status = 'down';
          isUp = false;
          details.errorMessage =
            'Connection refused - port is closed or service not running';
        }
      } else if (isDnsError(error)) {
        status = 'down';
        details.errorMessage = `DNS lookup failed: could not resolve the host (${networkErrorCodes(error)[0]})`;
        isUp = false;
        networkError = true;
      } else if (errorCode === 'ENETUNREACH') {
        status = 'down';
        details.errorMessage = 'Network unreachable';
        isUp = false;
        networkError = true;
      } else if (
        errorCode === 'EHOSTUNREACH' ||
        isWorkerNetworkFailure(error)
      ) {
        // Addresses that disagree only between host and network unreachable are reported as host unreachable.
        status = 'down';
        details.errorMessage = 'Host unreachable';
        isUp = false;
        networkError = true;
      } else {
        status = 'error';
        // Never leave the message empty: an error result with no text is undiagnosable.
        details.errorMessage =
          getErrorMessage(error) || errorCode || 'Port check failed';
        isUp = false;
      }

      // Only set isUp = false if not already set by expectClosed logic above
      // (this line is moved inside each branch now)
      details.port = port;
      details.protocol = protocol;
      details.responseTimeMs = responseTimeMs;
    } finally {
      probeAbort.abort();
    }
    this.logger.debug(
      `Port Check completed: ${target}:${port} (${protocol}), Status: ${status}, Response Time: ${responseTimeMs}ms`,
    );
    return { status, details, responseTimeMs, isUp, networkError };
  }

  private async executeSslCheck(
    target: string,
    config?: MonitorConfig,
  ): Promise<{
    status: MonitorResultStatus;
    details: MonitorResultDetails;
    responseTimeMs?: number;
    isUp: boolean;
  }> {
    const timeout =
      checkTimeoutSeconds(
        config?.timeoutSeconds,
        TIMEOUTS_SECONDS.SSL_CHECK_DEFAULT,
      ) * 1000;
    const daysUntilExpirationWarning =
      config?.sslDaysUntilExpirationWarning ??
      SECURITY.SSL_DEFAULT_WARNING_DAYS;

    this.logger.debug(
      `SSL Check: ${redactTargetUrl(target)}, Timeout: ${timeout}ms, Warning threshold: ${daysUntilExpirationWarning} days`,
    );

    const startTime = process.hrtime.bigint();
    let status: MonitorResultStatus = 'error';
    let details: MonitorResultDetails = {};
    let isUp = false;
    let responseTimeMs: number | undefined;

    try {
      const tls = await import('tls');
      const { URL } = await import('url');

      // Parse target to extract hostname and port
      let hostname = target;
      let port = 443; // Default HTTPS port

      try {
        // Try to parse as URL first
        const url = new URL(
          /^https?:\/\//i.test(target) ? target : `https://${target}`,
        );
        hostname = url.hostname;
        port = parseInt(url.port) || 443;
      } catch {
        // If URL parsing fails, treat as hostname:port format
        const parts = target.split(':');
        hostname = parts[0];
        if (parts[1]) {
          port = parseInt(parts[1]);
        }
      }

      // An IPv6 literal arrives bracketed from the URL parser; dialling and lookups need the bare address.
      hostname = hostname.replace(/^\[|\]$/g, '');
      // Dial only vetted addresses: a second lookup could rebind to a private host.
      const lookup = await vettedLookup(
        hostname,
        allowInternalMonitorTargets(),
        timeout,
      );

      const certificateInfo = await new Promise<{
        certificate: tls.DetailedPeerCertificate;
        authorized: boolean;
        authorizationError?: Error;
      }>((resolve, reject) => {
        let isResolved = false;

        const socket = tls.connect(
          {
            host: hostname,
            lookup, // Node's default autoSelectFamily falls back across the vetted addresses
            // Spread: tls passes it to the socket, but @types/node omits it from ConnectionOptions.
            ...{ autoSelectFamilyAttemptTimeout: connectAttemptMs(timeout) },
            port: port,
            rejectUnauthorized: false, // Allow connection to inspect invalid/expired certificates
            // SNI is for names only (RFC 6066): a literal IP sends none.
            ...(isIP(hostname) ? {} : { servername: hostname }),
            secureProtocol: 'TLS_method', // Use modern TLS
            // Don't set socket timeout here to avoid dual timeout issue
          },
          () => {
            if (!isResolved) {
              isResolved = true;
              const cert = socket.getPeerCertificate(true);
              const authorized = socket.authorized;
              const authorizationError = socket.authorizationError;

              clearTimeout(timeoutHandle);
              socket.destroy();
              resolve({
                certificate: cert,
                authorized,
                authorizationError,
              });
            }
          },
        );

        // Single timeout mechanism to avoid conflicts
        const timeoutHandle = setTimeout(() => {
          if (!isResolved) {
            isResolved = true;
            socket.destroy();
            reject(new Error(`SSL connection timeout after ${timeout}ms`));
          }
        }, timeout);

        socket.on('error', (error) => {
          if (!isResolved) {
            isResolved = true;
            clearTimeout(timeoutHandle);
            socket.destroy();
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      });

      const endTime = process.hrtime.bigint();
      responseTimeMs = Math.round(Number(endTime - startTime) / 1000000);

      const cert = certificateInfo.certificate;
      // Node reports a string code (e.g. ERR_TLS_CERT_ALTNAME_INVALID) here, not an Error.
      const rawAuthError = certificateInfo.authorizationError as unknown;
      const authErrorText =
        rawAuthError instanceof Error
          ? rawAuthError.message
          : typeof rawAuthError === 'string' && rawAuthError
            ? rawAuthError
            : undefined;

      if (!cert || !cert.valid_from || !cert.valid_to) {
        status = 'error';
        isUp = false;
        details = {
          errorMessage: 'No valid certificate found',
          responseTimeMs,
        };
      } else {
        const validFrom = new Date(cert.valid_from);
        const validTo = new Date(cert.valid_to);
        const now = new Date();

        // Improved days remaining calculation accounting for timezone and precision
        const msPerDay = 1000 * 60 * 60 * 24;
        const daysRemaining = Math.ceil(
          (validTo.getTime() - now.getTime()) / msPerDay,
        );

        // SSL certificate information (compatible with schema)
        const sslCertificate = {
          valid: certificateInfo.authorized,
          issuer: cert.issuer?.CN || 'Unknown',
          subject: cert.subject?.CN || 'Unknown',
          validFrom: validFrom.toISOString(),
          validTo: validTo.toISOString(),
          daysRemaining: daysRemaining,
          serialNumber: cert.serialNumber,
          fingerprint: cert.fingerprint,
          // Additional info for debugging (as part of details)
          ...(cert.issuerCertificate && { hasIssuerCert: true }),
          ...(cert.subjectaltname && { altNames: cert.subjectaltname }),
          ...(authErrorText && {
            authError: authErrorText,
          }),
        };

        // Determine status based on certificate validity
        if (now < validFrom) {
          status = 'error';
          isUp = false;
          details = {
            errorMessage: 'Certificate is not yet valid',
            sslCertificate,
            responseTimeMs,
          };
        } else if (now > validTo) {
          status = 'down';
          isUp = false;
          details = {
            errorMessage: 'Certificate has expired',
            sslCertificate,
            responseTimeMs,
          };
        } else if (!certificateInfo.authorized) {
          status = 'down';
          isUp = false;
          details = {
            errorMessage:
              (authErrorText === 'ERR_TLS_CERT_ALTNAME_INVALID'
                ? 'Certificate does not match the hostname'
                : authErrorText) ||
              'Certificate trust or hostname verification failed',
            sslCertificate,
            responseTimeMs,
          };
        } else if (daysRemaining <= daysUntilExpirationWarning) {
          status = 'up'; // Still up but warning
          isUp = true;
          details = {
            warningMessage: `Certificate expires in ${daysRemaining} days`,
            sslCertificate,
            responseTimeMs,
          };
        } else {
          status = 'up';
          isUp = true;
          details = {
            sslCertificate,
            responseTimeMs,
          };
        }

        // Add authorization details
        if (!certificateInfo.authorized && authErrorText) {
          details.authorizationError = authErrorText;
        }
      }
    } catch (error) {
      const endTime = process.hrtime.bigint();
      responseTimeMs = Math.round(Number(endTime - startTime) / 1000000);

      this.logger.warn(
        `SSL Check to ${redactTargetUrl(target)} failed: ${getErrorMessage(error)}`,
      );

      // Codes can sit inside an AggregateError (multi-address connect) with an empty message.
      const sslCodes = networkErrorCodes(error);
      if (isTimeoutError(error)) {
        status = 'timeout';
        details.errorMessage = `SSL connection timeout after ${timeout}ms`;
      } else if (sslCodes.includes('ECONNREFUSED')) {
        status = 'down';
        details.errorMessage = 'Connection refused - SSL service not available';
      } else if (
        sslCodes.includes('EHOSTUNREACH') ||
        sslCodes.includes('ENETUNREACH')
      ) {
        status = 'down';
        details.errorMessage = 'Host unreachable';
      } else if (isDnsError(error)) {
        status = 'down';
        details.errorMessage = 'Host not found';
      } else if (getErrorMessage(error).includes('handshake')) {
        status = 'down';
        details.errorMessage =
          'SSL handshake failed - certificate or TLS configuration issue';
      } else if (getErrorMessage(error).includes('alert')) {
        status = 'down';
        details.errorMessage =
          'SSL/TLS protocol error - server rejected connection';
      } else if (
        (error as NodeJS.ErrnoException).code === 'DEPTH_ZERO_SELF_SIGNED_CERT'
      ) {
        status = 'down';
        details.errorMessage = 'Self-signed certificate';
      } else if ((error as NodeJS.ErrnoException).code === 'CERT_HAS_EXPIRED') {
        status = 'down';
        details.errorMessage = 'Certificate has expired';
      } else if (
        (error as NodeJS.ErrnoException).code ===
        'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
      ) {
        status = 'down';
        details.errorMessage = 'Unable to verify certificate signature';
      } else {
        status = 'error';
        details.errorMessage = `SSL check failed: ${getErrorMessage(error)}`;
      }

      isUp = false;
      details.responseTimeMs = responseTimeMs;
    }

    this.logger.debug(
      `SSL Check completed: ${redactTargetUrl(target)}, Status: ${status}, Response Time: ${responseTimeMs}ms`,
    );
    return { status, details, responseTimeMs, isUp };
  }

  private getMonitorById(
    ...args: Parameters<MonitorEvaluator['getMonitorById']>
  ) {
    return this.evaluator.getMonitorById(...args);
  }

  /**
   * Determines if SSL check should be performed based on smart frequency logic
   */
  private async shouldPerformSslCheck(
    monitorId: string,
    config?: any,
    target?: string,
  ): Promise<boolean> {
    try {
      // Get current monitor config from database to check SSL last checked timestamp
      const monitor = await this.dbService.db.query.monitors.findFirst({
        where: eq(schema.monitors.id, monitorId),
      });

      if (!monitor || !monitor.config) {
        return true; // First time check
      }

      const monitorConfig = monitor.config as Record<string, unknown>;
      const sslLastCheckedAt = monitorConfig.sslLastCheckedAt;
      const storedFrequency = Number(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        config?.sslCheckFrequencyHours ??
          monitorConfig.sslCheckFrequencyHours ??
          SECURITY.SSL_CHECK_FREQUENCY_HOURS,
      );
      // Not a number would never be due, and the certificate never checked again.
      const sslCheckFrequencyHours = Number.isFinite(storedFrequency)
        ? storedFrequency
        : SECURITY.SSL_CHECK_FREQUENCY_HOURS;
      const sslDaysUntilExpirationWarning =
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        (config?.sslDaysUntilExpirationWarning ??
          (monitorConfig.sslDaysUntilExpirationWarning as number | undefined) ??
          SECURITY.SSL_DEFAULT_WARNING_DAYS) as number;

      if (!sslLastCheckedAt) {
        return true; // Never checked before
      }

      const lastChecked = new Date(sslLastCheckedAt as string);
      const now = new Date();
      const hoursSinceLastCheck =
        (now.getTime() - lastChecked.getTime()) / (1000 * 60 * 60);

      // Check if we have SSL certificate info to determine smart frequency
      const sslCertificate = monitorConfig.sslCertificate as
        Record<string, unknown> | undefined;
      const daysRemaining =
        sslCertificate?.daysRemaining != null
          ? Number(sslCertificate.daysRemaining)
          : undefined;
      // No stored certificate (older rows) or one read from another host after a target
      // edit: check now. A failing certificate is re-checked every run so the monitor
      // stays down until it is fixed.
      if (
        !sslCertificate ||
        (target !== undefined && sslCertificate.host !== sslHost(target)) ||
        sslCertificate.valid === false
      ) {
        return true;
      }

      if (daysRemaining !== undefined) {
        // Smart frequency: check more often when approaching expiration
        if (daysRemaining <= sslDaysUntilExpirationWarning) {
          // Check every hour when within warning threshold
          return hoursSinceLastCheck >= 1;
        }
        if (daysRemaining <= sslDaysUntilExpirationWarning * 2) {
          // Check every 6 hours when within 2x warning threshold
          return hoursSinceLastCheck >= 6;
        }
      }

      // Default frequency check
      return hoursSinceLastCheck >= sslCheckFrequencyHours;
    } catch (error) {
      this.logger.error(
        `Error checking SSL frequency for monitor ${monitorId}:`,
        error,
      );
      return true; // Default to checking on error
    }
  }

  /**
   * Saves the certificate and check time on the monitor, so the detail page and the
   * expiry-aware frequency see it between daily checks. A jsonb merge, not a
   * read-modify-write, so a concurrent config edit is not overwritten.
   */
  private async recordSslCheck(
    monitorId: string,
    target: string,
    sslCertificate: object,
  ): Promise<void> {
    const patch = JSON.stringify({
      sslLastCheckedAt: new Date().toISOString(),
      sslCertificate: { ...sslCertificate, host: sslHost(target) },
    });
    try {
      await this.dbService.db
        .update(schema.monitors)
        .set({
          config: sql`(coalesce(${schema.monitors.config}, '{}'::jsonb) - 'sslProbeFailure') || ${patch}::jsonb`,
        })
        .where(eq(schema.monitors.id, monitorId));
    } catch (error) {
      this.logger.warn(
        `Failed to record SSL check for monitor ${monitorId}: ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * Keeps the time the certificate probe started failing (first failure since the last read).
   * Returns that time, or undefined if it could not be recorded.
   */
  private async recordSslProbeFailure(
    monitorId: string,
    target: string,
  ): Promise<string | undefined> {
    const marker = JSON.stringify({
      since: new Date().toISOString(),
      host: sslHost(target) ?? null,
    });
    try {
      // Keep the first failure time only while it belongs to the same host; a new host starts a new clock.
      const [row] = await this.dbService.db
        .update(schema.monitors)
        .set({
          config: sql`coalesce(${schema.monitors.config}, '{}'::jsonb) || jsonb_build_object('sslProbeFailure', CASE WHEN ${schema.monitors.config}->'sslProbeFailure'->>'host' IS NOT DISTINCT FROM (${marker}::jsonb->>'host') AND ${schema.monitors.config}->'sslProbeFailure'->>'since' IS NOT NULL THEN ${schema.monitors.config}->'sslProbeFailure' ELSE ${marker}::jsonb END)`,
        })
        .where(eq(schema.monitors.id, monitorId))
        .returning({ config: schema.monitors.config });
      const failure = (
        row?.config as Record<string, unknown> | null | undefined
      )?.sslProbeFailure as { since?: unknown } | undefined;
      return typeof failure?.since === 'string' ? failure.since : undefined;
    } catch (error) {
      this.logger.warn(
        `Failed to record SSL probe failure for monitor ${monitorId}: ${getErrorMessage(error)}`,
      );
      return undefined;
    }
  }

  private async clearSslProbeFailure(monitorId: string): Promise<void> {
    try {
      await this.dbService.db
        .update(schema.monitors)
        .set({
          config: sql`coalesce(${schema.monitors.config}, '{}'::jsonb) - 'sslProbeFailure'`,
        })
        .where(eq(schema.monitors.id, monitorId));
    } catch (error) {
      this.logger.warn(
        `Failed to clear SSL probe failure for monitor ${monitorId}: ${getErrorMessage(error)}`,
      );
    }
  }

  private checkSslExpirationAlert(
    ...args: Parameters<MonitorEvaluator['checkSslExpirationAlert']>
  ) {
    return this.evaluator.checkSslExpirationAlert(...args);
  }

  private getLastSslAlert(
    ...args: Parameters<MonitorEvaluator['getLastSslAlert']>
  ) {
    return this.evaluator.getLastSslAlert(...args);
  }

  // A failed insert makes the BullMQ job retry, so a transient DB error is absorbed here first; re-running the
  // check would bill a synthetic one twice. The row id is fixed up front and the insert ignores a conflict on it,
  // so a retry after an insert that committed (response lost) cannot add a second row.
  // Returns the row id, or null when the monitor row is already purged (foreign key violation): terminal, never retried.
  private async insertResultWithRetry(
    result: MonitorExecutionResult,
    freshSequence = false,
    /** Set when another worker's copy of this check won the insert (as opposed to a purged monitor). */
    outcome: { lost?: boolean } = {},
  ): Promise<string | null> {
    const id = randomUUID();
    const insert = async (): Promise<string | null> => {
      if (await this.saveMonitorResultToDb(result, true, id, freshSequence))
        return id;
      // Skipped: either this very row is already there (a retry after a lost response), or another worker
      // stored this region's result for the cycle first. The loser drops its copy, so nothing is counted twice.
      const mine = await this.dbService.db.query.monitorResults.findFirst({
        where: eq(schema.monitorResults.id, id),
        columns: { id: true },
      });
      if (mine) return id;
      this.logger.warn(
        `Monitor ${result.monitorId} already has a result from ${result.location} for this check; dropping the duplicate`,
      );
      outcome.lost = true;
      return null;
    };
    for (let attempt = 1; ; attempt++) {
      try {
        // A finished check must not run again only because the database is briefly away.
        return await retryWhileDatabaseIsAway(insert);
      } catch (error) {
        if (isForeignKeyViolation(error)) {
          this.logger.log(
            `Monitor ${result.monitorId} was purged; dropping its check result`,
          );
          return null;
        }
        if (attempt >= RESULT_SAVE_ATTEMPTS || isTransientDbError(error))
          throw error;
        await new Promise((resolve) =>
          setTimeout(resolve, RESULT_SAVE_BACKOFF_MS * 2 ** (attempt - 1)),
        );
      }
    }
  }

  // Resolves false only when another copy of this check's result won the insert (see the one-result index).
  private async saveMonitorResultToDb(
    resultData: MonitorExecutionResult,
    rethrow = false,
    id?: string,
    /** Start a new sequence: ignore the previous row's counters and outage key. */
    freshSequence = false,
  ): Promise<boolean> {
    try {
      // Get the last monitor result to track consecutive failures and successes
      // Counters are tracked per location: another region's latest result must
      // not reset or advance this location's failure/recovery sequence.
      const previousResult = freshSequence
        ? undefined
        : await this.dbService.db.query.monitorResults.findFirst({
            where: and(
              eq(schema.monitorResults.monitorId, resultData.monitorId),
              eq(schema.monitorResults.location, resultData.location),
              notSuperseded,
            ),
            orderBy: [desc(schema.monitorResults.checkedAt)],
          });
      const { last: lastResult, flag } =
        resultData.isUp || freshSequence
          ? { last: previousResult, flag: undefined }
          : failureStart(
              await this.getMonitorById(resultData.monitorId),
              previousResult,
            );

      let consecutiveFailureCount = 0;
      let consecutiveSuccessCount = 0;
      let alertsSentForFailure = 0;
      let alertsSentForRecovery = 0;

      // Calculate consecutive failure and success counts
      if (!resultData.isUp) {
        // Monitor is down - track failure sequence
        if (lastResult && !lastResult.isUp) {
          // Continue failure sequence
          consecutiveFailureCount =
            (lastResult.consecutiveFailureCount || 0) + 1;
          alertsSentForFailure = lastResult.alertsSentForFailure || 0;
        } else {
          // Start new failure sequence
          consecutiveFailureCount = 1;
          alertsSentForFailure = 0;
        }
        // Reset success counters when down
        consecutiveSuccessCount = 0;
        alertsSentForRecovery = 0;
      } else {
        // Monitor is up - track success sequence
        if (lastResult && lastResult.isUp) {
          // Continue success sequence
          consecutiveSuccessCount =
            (lastResult.consecutiveSuccessCount || 0) + 1;
          alertsSentForRecovery = lastResult.alertsSentForRecovery || 0;
        } else {
          // Start new success sequence (just recovered)
          consecutiveSuccessCount = 1;
          alertsSentForRecovery = 0;
        }
        // Reset failure counters when up
        consecutiveFailureCount = 0;
        alertsSentForFailure = 0;
      }

      // Once per stored check: a failure inside a maintenance window keeps the sequence where it was.
      const inMaintenance = await isMonitorInMaintenance(
        this.dbService.db,
        resultData.monitorId,
        resultData.checkedAt,
      ).catch((error: unknown) => {
        this.logger.warn(
          `Maintenance check failed for monitor ${resultData.monitorId}: ${String(error)}`,
        );
        return false;
      });
      if (!resultData.isUp && inMaintenance) {
        ({
          consecutiveFailureCount,
          consecutiveSuccessCount,
          alertsSentForFailure,
          alertsSentForRecovery,
        } = frozenFailureCounters(lastResult));
      }

      const outageKey = nextOutageKey(
        lastResult,
        resultData.isUp,
        inMaintenance,
        flag === 'failureCountUnknown',
      );

      // Determine if this is a status change
      const isStatusChange = lastResult
        ? lastResult.isUp !== resultData.isUp
        : true;

      // Log synthetic monitor metadata before saving
      if (resultData.testExecutionId) {
        this.logger.log(
          `Saving monitor result with testExecutionId: ${resultData.testExecutionId}, testReportS3Url: ${resultData.testReportS3Url}`,
        );
      }

      const insertRow = this.dbService.db.insert(schema.monitorResults).values({
        ...(id ? { id } : {}),
        monitorId: resultData.monitorId,
        location: resultData.location,
        checkedAt: resultData.checkedAt,
        status: resultData.status,
        responseTimeMs: resultData.responseTimeMs,
        details: {
          ...resultData.details,
          recoverySequence:
            resultData.isUp &&
            (lastResult?.isUp === false ||
              lastResult?.details?.recoverySequence === true),
          // Id of this outage, so its alerts are claimed once whichever worker evaluates them.
          ...(outageKey ? { outageKey } : {}),
          // Failures that began inside a maintenance window, or that nobody was told about, and the recovery that
          // ends them, are no outage: that recovery sends no alert.
          ...((
            resultData.isUp
              ? lastResult &&
                (lastResult.isUp
                  ? lastResult.details?.recoverySequence === true &&
                    lastResult.details?.maintenanceOnly === true
                  : lastResult.details?.maintenanceOnly === true)
              : !flag &&
                inMaintenance &&
                (!lastResult ||
                  lastResult.isUp ||
                  lastResult.details?.maintenanceOnly === true)
          )
            ? { maintenanceOnly: true }
            : {}),
          ...(flag ? { [flag]: true } : {}),
          // Length of an outage that sent no failure alert; gates the recovery alert on the failure threshold.
          ...(resultData.isUp && lastResult
            ? lastResult.isUp
              ? typeof lastResult.details?.priorFailureCount === 'number'
                ? { priorFailureCount: lastResult.details.priorFailureCount }
                : {}
              : (lastResult.alertsSentForFailure ?? 0) === 0 &&
                  lastResult.details?.failureCountUnknown !== true
                ? {
                    priorFailureCount: lastResult.consecutiveFailureCount || 0,
                  }
                : {}
            : {}),
        },
        isUp: resultData.isUp,
        isStatusChange: isStatusChange,
        consecutiveFailureCount: consecutiveFailureCount,
        consecutiveSuccessCount: consecutiveSuccessCount,
        alertsSentForFailure: alertsSentForFailure,
        alertsSentForRecovery: alertsSentForRecovery,
        // Store test execution metadata for synthetic monitors
        testExecutionId: resultData.testExecutionId || null,
        testReportS3Url: resultData.testReportS3Url || null,
        // PERFORMANCE: Store executionGroupId as first-class column for indexed lookups
        executionGroupId:
          (resultData.details as { executionGroupId?: string })
            ?.executionGroupId || null,
        inMaintenance,
      });
      // No conflict target: the id (a retry after a lost response) and the one-result-per-region-per-cycle index both
      // skip the row. Nothing returned means this save lost, and it must not count or evaluate the result.
      const stored = id
        ? await insertRow
            .onConflictDoNothing()
            .returning({ id: schema.monitorResults.id })
        : await insertRow.returning({ id: schema.monitorResults.id });
      if (stored.length === 0) return false;
      // Counted once per stored check (cycle and legacy paths), never on aggregation replays.
      // Enum attributes only: never the target, location name or error text.
      const cause = (resultData.details as { errorType?: unknown } | undefined)
        ?.errorType;
      countMetric('monitor.check', {
        status: resultData.status,
        cause: resultData.isUp
          ? 'none'
          : typeof cause === 'string' && /^[a-z_]{1,40}$/.test(cause)
            ? cause
            : 'other',
      });
      return true;
    } catch (error) {
      // An FK violation is the expected "monitor purged mid-check" outcome; its message carries the insert params, so skip it.
      if (!isForeignKeyViolation(error)) {
        this.logger.error(
          `Failed to save monitor result for ${resultData.monitorId}: ${getErrorMessage(error)}`,
        );
      }
      // Distributed jobs must fail (and retry) rather than ack with no row, or the region is later closed as a false Down.
      if (rethrow) throw error;
      // Swallowed (local path): the caller carries on as before. Only a conflict-skipped insert reports false.
      return true;
    }
  }

  private updateMonitorStatus(
    ...args: Parameters<MonitorEvaluator['updateMonitorStatus']>
  ) {
    return this.evaluator.updateMonitorStatus(...args);
  }

  private readAggregatedAlertState(
    ...args: Parameters<MonitorEvaluator['readAggregatedAlertState']>
  ) {
    return this.evaluator.readAggregatedAlertState(...args);
  }

  private getNextAggregatedAlertState(
    ...args: Parameters<MonitorEvaluator['getNextAggregatedAlertState']>
  ) {
    return this.evaluator.getNextAggregatedAlertState(...args);
  }

  private persistAggregatedAlertState(
    ...args: Parameters<MonitorEvaluator['persistAggregatedAlertState']>
  ) {
    return this.evaluator.persistAggregatedAlertState(...args);
  }

  private evaluateAndSendAlert(
    ...args: Parameters<MonitorEvaluator['evaluateAndSendAlert']>
  ) {
    return this.evaluator.evaluateAndSendAlert(...args);
  }

  /**
   * Get recent monitor results for threshold checking
   */
  private async getRecentMonitorResults(
    monitorId: string,
    limit: number,
  ): Promise<MonitorResult[]> {
    try {
      const results = await this.dbService.db.query.monitorResults.findMany({
        where: eq(schema.monitorResults.monitorId, monitorId),
        orderBy: [desc(schema.monitorResults.checkedAt)],
        limit: limit,
      });
      return results || [];
    } catch (error) {
      this.logger.error(
        `Failed to get recent monitor results: ${getErrorMessage(error)}`,
      );
      return [];
    }
  }

  /** Counts this check among the interrupted ones in a row for its location. Unknown counts as the first. */
  private async countInterruptedCheck(key: string): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const count = this.redisService
      .getClient()
      .multi()
      .incr(key)
      .expire(key, INTERRUPTED_CHECKS_TTL_SECONDS)
      .exec()
      .then((replies) => Number(replies?.[0]?.[1] ?? 1))
      .catch(() => 1);
    // With Redis down a command waits for it instead of failing, and would hold the check.
    const unknown = new Promise<number>((resolve) => {
      timer = setTimeout(() => resolve(1), 5_000);
    });
    return Promise.race([count, unknown]).finally(() => clearTimeout(timer));
  }

  /** Not awaited: with Redis down it would hold a finished check until Redis returns. */
  private resetInterruptedChecks(key: string): void {
    void this.redisService
      .getClient()
      .del(key)
      .catch(() => undefined);
  }

  /**
   * Execute a synthetic test monitor by running a Playwright test
   * This method bridges the monitoring system with the test execution infrastructure
   *
   * @param monitorId The monitor ID for logging and tracking
   * @param config Monitor configuration containing testId and Playwright options
   * @returns Monitor execution result with status, details, and response time
   */
  private async executeSyntheticTest(
    monitorId: string,
    config?: MonitorConfig,
    location?: string,
  ): Promise<{
    status: MonitorResultStatus;
    details: MonitorResultDetails;
    responseTimeMs?: number;
    isUp: boolean;
    testExecutionId?: string;
    testReportS3Url?: string;
  }> {
    const startTime = Date.now();
    const interruptedKey = `monitor:interrupted:${monitorId}:${location ?? ''}`;

    try {
      // 1. Validate configuration
      if (!config?.testId) {
        this.logger.error(
          `[${monitorId}] Synthetic monitor missing testId in configuration`,
        );
        this.resetInterruptedChecks(interruptedKey);
        return {
          status: 'error',
          details: {
            errorMessage:
              'No testId configured for synthetic monitor. Please check monitor configuration.',
          },
          isUp: false,
          responseTimeMs: Date.now() - startTime,
        };
      }

      this.logger.log(
        `[${monitorId}] Executing synthetic test: ${config.testId}`,
      );

      // 2. Fetch test from database
      const testId = config.testId;
      const test = await this.dbService
        .getTestById(testId, monitorId)
        .catch((error: unknown) => {
          // Our database failed, which says nothing about the target: skipped like a lost runner.
          this.logger.error(
            `[${monitorId}] Failed to read test ${testId}: ${getErrorMessage(error)}`,
          );
          throw new Error(RUNNER_FAILED_ERROR);
        });

      if (!test) {
        this.logger.error(
          `[${monitorId}] Test ${config.testId} not found in database`,
        );
        this.resetInterruptedChecks(interruptedKey);
        return {
          status: 'error',
          details: {
            errorMessage: `Test not found (ID: ${config.testId}). It may have been deleted, or it is not in this monitor's project.`,
          },
          isUp: false,
          responseTimeMs: Date.now() - startTime,
        };
      }

      // 3. Decode test script (Base64 UTF-8 source, or raw TypeScript from older CLI deploys)
      let decodedScript: string;
      try {
        decodedScript = decodeStoredTestScript(test.script);

        // Validate decoded script is not empty
        if (!decodedScript || decodedScript.trim().length === 0) {
          throw new Error('Decoded script is empty');
        }

        this.logger.debug(
          `[${monitorId}] Successfully decoded test script for: ${test.title}`,
        );
      } catch (decodeError) {
        this.logger.error(
          `[${monitorId}] Failed to decode test script: ${getErrorMessage(decodeError)}`,
        );
        this.resetInterruptedChecks(interruptedKey);
        return {
          status: 'error',
          details: {
            errorMessage: `Failed to decode test script: ${getErrorMessage(decodeError)}`,
          },
          isUp: false,
          responseTimeMs: Date.now() - startTime,
        };
      }

      // 3.5. Resolve project variables and prepend helper functions
      // This enables getVariable() and getSecret() to work in synthetic monitors
      // CRITICAL: We MUST always prepend the function definitions, even if empty,
      // to prevent ReferenceError when user's script calls getVariable/getSecret
      let resolvedVariables: Record<string, string> = {};
      let resolvedSecrets: Record<string, string> = {};
      let resolvedFiles: Record<
        string,
        {
          storagePath: string;
          fileName: string;
          mimeType: string;
          fileSize: number | null;
        }
      > = {};
      const projectId = test.projectId;

      if (projectId) {
        try {
          const variableResolution =
            await this.variableResolverService.resolveProjectVariables(
              projectId,
              [decodedScript],
            );

          if (variableResolution.errors?.length) {
            this.logger.warn(
              `[${monitorId}] Variable resolution warnings: ${variableResolution.errors.join(', ')}`,
            );
          }

          resolvedVariables = variableResolution.variables;
          resolvedSecrets = variableResolution.secrets;
          resolvedFiles = variableResolution.files ?? {};

          this.logger.debug(
            `[${monitorId}] Resolved ${Object.keys(resolvedVariables).length} variables, ${Object.keys(resolvedSecrets).length} secrets, and ${Object.keys(resolvedFiles).length} files`,
          );
        } catch (varError) {
          // Running with empty secrets would fail the test and report a false
          // "down" for a healthy target, so surface an error instead.
          this.logger.error(
            `[${monitorId}] Failed to resolve variables: ${getErrorMessage(varError)}`,
          );
          // The variables could not be read at all: our fault, so no verdict on the target.
          if ((varError as Error).cause) throw new Error(RUNNER_FAILED_ERROR);
          this.resetInterruptedChecks(interruptedKey);
          return {
            status: 'error',
            details: {
              errorMessage:
                'Could not resolve project variables or secrets; the test was not run',
              errorType: 'variable_resolution_error',
            },
            responseTimeMs: Date.now() - startTime,
            isUp: false,
          };
        }
      }

      // 4. Execute test using existing ExecutionService
      // Pass variables, secrets, and files through the task object so that
      // runSingleTest's prependVariableRuntimeHelpers handles all injection
      // uniformly (via base64-encoded env vars) including file variable downloads.
      this.logger.log(
        `[${monitorId}] Executing Playwright test: ${test.title}`,
      );

      const testResult = await this.executionService.runSingleTest(
        {
          testId: test.id,
          organizationId: test.organizationId ?? undefined,
          code: decodedScript,
          variables: resolvedVariables,
          secrets: resolvedSecrets,
          files: resolvedFiles,
          ...(test.type === 'agent' ? { testType: 'agent' } : {}),
        },
        true,
        true,
      ); // Bypass concurrency check and use unique execution IDs for monitor executions
      if (testResult.runnerFault !== 'cluster')
        this.resetInterruptedChecks(interruptedKey);

      // Use actual test execution time if available, otherwise fall back to total time
      const responseTimeMs =
        testResult.executionTimeMs ?? Date.now() - startTime;

      // 5. Track Playwright usage for billing (synthetic monitors count as Playwright execution)
      // The test has finished: a database that is away must not turn its verdict into an error.
      const monitor = await retryWhileDatabaseIsAway(() =>
        this.dbService.db.query.monitors.findFirst({
          where: eq(schema.monitors.id, monitorId),
        }),
      ).catch((error: unknown) => {
        this.logger.error(
          `[${monitorId}] Usage of a synthetic check not recorded, monitor lookup failed: ${getErrorMessage(error)}`,
        );
        return undefined;
      });

      // Meter container run time evidenced by Kubernetes, not the wall-clock
      // response time, which includes scheduling and image pulls. A check whose
      // container never started is not billed.
      const billableMs = testResult.billableMs ?? 0;
      if (monitor?.organizationId && billableMs > 0) {
        // Persist exact usage before returning a completed synthetic result.
        // The execution ID is unique per check, including each location.
        await this.usageTrackerService
          .completeRunWithUsage(
            {
              organizationId: monitor.organizationId,
              runId: testResult.testId,
              eventType: 'playwright_execution',
              durationMs: billableMs,
              metadata: {
                monitorId,
                testId: test.id,
                type: 'synthetic_monitor',
              },
            },
            async () => {},
          )
          .catch((error: unknown) => {
            // Billing persistence must not report a healthy monitored target as
            // down. The immediate tracker below still attempts settlement.
            this.logger.error(
              `Failed to persist synthetic usage receipt: ${getErrorMessage(error)}`,
            );
          });
        await this.usageTrackerService
          .trackPlaywrightExecution(monitor.organizationId, billableMs, {
            runId: testResult.testId,
            monitorId,
            testId: test.id,
            type: 'synthetic_monitor',
          })
          .catch((err: Error) =>
            this.logger.warn(
              `[${monitorId}] Failed to track Playwright usage for synthetic test: ${err.message}`,
            ),
          );
      }

      // Like a lost runner: no verdict on the target. The cause is in the worker's log, not shown to users.
      if (testResult.runnerFault === 'cluster')
        throw new Error(RUNNER_FAILED_ERROR);

      // A script can hold several agent tests: report their combined attempts.
      const agentRuns = testResult.agent ?? [];
      const attempts = agentRuns.reduce((n, t) => n + t.attempts, 0);
      const passed = agentRuns.reduce((n, t) => n + t.passed, 0);
      const agentDetails = agentRuns.length
        ? {
            agent: {
              passRate: attempts > 0 ? passed / attempts : 0,
              attempts,
              totalTokens: agentRuns.reduce((n, t) => n + t.totalTokens, 0),
            },
          }
        : {};

      // 6. Convert test result to monitor result format
      if (testResult.success) {
        this.logger.log(
          `[${monitorId}] Synthetic test passed: ${test.title} (${responseTimeMs}ms)`,
        );
        this.logger.log(
          `[${monitorId}] Test execution metadata: testId=${testResult.testId}, reportUrl=${testResult.reportUrl}`,
        );

        return {
          status: 'up',
          details: {
            testTitle: test.title,
            testType: test.type,
            reportUrl: testResult.reportUrl || undefined,
            message: 'Test execution successful',
            ...agentDetails,
            // Truncate logs for storage efficiency
            executionSummary: testResult.stdout?.substring(0, 500),
          },
          responseTimeMs,
          isUp: true,
          // Store test execution metadata for report access
          testExecutionId: testResult.testId,
          testReportS3Url: testResult.reportUrl || undefined,
        };
      } else {
        this.logger.warn(
          `[run-output] [${monitorId}] Synthetic test failed: ${test.title} - ${testResult.error}`,
        );

        return {
          // The test's files were refused, so its verdict is unknown: the monitor needs fixing, the target may be fine.
          status: testResult.runnerFault ? 'error' : 'down',
          details: {
            testTitle: test.title,
            testType: test.type,
            errorMessage: testResult.error || 'Test execution failed',
            ...agentDetails,
            reportUrl: testResult.reportUrl || undefined,
            // Truncate logs for storage efficiency
            executionSummary: testResult.stdout?.substring(0, 500),
            executionErrors: testResult.stderr?.substring(0, 500),
          },
          responseTimeMs,
          isUp: false,
          // Store test execution metadata for report access
          testExecutionId: testResult.testId,
          testReportS3Url: testResult.reportUrl || undefined,
        };
      }
    } catch (error) {
      if (
        error instanceof ExecutionCapacityError ||
        error instanceof ExecutionEntitlementError
      )
        throw error;
      // The runner was lost mid-check, which says nothing about the target. Skipped, not retried: the test
      // already ran in part, and the next scheduled check covers it. A check that keeps losing its runner is
      // recorded as an error, so the monitor cannot stay silent.
      const message = getErrorMessage(error);
      if (
        message !== WORKER_INTERRUPTED_ERROR &&
        message !== RUNNER_FAILED_ERROR
      )
        this.resetInterruptedChecks(interruptedKey);
      else if (
        (await this.countInterruptedCheck(interruptedKey)) <
        MAX_CONSECUTIVE_INTERRUPTED_CHECKS
      )
        throw new CheckInterruptedError(message);
      const responseTimeMs = Date.now() - startTime;

      // A crashed test rethrows its message, which can quote customer run output.
      this.logger.error(
        `[${monitorId}] Synthetic test execution failed (${error instanceof Error ? error.name : typeof error})`,
      );
      this.logger.error(
        `[run-output] [${monitorId}] Synthetic test execution failed: ${getErrorMessage(error)}`,
        error instanceof Error ? error.stack : undefined,
      );

      return {
        status: 'error',
        details: {
          errorMessage: `Synthetic test execution error: ${getErrorMessage(error)}`,
          errorType: 'execution_error',
        },
        responseTimeMs,
        isUp: false,
      };
    }
  }
}
