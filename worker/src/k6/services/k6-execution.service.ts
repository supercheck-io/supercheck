import {
  ExecutionAdmissionService,
  ExecutionCapacityError,
  type ExecutionReservation,
  LIMITED_RUN_OVERHEAD_MS,
} from '../../execution/services/execution-admission.service';
import {
  attachBillableMs,
  getBillableMs,
  getBillableVirtualUsers,
  createK6AllocationTracker,
  k6StoppedBeforeLoad,
} from '../../common/billable-ms';
import {
  createSecretStream,
  redactConsoleText,
  scrubJson,
  type JsonFieldNames,
  scrubSecretsFromReportDir,
  withEncodedSecretsBlob,
} from '../../common/utils/secret-stream';
import { limitLiveOutput } from '../../common/utils/live-output-limit';
import { parseRunJson } from '../../common/utils/run-json';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execa } from 'execa';
import { UnrecoverableError } from 'bullmq';
import { k6DeadlineFromScript } from '../k6-deadline';
import { RunInterruptedError } from '../../common/run-interrupted.error';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as crypto from 'crypto';
import { S3Service } from '../../execution/services/s3.service';
import { DbService } from '../../execution/services/db.service';
import { RedisService } from '../../execution/services/redis.service';
import * as net from 'net';
import { createSafeTempPath } from '../../common/security/path-validator';
import {
  ContainerExecutorService,
  WORKER_INTERRUPTED_ERROR,
  EXECUTION_QUOTA_ERROR,
  CLUSTER_UNAVAILABLE_ERROR,
} from '../../common/security/container-executor.service';
import {
  findFirstFileByNames,
  pathExists,
} from '../../common/utils/file-search';
import {
  filterSecretVariablesToUsedKeys,
  filterFileVariablesToUsedKeys,
} from '../../common/utils/script-analysis';
import { pruneK6Output } from '../../common/utils/k6-output';
import { renderK6SummaryReportHtml } from '../../common/utils/k6-summary-report';
import { parsePositiveIntEnv } from '../../common/utils/positive-int-env';
import { VariableResolverService } from '../../common/services/variable-resolver.service';

/**
 * More than a real summary holds, about 30,000 different checks. The summary is masked, rendered and saved with the run, and the
 * app loads it again, so it must stay smaller than a file that is only read.
 */
const MAX_SUMMARY_VALUES = 250_000;
const MAX_SUMMARY_BYTES = 10 * 1024 * 1024;
export const SUMMARY_UNREADABLE_ERROR =
  "k6's summary.json is damaged or too large (over 10 MB or 250,000 entries), so the result of this run could not be read.";
/** A threshold is named after its metric and tags, which can be any text of the script. */
const MAX_THRESHOLD_NAME_CHARS = 200;

/** k6's own names in summary.json that the run's numbers are read from. */
const K6_SUMMARY_FIELDS: JsonFieldNames = {
  metrics: {
    http_reqs: { count: {}, rate: {} },
    http_req_duration: { avg: {}, 'p(95)': {}, 'p(99)': {} },
    http_req_failed: { passes: {}, rate: {} },
    vus: { max: {}, value: {} },
    vus_max: { max: {}, value: {} },
  },
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The parsed summary.json without the parts that have another type than k6 writes; null when it is no object. A script
 * can write this file itself, and later code reads it by field: one long text read as an object takes gigabytes.
 */
export function toK6Summary(parsed: unknown): Record<string, unknown> | null {
  if (!isObject(parsed)) return null;
  if (!isObject(parsed.metrics)) {
    delete parsed.metrics;
    return parsed;
  }
  for (const [name, metric] of Object.entries(parsed.metrics)) {
    if (!isObject(metric)) {
      delete parsed.metrics[name];
      continue;
    }
    if (!isObject(metric.thresholds)) delete metric.thresholds;
    const numbers =
      name === 'checks'
        ? ['fails']
        : Object.keys(K6_SUMMARY_FIELDS.metrics[name] ?? {});
    for (const field of numbers)
      if (typeof metric[field] !== 'number') delete metric[field];
  }
  return parsed;
}

/** Names the crossed thresholds and failed checks of a finished k6 run; null when neither is why it failed. */
export function k6FailureReason(
  summary: Record<string, unknown>,
  exitCode: number,
  /** Before a name is shortened: a secret cut in half would no longer be found. */
  redact: (text: string) => string = (text) => text,
): string | null {
  // 99 is k6's code for crossed thresholds; any other nonzero exit has its own error.
  if (exitCode !== 0 && exitCode !== 99) return null;
  const metrics = (summary.metrics ?? {}) as Record<
    string,
    { fails?: number; thresholds?: Record<string, unknown> } | null
  >;
  // `--summary-export` writes true for a crossed threshold; handleSummary data has { ok: false }.
  const crossed = Object.entries(metrics).flatMap(([name, metric]) =>
    Object.entries(metric?.thresholds ?? {})
      .filter(
        ([, value]) =>
          value === true || (value as { ok?: unknown } | null)?.ok === false,
      )
      .map(([expression]) => [name, expression]),
  );
  const label = (threshold: string[]) => {
    const text = redact(threshold.join(' '));
    return text.length > MAX_THRESHOLD_NAME_CHARS
      ? `${text.slice(0, MAX_THRESHOLD_NAME_CHARS)}…`
      : text;
  };
  const failedChecks = metrics.checks?.fails ?? 0;
  const parts: string[] = [];
  if (crossed.length)
    parts.push(
      `${crossed.length} ${crossed.length === 1 ? 'threshold' : 'thresholds'} crossed: ${crossed.slice(0, 5).map(label).join(', ')}${crossed.length > 5 ? ` and ${crossed.length - 5} more` : ''}`,
    );
  if (failedChecks > 0)
    parts.push(
      `${failedChecks} ${failedChecks === 1 ? 'check' : 'checks'} failed`,
    );
  return parts.length
    ? `${parts.join('. ')}. See the report for details.`
    : null;
}

// Utility function to safely get error message
function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

// Utility function to safely get error stack
function getErrorStack(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.stack;
  }
  return undefined;
}

export interface K6ExecutionTask {
  runId: string;
  testId: string;
  organizationId: string;
  projectId: string;
  script: string; // Decoded k6 script
  variables?: Record<string, string>; // Resolved variables for runtime helper injection
  secrets?: Record<string, string>; // Resolved secrets for runtime helper injection
  files?: Record<
    string,
    {
      storagePath: string;
      fileName: string;
      mimeType: string;
      fileSize: number | null;
    }
  >; // File variable metadata
  jobId?: string | null;
  tests: Array<{ id: string; script: string }>;
  location?: string; // Execution location
  jobType?: string;
}

export interface K6ExecutionResult {
  success: boolean;
  cancelled?: boolean;
  /** Ended by a worker restart: an execution error, never a user cancellation or an alert. */
  interrupted?: boolean;
  /** A container start was reported, even when billable time is zero. */
  containerStarted?: boolean;
  timedOut: boolean;
  runId: string;
  durationMs: number;
  /** Container run time evidenced by Kubernetes across all launches; 0 if none started. */
  billableMs?: number;
  /** When the run ended, before its reservation was settled. */
  finishedAtMs?: number;
  billingVirtualUsers?: number;
  summary: Record<string, unknown> | null;
  thresholdsPassed: boolean;
  reportUrl: string | null;
  summaryUrl: string | null;
  consoleUrl: string | null;
  logsUrl: string | null;
  error: string | null;
  consoleOutput: string | null;
}

/** Reject nonsense env values (e.g. "60m" parses to 60) that would kill runs instantly. */
const MIN_EXECUTION_TIMEOUT_MS = 1000;

@Injectable()
export class K6ExecutionService {
  private readonly logger = new Logger(K6ExecutionService.name);
  private readonly k6BinaryPath: string;
  // Use custom worker image with xk6-dashboard pre-installed for consistency and performance
  private readonly k6DockerImage: string;
  // Dedicated output directory for K6 reports (avoids uploading node-compile-cache and other junk)
  private readonly K6_OUTPUT_DIR = '/tmp/k6-output';
  private readonly maxConcurrentK6Runs: number;
  private readonly testExecutionTimeoutMs: number;
  private readonly jobExecutionTimeoutMs: number;
  private readonly dashboardPortStart: number;
  private readonly dashboardPortRange: number;
  private readonly dashboardBindAddress: string;
  private readonly useDashboardPortPool: boolean;
  private nextWebDashboardPort: number;
  private readonly allocatedDashboardPorts: Set<number> = new Set();
  private activeK6Runs: Map<
    string,
    { pid: number; startTime: number; runId: string; dashboardPort?: number }
  > = new Map();

  constructor(
    private configService: ConfigService,
    private s3Service: S3Service,
    private dbService: DbService,
    private redisService: RedisService,
    private containerExecutorService: ContainerExecutorService,
    private admissionService: ExecutionAdmissionService,
    private variableResolverService: VariableResolverService,
  ) {
    // Check for k6 binary in multiple common locations
    const configuredPath = this.configService.get<string>('K6_BIN_PATH', '');

    // Priority order: env var > /usr/local/bin/k6 > just 'k6' (assumes in PATH)
    if (configuredPath) {
      this.k6BinaryPath = configuredPath;
    } else {
      // Default to /usr/local/bin/k6 (Docker) or 'k6' (local dev, assumes in PATH)
      this.k6BinaryPath =
        process.env.NODE_ENV === 'production' ? '/usr/local/bin/k6' : 'k6';
    }

    this.k6DockerImage = this.configService.get<string>(
      'WORKER_IMAGE',
      'ghcr.io/supercheck-io/supercheck/worker:latest',
    );

    /**
     * Maximum concurrent k6 runs per worker instance.
     *
     * ARCHITECTURE DECISION: This is hardcoded to 1 because:
     * - Horizontal scaling: Scale by adding worker replicas, not concurrent runs
     * - Resource isolation: Each k6 test gets dedicated CPU/memory
     * - Predictable performance: No resource contention between tests
     *
     * To increase capacity: use WORKER_REPLICAS environment variable
     */
    this.maxConcurrentK6Runs = 1;

    this.logger.log(`K6 binary path: ${this.k6BinaryPath}`);
    this.logger.log(`K6 Docker image: ${this.k6DockerImage}`);
    this.logger.log(
      `Max concurrent k6 runs: ${this.maxConcurrentK6Runs} (hardcoded for horizontal scaling)`,
    );
    // Note: Environment variables are always strings, so we must parse them as numbers
    const testTimeoutEnv = this.configService.get<string>(
      'K6_TEST_EXECUTION_TIMEOUT_MS',
    );
    const parsedTestTimeout = parsePositiveIntEnv(testTimeoutEnv, NaN);
    this.testExecutionTimeoutMs =
      Number.isFinite(parsedTestTimeout) &&
      parsedTestTimeout >= MIN_EXECUTION_TIMEOUT_MS
        ? parsedTestTimeout
        : 60 * 60 * 1000;

    const jobTimeoutEnv = this.configService.get<string>(
      'K6_JOB_EXECUTION_TIMEOUT_MS',
    );
    const parsedJobTimeout = parsePositiveIntEnv(jobTimeoutEnv, NaN);
    this.jobExecutionTimeoutMs =
      Number.isFinite(parsedJobTimeout) &&
      parsedJobTimeout >= MIN_EXECUTION_TIMEOUT_MS
        ? parsedJobTimeout
        : 60 * 60 * 1000;
    this.logger.log(
      `k6 test execution timeout: ${this.testExecutionTimeoutMs}ms (${Math.round(this.testExecutionTimeoutMs / 60000)}m)`,
    );
    this.logger.log(
      `k6 job execution timeout: ${this.jobExecutionTimeoutMs}ms (${Math.round(this.jobExecutionTimeoutMs / 60000)}m)`,
    );

    // Verify k6 installation on startup
    void this.verifyK6Installation();

    this.dashboardPortStart = this.configService.get<number>(
      'K6_WEB_DASHBOARD_START_PORT',
      6000,
    );
    this.dashboardPortRange = this.configService.get<number>(
      'K6_WEB_DASHBOARD_PORT_RANGE',
      0,
    );
    this.dashboardBindAddress = this.configService.get<string>(
      'K6_WEB_DASHBOARD_ADDR',
      '127.0.0.1',
    );
    this.useDashboardPortPool = this.dashboardPortRange > 0;
    this.nextWebDashboardPort = this.dashboardPortStart;
  }

  /**
   * Verify k6 is installed and working
   */
  private async verifyK6Installation(): Promise<void> {
    try {
      const result = await execa(this.k6BinaryPath, ['version'], {
        timeout: 5000,
        reject: false,
      });

      if (result.exitCode === 0 && result.stdout) {
        this.logger.log(`K6 is installed: ${result.stdout.trim()}`);
        // Verify web-dashboard extension is available
        await this.verifyWebDashboardExtension();
      } else {
        this.logger.warn(
          `K6 verification failed. Exit code: ${result.exitCode}, Output: ${result.stdout}, Error: ${result.stderr}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `K6 verification error: ${getErrorMessage(error)}. Make sure k6 is installed at ${this.k6BinaryPath}`,
      );
    }
  }

  /**
   * Verify k6 web-dashboard extension is available
   */
  private async verifyWebDashboardExtension(): Promise<void> {
    try {
      const result = await execa(this.k6BinaryPath, ['version'], {
        timeout: 5000,
        reject: false,
      });

      if (result.exitCode === 0) {
        const versionOutput = result.stdout || '';
        // Check if version output includes the dashboard extension
        if (
          versionOutput.includes('xk6-dashboard') ||
          versionOutput.includes('dashboard [output]')
        ) {
          this.logger.log('✓ K6 web-dashboard extension is available');
        } else {
          this.logger.error(
            '❌ CRITICAL: K6 web-dashboard extension NOT FOUND!',
          );
          this.logger.error(
            'The k6 binary does not include the xk6-dashboard extension.',
          );
          this.logger.error(
            'HTML report generation will fail. Please install k6 with web-dashboard:',
          );
          this.logger.error('  1. go install go.k6.io/xk6/cmd/xk6@latest');
          this.logger.error(
            '  2. xk6 build --with github.com/grafana/xk6-dashboard@latest',
          );
          this.logger.error(`  3. sudo mv k6 ${this.k6BinaryPath}`);
        }
      }
    } catch (error) {
      this.logger.warn(
        `Could not verify web-dashboard extension: ${getErrorMessage(error)}`,
      );
    }
  }

  /**
   * Execute a k6 performance test
   */
  async hasActiveExecution(
    runId: string,
    options?: {
      boundUncertainty?: boolean;
      runStarted?: () => Promise<boolean>;
    },
  ): Promise<boolean> {
    return this.containerExecutorService.hasActiveExecution(runId, options);
  }

  async runK6Test(task: K6ExecutionTask): Promise<K6ExecutionResult> {
    const timeoutMs = task.jobId
      ? this.jobExecutionTimeoutMs
      : this.testExecutionTimeoutMs;
    // Checked before the reservation too, so a second run on this pod defers without taking one.
    this.assertK6Capacity();
    return this.admissionService.run(
      task.organizationId,
      task.runId,
      'k6',
      timeoutMs,
      async (reservation) => {
        if (reservation?.limited) {
          // A limited run is reserved at its VU cap for as long as its remaining VU-minutes allow,
          // and is charged for the VUs it actually allocated.
          const maxVus = reservation.k6MaxVus ?? 0;
          await this.admissionService.setK6Workload(
            reservation,
            maxVus,
            reservation.reservedMs,
          );
          const chargeVus = (observed: number | undefined) => {
            reservation.vus = Math.max(1, Math.min(maxVus, observed ?? maxVus));
          };
          try {
            const result = await this.runK6TestReserved(task, reservation);
            chargeVus(result.billingVirtualUsers);
            return result;
          } catch (error) {
            chargeVus(getBillableVirtualUsers(error));
            throw error;
          }
        }
        return this.runK6TestReserved(task, reservation);
      },
    );
  }

  /** The pod is busy: the queue processors delay the job without spending an attempt. */
  private assertK6Capacity(): void {
    if (this.activeK6Runs.size >= this.maxConcurrentK6Runs) {
      throw new ExecutionCapacityError(
        `Max concurrent k6 runs reached: ${this.maxConcurrentK6Runs}`,
      );
    }
  }

  private async runK6TestReserved(
    task: K6ExecutionTask,
    reservation?: ExecutionReservation,
  ): Promise<K6ExecutionResult> {
    const resolved = await this.variableResolverService.resolveProjectVariables(
      task.projectId,
      // Only the secrets this script uses are decrypted, so an unreadable unused one cannot fail the run.
      [task.script],
    );
    task = {
      ...task,
      variables: resolved.variables,
      secrets: resolved.secrets,
      files: resolved.files,
    };
    const { runId, testId: _testId, script, location } = task;
    const runtimeVariables = task.variables ?? {};
    const runtimeSecrets = task.secrets ?? {};
    const startTime = Date.now();
    // Container run time summed over every launch (dashboard-port retries).
    let totalBillableMs = 0;
    // Kubernetes reported a container start; billable time alone can be zero for a sub-second run.
    let containerStarted = false;
    let interruptedRun = false;
    let billingVirtualUsers: number | undefined;

    const uniqueRunId = `${runId}-${crypto.randomUUID().substring(0, 8)}`;

    // Check concurrency and reserve a slot atomically to prevent race condition
    this.assertK6Capacity();

    // Reserve slot before async setup to prevent other calls from bypassing the limit
    this.activeK6Runs.set(uniqueRunId, {
      pid: 0, // Placeholder, will be updated in executeK6Binary
      startTime,
      runId,
    });

    // k6's own setupTimeout is not a hard stop (a tight loop in setup() outran it), so an unlimited run is also
    // bounded by its script's planned duration when that is literal; otherwise the flat limit applies.
    const flatTimeoutMs = task.jobId
      ? this.jobExecutionTimeoutMs
      : this.testExecutionTimeoutMs;
    const executionTimeoutMs = reservation?.limited
      ? reservation.reservedMs + LIMITED_RUN_OVERHEAD_MS
      : Math.min(flatTimeoutMs, k6DeadlineFromScript(script) ?? flatTimeoutMs);

    this.logger.log(
      `[${runId}] Starting k6 test${location ? ` (location: ${location})` : ''}`,
    );
    this.logger.debug(
      `[${runId}] Timeout configured for k6 execution: ${executionTimeoutMs}ms`,
    );

    // Create OS temp directory for extracted reports (only location where host files exist)
    const extractedReportsDir = createSafeTempPath(`k6-reports-${uniqueRunId}`);

    let finalResult: K6ExecutionResult;

    try {
      // Ensure OS temp directory exists for extracted reports
      await fs.mkdir(extractedReportsDir, { recursive: true });

      // Build k6 command using container paths
      // Use a dedicated output directory to avoid uploading unnecessary files like node-compile-cache
      const k6OutputDir = this.K6_OUTPUT_DIR;
      const scriptFileName = 'test.js';
      const summaryFileName = 'summary.json';
      const reportDirName = 'report';
      const htmlReportFileName = 'index.html';
      const htmlExportFileName = 'report.html';
      const htmlExportPathContainer = `${k6OutputDir}/${reportDirName}/${htmlExportFileName}`;

      const preparedScript = this.injectK6VariableRuntimeHelpers(script);

      // Filter file variables to only those referenced by getFile() in the script,
      // then download from S3
      const filteredFiles = filterFileVariablesToUsedKeys(task.files ?? {}, [
        script,
      ]);
      const { additionalFiles: fileAdditionalFiles, filePaths } =
        await this.s3Service.prepareFileVariables(filteredFiles);

      const args = [
        'run',
        '--quiet=false',
        '--no-color',
        '--log-format=json',
        '--summary-export',
        `${k6OutputDir}/${summaryFileName}`,
        // Include p(99) in summary.json - K6 defaults only include p(90) and p(95)
        '--summary-trend-stats',
        'avg,min,med,max,p(90),p(95),p(99)',
        '--out',
        'web-dashboard',
        `/tmp/${scriptFileName}`,
      ];

      // Configure web dashboard environment variables for robust HTML export
      // These settings ensure the HTML report is generated regardless of port conflicts
      // A limited run gets one attempt so a retry cannot run beyond its reserved time.
      const maxDashboardAttempts = reservation?.limited
        ? 1
        : Math.max(
            this.configService.get<number>('K6_WEB_DASHBOARD_MAX_ATTEMPTS', 5),
            1,
          );

      let execResult: {
        exitCode: number;
        stdout: string;
        stderr: string;
        error: string | null;
        timedOut: boolean;
        cancelled?: boolean;
        interrupted?: boolean;
        capacityExhausted?: boolean;
        clusterUnavailable?: boolean;
        started?: boolean;
        billableMs?: number;
        billingVirtualUsers?: number;
      } | null = null;
      // Built once: every attempt runs with the same env, and the report scrub needs its encoded secrets map.
      const variableRuntimeEnv = this.buildVariableRuntimeEnv(
        runtimeVariables,
        filterSecretVariablesToUsedKeys(runtimeSecrets, [script]),
        filePaths,
      );
      const redactionSecrets = withEncodedSecretsBlob(
        runtimeSecrets,
        variableRuntimeEnv,
      );
      for (let attempt = 1; attempt <= maxDashboardAttempts; attempt++) {
        const dashboardPort = this.useDashboardPortPool
          ? await this.allocateDashboardPort(runId)
          : 0; // Let the OS choose a free ephemeral port

        const k6EnvOverrides: Record<string, string> = {
          K6_WEB_DASHBOARD: 'true',
          K6_WEB_DASHBOARD_PERIOD: '1s', // Collect samples for short runs too.
          K6_WEB_DASHBOARD_EXPORT: htmlExportPathContainer, // Export HTML into specific file under /tmp/report
          K6_WEB_DASHBOARD_PORT: dashboardPort.toString(), // Use unique port
          K6_WEB_DASHBOARD_ADDR: this.dashboardBindAddress,
          K6_NO_COLOR: '1', // Disable ANSI colors in output
          ...variableRuntimeEnv,
        };

        try {
          execResult = await this.executeK6Binary(
            args,
            preparedScript, // Pass prepared script content instead of directory
            extractedReportsDir, // Pass extraction directory
            runId,
            uniqueRunId,
            k6EnvOverrides,
            executionTimeoutMs,
            dashboardPort,
            Object.keys(fileAdditionalFiles).length > 0
              ? fileAdditionalFiles
              : undefined,
            reservation?.limited
              ? reservation.reservedMs + LIMITED_RUN_OVERHEAD_MS
              : undefined,
            reservation?.expiresAt?.getTime(),
            reservation?.limited
              ? {
                  maxVus: reservation.k6MaxVus ?? 0,
                  workloadMs: reservation.reservedMs,
                }
              : undefined,
          );
        } finally {
          if (this.useDashboardPortPool) {
            this.releaseDashboardPort(dashboardPort);
          }
        }

        totalBillableMs += execResult.billableMs ?? 0;
        containerStarted ||= execResult.started === true;
        if (execResult.billingVirtualUsers !== undefined)
          billingVirtualUsers = Math.max(
            billingVirtualUsers ?? 0,
            execResult.billingVirtualUsers,
          );

        const portConflict =
          execResult.stderr.includes('address already in use') ||
          execResult.error?.includes('address already in use') ||
          execResult.stderr.includes('EADDRINUSE');

        if (execResult.exitCode === 0 || !portConflict) {
          break;
        }

        if (attempt < maxDashboardAttempts) {
          this.logger.warn(
            `[${runId}] k6 dashboard port ${dashboardPort} unavailable (attempt ${attempt}/${maxDashboardAttempts}). Retrying with a new port...`,
          );
          // No need to reset artifacts - they're created fresh in each container
          await this.delay(150);
        }
      }

      if (!execResult) {
        throw new Error(`[${runId}] k6 did not produce an execution result`);
      }
      // The pod never started: let the queue delay the run so a new worker runs it.
      if (
        (execResult.interrupted ||
          execResult.capacityExhausted ||
          execResult.clusterUnavailable) &&
        !containerStarted &&
        totalBillableMs === 0
      ) {
        throw new ExecutionCapacityError(
          execResult.capacityExhausted
            ? EXECUTION_QUOTA_ERROR
            : execResult.clusterUnavailable
              ? CLUSTER_UNAVAILABLE_ERROR
              : WORKER_INTERRUPTED_ERROR,
        );
      }
      const interrupted = execResult.interrupted === true;
      interruptedRun = interrupted;

      execResult.stdout = redactConsoleText(
        execResult.stdout,
        redactionSecrets,
      );
      execResult.stderr = redactConsoleText(
        execResult.stderr,
        redactionSecrets,
      );
      execResult.error = redactConsoleText(execResult.error, redactionSecrets);

      const timedOut = execResult.timedOut;
      const exitCode = execResult.exitCode;
      if (timedOut) {
        this.logger.warn(
          `[${runId}] k6 execution exceeded timeout of ${executionTimeoutMs}ms. Attempting graceful cleanup.`,
        );
      }

      // 5. Read summary file (extracted from container)
      let summaryPath = path.join(extractedReportsDir, summaryFileName);
      if (!(await pathExists(summaryPath))) {
        const fallbackSummary = await findFirstFileByNames(
          extractedReportsDir,
          [summaryFileName],
        );
        if (fallbackSummary) {
          this.logger.debug(
            `[${runId}] Located k6 summary at fallback path ${fallbackSummary}`,
          );
          summaryPath = fallbackSummary;
        }
      }
      let summary: Record<string, unknown> | null = null;
      let summaryUnreadable = false;
      try {
        const file = await fs.readFile(summaryPath);
        summaryUnreadable = true;
        if (file.length > MAX_SUMMARY_BYTES)
          throw new Error('The JSON file is too large');
        summary = toK6Summary(parseRunJson(file, MAX_SUMMARY_VALUES));
        summaryUnreadable = summary === null;
      } catch (error) {
        // A JSON parse error quotes the customer-produced summary.
        this.logger.warn(
          `[${runId}] ${timedOut ? 'Summary not available before timeout' : 'Failed to read summary.json'} (${error instanceof Error ? error.name : typeof error})`,
        );
        this.logger.warn(
          `[run-output] [${runId}] summary.json read error: ${getErrorMessage(error)}`,
        );
      }

      // 5. HTML report is extracted from container
      // Verify that k6 generated the HTML report when execution finished normally
      const reportDir = path.join(extractedReportsDir, reportDirName);
      await fs.mkdir(reportDir, { recursive: true });
      const htmlReportPath = path.join(reportDir, htmlReportFileName);
      let exportedHtmlPath = path.join(reportDir, htmlExportFileName);

      if (!(await pathExists(exportedHtmlPath))) {
        const fallbackHtml = await findFirstFileByNames(extractedReportsDir, [
          htmlExportFileName,
          htmlReportFileName,
        ]);
        if (fallbackHtml) {
          this.logger.debug(
            `[${runId}] Located k6 HTML export at fallback path ${fallbackHtml}`,
          );
          exportedHtmlPath = fallbackHtml;
        }
      }

      if (await pathExists(exportedHtmlPath)) {
        if (exportedHtmlPath !== htmlReportPath) {
          try {
            await fs.copyFile(exportedHtmlPath, htmlReportPath);
          } catch (moveError) {
            this.logger.debug(
              `[${runId}] Failed to copy HTML report to ${htmlReportPath}: ${getErrorMessage(moveError)}`,
            );
            try {
              await fs.rename(exportedHtmlPath, htmlReportPath);
            } catch (renameError) {
              this.logger.debug(
                `[${runId}] Skipping HTML rename step: ${getErrorMessage(renameError)}`,
              );
            }
          }
        }
      }
      let hasHtmlReport = false;
      try {
        await fs.access(htmlReportPath);
        hasHtmlReport = true;
        this.logger.debug(
          `[${runId}] HTML report generated by k6 web-dashboard`,
        );
      } catch (error) {
        const message = `[${runId}] HTML report not generated by k6 web-dashboard at ${htmlReportPath}: ${getErrorMessage(error)}`;
        if (timedOut) {
          this.logger.warn(message);
        } else if (exitCode !== 0) {
          this.logger.warn(
            `${message} (execution already failed with code ${exitCode})`,
          );
        } else {
          this.logger.warn(
            `${message} (summary and console artifacts remain available)`,
          );
        }
      }

      // The dashboard may write no HTML export (a very short run has none; a timeout or kill can too).
      // k6 still writes summary.json: render it as the run's report instead.
      if (!hasHtmlReport && summary) {
        try {
          const summaryHtml = renderK6SummaryReportHtml(summary);
          // The app opens report.html (a normal k6 report dir holds both names).
          await fs.writeFile(htmlReportPath, summaryHtml, 'utf8');
          await fs.writeFile(
            path.join(reportDir, htmlExportFileName),
            summaryHtml,
            'utf8',
          );
          // Only advertise the report once both names exist: the app opens report.html.
          hasHtmlReport = true;
          this.logger.warn(
            `[${runId}] k6 web-dashboard wrote no HTML report; using the summary report`,
          );
        } catch (error) {
          this.logger.warn(
            `[${runId}] Failed to write the summary report: ${getErrorMessage(error)}`,
          );
        }
      }

      // 5c. Console output is already persisted by executeK6InContainer
      // Just get the path for later use
      const consolePath = path.join(extractedReportsDir, 'console.log');

      // 6. Prepare artifacts for upload (organize files in report directory)
      await fs.mkdir(reportDir, { recursive: true });

      const targetSummaryPath = path.join(reportDir, 'summary.json');
      try {
        await fs.rename(summaryPath, targetSummaryPath);
      } catch (error) {
        this.logger.warn(
          `[${runId}] Failed to move summary.json into report directory: ${getErrorMessage(error)}`,
        );
        try {
          await fs.copyFile(summaryPath, targetSummaryPath);
        } catch (copyError) {
          this.logger.warn(
            `[${runId}] Failed to copy summary.json into report directory: ${getErrorMessage(copyError)}`,
          );
        }
      }

      const reportConsolePath = path.join(reportDir, 'console.log');
      try {
        await fs.rename(consolePath, reportConsolePath);
      } catch (error) {
        this.logger.warn(
          `[${runId}] Failed to move console.log into report directory: ${getErrorMessage(error)}`,
        );
        try {
          await fs.copyFile(consolePath, reportConsolePath);
        } catch (copyError) {
          this.logger.warn(
            `[${runId}] Failed to copy console.log into report directory: ${getErrorMessage(copyError)}`,
          );
        }
      }

      // HTML report is already in the extracted directory

      // 7. Upload extracted reports to S3
      // Use k6_job bucket for scheduled jobs, k6_test bucket for playground runs
      const entityType = task.jobId ? 'k6_job' : 'k6_test';
      const s3KeyPrefix = `${runId}`;
      const bucket = this.s3Service.getBucketForEntityType(entityType);

      let baseUrl: string | null = null;
      let reportStored = false;
      let indexStored = false;
      let summaryStored = false;
      let consoleStored = false;
      try {
        // Drop anything the script wrote that is not an expected k6 artifact, before scrubbing reads it.
        await pruneK6Output(extractedReportsDir);
        // Fail closed: a scrub error aborts the upload.
        await scrubSecretsFromReportDir(extractedReportsDir, redactionSecrets);
        const uploaded = await this.s3Service.uploadDirectory(
          extractedReportsDir,
          s3KeyPrefix,
          bucket,
        );
        // A few files may fail, so each link asks for its own file. The k6 view opens report.html, every other report link its copy index.html.
        const stored = (name: string) =>
          uploaded.includes(`${s3KeyPrefix}/${reportDirName}/${name}`);
        reportStored = hasHtmlReport && stored(htmlExportFileName);
        indexStored = stored(htmlReportFileName);
        summaryStored = stored(summaryFileName);
        consoleStored = stored('console.log');
        baseUrl = this.s3Service.getBaseUrlForEntity(entityType, runId);
      } catch (uploadError) {
        // The load test ran and its summary is in memory: keep the result, without links that open nothing.
        this.logger.error(
          `[${runId}] Failed to store the k6 report: ${getErrorMessage(uploadError)}`,
        );
      }

      const reportUrl =
        baseUrl && reportStored ? `${baseUrl}/index.html` : null;
      const summaryUrl =
        baseUrl && summaryStored ? `${baseUrl}/summary.json` : null;
      const consoleUrl =
        baseUrl && consoleStored ? `${baseUrl}/console.log` : null;

      // 7. Determine pass/fail by checking actual threshold results in summary.json
      // K6's exit code doesn't always accurately reflect threshold status
      // Check each metric's thresholds to see if any failed (ok: false)
      // Fall back to exit code if summary is missing (indicates k6 crash)
      const thresholdsPassed = this.checkThresholdsFromSummary(
        summary,
        timedOut,
        exitCode,
      );

      // Check if any validation checks failed
      const metrics = summary?.metrics as
        Record<string, Record<string, number>> | undefined;
      const checksFailed = timedOut
        ? false
        : metrics?.checks?.fails
          ? metrics.checks.fails > 0
          : false;

      // Test passes only if BOTH thresholds pass AND all checks pass without a timeout
      const overallSuccess =
        !timedOut &&
        !interrupted &&
        !summaryUnreadable &&
        thresholdsPassed &&
        !checksFailed;

      // A non-zero exit with no summary is an execution error even when stderr was empty.
      const executionError =
        (summary && !timedOut && !interrupted && !execResult.cancelled
          ? // Threshold names and URL tags come from the script, so they can hold a secret.
            k6FailureReason(
              summary,
              exitCode,
              (text) => redactConsoleText(text, redactionSecrets) ?? '',
            )
          : null) ||
        // 99 is k6's code for crossed thresholds, whose names are in the summary.
        (summaryUnreadable &&
        [0, 99].includes(exitCode) &&
        !timedOut &&
        !interrupted &&
        !execResult.cancelled
          ? SUMMARY_UNREADABLE_ERROR
          : null) ||
        execResult.error ||
        (!summary && !execResult.cancelled && exitCode !== 0
          ? `k6 exited with code ${exitCode} before producing a summary`
          : null);

      finalResult = {
        success: overallSuccess,
        cancelled: execResult.cancelled,
        interrupted,
        containerStarted,
        timedOut,
        runId,
        durationMs: Date.now() - startTime,
        billableMs: totalBillableMs,
        billingVirtualUsers,
        // Stored with the run, so it is masked like the uploaded summary.json.
        summary: scrubJson(summary, redactionSecrets, K6_SUMMARY_FIELDS),
        thresholdsPassed,
        reportUrl,
        summaryUrl,
        consoleUrl,
        logsUrl: consoleUrl,
        consoleOutput: execResult.stdout || null,
        error: executionError,
      };

      // Store report metadata so the app can proxy the report via /api/test-results
      // Determine the correct status:
      // - 'passed': test ran successfully, all thresholds/checks passed
      // - 'failed': test ran but thresholds breached or checks failed
      // - 'error': execution error (infrastructure issue, Docker not available, timeout, etc.)
      // Note: timedOut is a standalone condition since execResult.error might be null for timeouts
      const isExecutionError =
        !overallSuccess &&
        (timedOut || interrupted || (!summary && executionError));
      const reportStatus = overallSuccess
        ? 'passed'
        : isExecutionError
          ? 'error'
          : 'failed';
      try {
        await this.dbService.storeReportMetadata({
          entityId: runId,
          entityType,
          reportPath: `${s3KeyPrefix}/report`,
          status: reportStatus,
          // The app links the report from this. It finds the other files through the URLs on the run.
          s3Url: baseUrl && indexStored ? `${baseUrl}/index.html` : undefined,
        });
      } catch (metadataError) {
        this.logger.warn(
          `[${runId}] Failed to store report metadata: ${getErrorMessage(metadataError)}`,
        );
      }

      if (timedOut) {
        this.logger.warn(
          `[${runId}] k6 execution timed out after ${executionTimeoutMs}ms`,
        );
      } else {
        const statusMsg = overallSuccess ? 'PASSED' : 'FAILED';
        const details: string[] = [];
        if (!thresholdsPassed) details.push('thresholds breached');
        if (checksFailed) details.push('checks failed');
        const detailStr = details.length > 0 ? ` (${details.join(', ')})` : '';
        this.logger.log(`[${runId}] k6 completed: ${statusMsg}${detailStr}`);
      }
    } catch (error) {
      this.logger.error(
        `[${runId}] k6 failed: ${getErrorMessage(error)}`,
        getErrorStack(error),
      );

      finalResult = {
        success: false,
        timedOut: false,
        runId,
        durationMs: Date.now() - startTime,
        billableMs: totalBillableMs,
        billingVirtualUsers,
        summary: null,
        thresholdsPassed: false,
        reportUrl: null,
        summaryUrl: null,
        consoleUrl: null,
        logsUrl: null,
        consoleOutput: null,
        error: getErrorMessage(error),
      };

      // After the container started, a retry would run the test again against the customer's target.
      // Not metered (no billable time attached): the customer has nothing for this run.
      if (
        (containerStarted || totalBillableMs > 0) &&
        !(error instanceof UnrecoverableError)
      ) {
        throw interruptedRun
          ? new RunInterruptedError(WORKER_INTERRUPTED_ERROR)
          : new UnrecoverableError(
              `k6 finished but its results could not be saved: ${getErrorMessage(error)}`,
            );
      }
      throw attachBillableMs(error, totalBillableMs, billingVirtualUsers);
    } finally {
      this.activeK6Runs.delete(uniqueRunId);

      // Clean up extracted reports directory (OS temp directory)
      try {
        await fs.rm(extractedReportsDir, { recursive: true, force: true });
        this.logger.debug(`[${runId}] Cleaned up extracted reports directory`);
      } catch (cleanupError) {
        this.logger.warn(
          `[${runId}] Failed to cleanup extracted reports directory: ${getErrorMessage(cleanupError)}`,
        );
      }
    }

    return finalResult;
  }

  /**
   * Allocate a free port for the k6 web dashboard, probing to avoid clashes with lingering listeners.
   */
  private async allocateDashboardPort(runId: string): Promise<number> {
    const range = Math.max(this.dashboardPortRange, 1);
    const maxAttempts = range * 2;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let candidate = this.nextWebDashboardPort;

      if (
        candidate >= this.dashboardPortStart + range ||
        candidate < this.dashboardPortStart
      ) {
        candidate = this.dashboardPortStart;
      }

      this.nextWebDashboardPort =
        candidate + 1 >= this.dashboardPortStart + range
          ? this.dashboardPortStart
          : candidate + 1;

      if (this.allocatedDashboardPorts.has(candidate)) {
        continue;
      }

      const available = await this.isPortAvailable(candidate);
      if (available) {
        this.allocatedDashboardPorts.add(candidate);
        this.logger.debug(
          `[${runId}] Allocated k6 web dashboard port ${candidate}`,
        );
        return candidate;
      }
    }

    throw new Error(
      `[${runId}] Unable to allocate a free port for k6 web dashboard. Verify that ports ${this.dashboardPortStart}-${this.dashboardPortStart + range - 1} are available.`,
    );
  }

  private releaseDashboardPort(port?: number): void {
    if (typeof port === 'number') {
      this.allocatedDashboardPorts.delete(port);
    }
  }

  private async isPortAvailable(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const tester = net.createServer();
      tester.unref();

      tester.once('error', () => {
        tester.close(() => resolve(false));
      });

      tester.once('listening', () => {
        tester.close(() => resolve(true));
      });

      tester.listen(port, this.dashboardBindAddress);
    });
  }

  private async delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Execute k6 binary in secure container with inline script
   * IMPORTANT: Container execution is mandatory for security
   */
  private async executeK6Binary(
    args: string[],
    scriptContent: string,
    extractToHost: string,
    runId: string,
    uniqueRunId: string,
    overrideEnv: Record<string, string> = {},
    timeoutMs?: number,
    dashboardPort?: number,
    additionalFiles?: Record<string, string>,
    hardDeadlineMs?: number,
    expiresAtMs?: number,
    /** Limited (trial) run: the VU cap and how long k6 may generate load. */
    limits?: { maxVus: number; workloadMs: number },
  ): Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
    error: string | null;
    timedOut: boolean;
    cancelled?: boolean;
    interrupted?: boolean;
    capacityExhausted?: boolean;
    clusterUnavailable?: boolean;
    started?: boolean;
    billableMs?: number;
    billingVirtualUsers?: number;
  }> {
    const _startTime = Date.now();
    const allocation = createK6AllocationTracker();
    let stopReason: string | undefined;
    let workloadTimer: NodeJS.Timeout | undefined;
    const stopRun = (reason: string) => {
      if (stopReason) return;
      stopReason = reason;
      this.logger.warn(`[${runId}] ${reason}; stopping the run`);
      this.containerExecutorService.abortRun(runId);
    };
    let observedBillableMs = 0;
    this.logger.log(`[${runId}] Executing in container: k6 ${args.join(' ')}`);
    this.logger.debug(
      `[${runId}] k6 environment override keys: ${Object.keys(overrideEnv).join(', ')}`,
    );

    // Note: No validation of shell command arguments here
    // The args will be part of a shell script generated by ContainerExecutorService
    // which handles its own validation and escaping

    try {
      // Find the script filename from args (first arg after "run" or first .js file)
      let scriptFileName = 'test.js'; // default
      const runIndex = args.indexOf('run');
      if (runIndex !== -1 && args.length > runIndex + 1) {
        // Next arg after "run" is usually the script
        const candidate = args[runIndex + 1];
        if (!candidate.startsWith('-')) {
          scriptFileName = path.basename(candidate);
        }
      }

      // Track the run start
      this.activeK6Runs.set(uniqueRunId, {
        pid: 0, // Container execution doesn't give us direct PID
        startTime: Date.now(),
        runId,
        dashboardPort,
      });

      this.logger.debug(
        `[${runId}] Using container-only execution with inline script: ${scriptFileName}`,
      );

      // Create report directory structure inside container before execution
      // K6_WEB_DASHBOARD_EXPORT requires the parent directory to exist
      // Also ensure the K6 output directory exists for metrics/summary files
      const directoriesToEnsure = new Set<string>(['/tmp', this.K6_OUTPUT_DIR]);
      const webDashboardExportPath = overrideEnv.K6_WEB_DASHBOARD_EXPORT;
      if (webDashboardExportPath) {
        const exportDir = webDashboardExportPath.endsWith('.html')
          ? path.dirname(webDashboardExportPath)
          : webDashboardExportPath;
        directoriesToEnsure.add(exportDir);
      }

      // Execute in container with inline script
      const runtimeSecrets = withEncodedSecretsBlob(
        this.decodeSecretsFromRuntimeEnv(overrideEnv),
        overrideEnv,
      );
      const consoleStream = createSecretStream(
        runtimeSecrets,
        limitLiveOutput(async (text) => {
          try {
            await this.redisService
              .getClient()
              .publish(`k6:run:${runId}:console`, text);
          } catch (error) {
            this.logger.warn(
              `[${runId}] Failed to publish streaming chunk: ${getErrorMessage(error)}`,
            );
          }
        }),
      );
      const containerResult =
        await this.containerExecutorService.executeInContainer(
          null, // No host script path - using inline content
          ['k6', ...args],
          {
            runId, // Pass runId for cancellation tracking
            inlineScriptContent: scriptContent,
            inlineScriptFileName: scriptFileName,
            additionalFiles,
            ensureDirectories: Array.from(directoriesToEnsure),
            extractFromContainer: this.K6_OUTPUT_DIR, // Only extract K6 output dir (avoids node-compile-cache and other junk)
            extractToHost: extractToHost, // To OS temp directory
            timeoutMs: timeoutMs || this.testExecutionTimeoutMs,
            hardDeadlineMs,
            expiresAtMs,
            env: {
              ...overrideEnv,
              K6_NO_COLOR: '1', // Disable ANSI colors
            },
            // Do NOT set workingDir here — the container executor defaults to
            // /worker which is correct.  Setting '/tmp' would cause
            // rewriteHostPathsForContainer() to treat every /tmp/… path as a
            // host-local worker path and rewrite it to /worker/…, breaking
            // all script and output paths.
            memoryLimitMb: 1536, // 1.5GB for k6 (reduced for 2 concurrent executions)
            cpuLimit: 1.0, // 1.0 CPU for load testing on Medium instances
            networkMode: 'bridge', // k6 needs network access
            autoRemove: false, // Don't auto-remove - we need to extract files first
            image: this.k6DockerImage, // Use K6-specific Docker image
            onStdoutChunk: (chunk) => {
              allocation.write(chunk);
              const allocated = allocation.value();
              if (limits && allocated !== undefined) {
                if (allocated > limits.maxVus)
                  stopRun(
                    `Trial load tests are limited to ${limits.maxVus} virtual users`,
                  );
                // The reserved time counts from k6's first progress line, so pod startup and report
                // export keep their own headroom without generating unmetered load.
                workloadTimer ??= setTimeout(
                  () =>
                    stopRun(
                      'The trial load-testing allowance ran out during the run',
                    ),
                  limits.workloadMs,
                );
              }
              return consoleStream.write(chunk);
            },
          },
        );

      observedBillableMs = containerResult.billableMs ?? 0;
      await consoleStream.flush();

      // Clean up active runs tracking
      this.activeK6Runs.delete(uniqueRunId);

      const timedOut = containerResult.timedOut;

      // The live stream may have dropped lines; the saved output has them, unless it was cut too.
      if (allocation.value() === undefined && !containerResult.stdoutTruncated)
        allocation.write(`\n${containerResult.stdout}\n`);
      // Loading the script and setup() use one virtual user. Without this evidence the usage stays unknown.
      const stoppedBeforeLoad =
        k6StoppedBeforeLoad(
          `${containerResult.stdout}\n${containerResult.stderr}`,
        ) &&
        !containerResult.stdoutTruncated &&
        !timedOut &&
        !containerResult.cancelled &&
        !containerResult.interrupted;
      const billingVirtualUsers =
        allocation.value() ?? (stoppedBeforeLoad ? 1 : undefined);
      // A run stopped by a trial limit never counts as passed, even if k6 exited cleanly first.
      const exitCode =
        stopReason && containerResult.exitCode === 0
          ? 1
          : containerResult.exitCode;
      const stdout = redactConsoleText(
        containerResult.stdout,
        runtimeSecrets,
        containerResult.stdoutTruncated,
      );
      const stderr = redactConsoleText(containerResult.stderr, runtimeSecrets);
      if (workloadTimer) clearTimeout(workloadTimer);
      const redactedError =
        stopReason ?? redactConsoleText(containerResult.error, runtimeSecrets);

      // Persist stdout + stderr to console.log so it can be fetched/archived later
      try {
        const combinedLog =
          (stdout || '') + (stderr ? `\n\n[stderr]\n${stderr}`.trimEnd() : '');
        await fs.writeFile(
          path.join(extractToHost, 'console.log'),
          combinedLog,
          'utf-8',
        );
      } catch (err) {
        this.logger.warn(
          `[${runId}] Failed to write console.log: ${getErrorMessage(err)}`,
        );
      }

      // Note: stdout was already streamed via onStdoutChunk callback during execution
      // No need to publish again - it would cause duplicate output in the UI

      const exitDescription = timedOut
        ? `terminated after exceeding timeout (${timeoutMs ?? 'unknown'}ms)`
        : `exited with code: ${exitCode}`;

      if (timedOut || exitCode !== 0) {
        this.logger.warn(`[${runId}] k6 ${exitDescription}`);
      } else {
        this.logger.log(`[${runId}] k6 ${exitDescription}`);
      }

      // Log stderr if present
      if (stderr) {
        if (exitCode !== 0) {
          this.logger.error(`[${runId}] k6 stderr output:\n${stderr}`);
        } else {
          this.logger.debug(`[${runId}] k6 stderr output:\n${stderr}`);
        }
      }

      // Note: Container executor already logs the full stdout output
      // No need to log it again here to avoid duplication

      return {
        exitCode,
        stdout,
        stderr,
        // Stopped by a trial limit: a failed run, not a user cancellation.
        cancelled: containerResult.cancelled && !stopReason,
        interrupted: containerResult.interrupted,
        capacityExhausted: containerResult.capacityExhausted,
        clusterUnavailable: containerResult.clusterUnavailable,
        started: containerResult.started,
        billableMs: containerResult.billableMs ?? 0,
        billingVirtualUsers,
        error: redactedError || null,
        timedOut,
      };
    } catch (error) {
      if (workloadTimer) clearTimeout(workloadTimer);
      this.activeK6Runs.delete(uniqueRunId);
      // The message is returned to the run as stderr, so it stays off untagged lines.
      this.logger.error(
        `[${runId}] k6 container execution error (${error instanceof Error ? error.name : typeof error})`,
      );
      this.logger.error(
        `[run-output] [${runId}] k6 container execution error: ${getErrorMessage(error)}`,
      );

      return {
        exitCode: 1,
        billableMs: Math.max(observedBillableMs, getBillableMs(error)),
        billingVirtualUsers: allocation.value(),
        stdout: '',
        stderr: getErrorMessage(error),
        error: getErrorMessage(error),
        timedOut: false,
      };
    }
  }

  /**
   * Check if thresholds passed by examining the summary.json structure and k6 exit code.
   * K6 exit code 99 definitively indicates threshold failure.
   * @param summary The K6 summary object from summary.json
   * @param timedOut Whether the execution timed out
   * @param exitCode The k6 process exit code (99 = threshold failure)
   * @returns true if all thresholds passed, false otherwise
   */
  private checkThresholdsFromSummary(
    summary: Record<string, unknown> | null,
    timedOut: boolean,
    exitCode: number,
  ): boolean {
    // If timed out, thresholds are considered failed
    if (timedOut) {
      this.logger.debug('Thresholds failed: execution timed out');
      return false;
    }

    // A summary can survive a crash; every nonzero exit still means failure.
    if (exitCode !== 0) {
      this.logger.debug(`Thresholds failed: k6 exit code ${exitCode}`);
      return false;
    }

    // If no summary or metrics, fall back to exit code
    // Missing summary indicates k6 crashed (syntax error, missing module, etc.)
    if (!summary || !summary.metrics) {
      // Exit code 0 means success, non-zero means failure
      const passed = exitCode === 0;
      this.logger.debug(
        `Thresholds ${passed ? 'passed' : 'failed'}: no summary available, using exit code ${exitCode}`,
      );
      return passed;
    }

    // Check each metric's thresholds for failures
    // Each threshold has an "ok" property: true=passed, false=failed
    const summaryMetrics = summary.metrics as Record<string, unknown>;
    for (const metric of Object.values(summaryMetrics)) {
      if (!metric || typeof metric !== 'object') {
        continue;
      }

      const metricData = metric as Record<string, unknown>;
      const thresholds = metricData.thresholds;

      // If this metric has thresholds, check if any failed
      if (thresholds && typeof thresholds === 'object') {
        for (const threshold of Object.values(
          thresholds as Record<string, unknown>,
        )) {
          const thresholdData = threshold as Record<string, unknown> | null;
          // If ok is false, this threshold failed
          if (thresholdData && thresholdData.ok === false) {
            // No names: they come from the script and can hold a secret.
            this.logger.warn('A k6 threshold failed');
            return false;
          }
        }
      }
    }

    // All thresholds passed (or no thresholds defined)
    this.logger.debug('All thresholds passed');
    return true;
  }

  private buildVariableRuntimeEnv(
    variables: Record<string, string>,
    secrets: Record<string, string>,
    filePaths?: Record<string, string>,
  ): Record<string, string> {
    const env: Record<string, string> = {
      SUPERCHECK_VARIABLES_B64: Buffer.from(
        JSON.stringify(variables ?? {}),
      ).toString('base64'),
      SUPERCHECK_SECRETS_B64: Buffer.from(
        JSON.stringify(secrets ?? {}),
      ).toString('base64'),
      SUPERCHECK_FILES_B64: Buffer.from(
        JSON.stringify(filePaths ?? {}),
      ).toString('base64'),
    };
    return env;
  }

  private decodeSecretsFromRuntimeEnv(
    env: Record<string, string>,
  ): Record<string, string> {
    // Internal: SUPERCHECK_SECRETS_B64 is injected by the worker into the run environment; not an operator setting.
    const encodedSecrets = env.SUPERCHECK_SECRETS_B64;
    if (!encodedSecrets) {
      return {};
    }

    try {
      const parsed = JSON.parse(
        Buffer.from(encodedSecrets, 'base64').toString('utf8'),
      ) as unknown;

      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
      }

      const secrets: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          secrets[key] = value;
        }
      }

      return secrets;
    } catch {
      // Best-effort decode for redaction only; ignore malformed values.
      return {};
    }
  }

  private injectK6VariableRuntimeHelpers(script: string): string {
    // k6/encoding import is injected at the top of the script (see bottom of method)
    // so __scB64Decode is available as the native k6 base64 decoder.
    const helperCode = `
function __scInstallHelpers() {
const __scEnv = (typeof __ENV !== 'undefined' && __ENV)
  ? __ENV
  : ((typeof process !== 'undefined' && process.env) ? process.env : {});

function __scParseMap(key) {
  try {
    const encoded = __scEnv[key];
    if (!encoded) return {};
    return JSON.parse(__scBase64Decode(encoded)) || {};
  } catch (_) {
    return {};
  }
}

function __scBase64Decode(value) {
  // k6 native encoding (most reliable in k6's Sobek/GoJA runtime).
  // The import 'k6/encoding' is injected at the top of the script.
  if (typeof __scB64Decode === 'function') {
    return __scB64Decode(value, 'std', 's');
  }

  // Node.js Buffer — skip in k6 runtime where a non-functional polyfill may exist.
  if (typeof __ENV === 'undefined' && typeof Buffer !== 'undefined') {
    return Buffer.from(value, 'base64').toString('utf8');
  }

  if (typeof atob === 'function') {
    const binary = atob(value);

    if (typeof TextDecoder !== 'undefined') {
      const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
      return new TextDecoder('utf-8').decode(bytes);
    }

    // Fallback for runtimes without TextDecoder: percent-encode bytes and decode as UTF-8
    let escaped = '';
    for (let i = 0; i < binary.length; i++) {
      escaped += '%' + binary.charCodeAt(i).toString(16).padStart(2, '0');
    }
    return decodeURIComponent(escaped);
  }

  throw new Error('No base64 decoder available in runtime');
}

const __scVariables = __scParseMap('SUPERCHECK_VARIABLES_B64');
const __scSecrets = __scParseMap('SUPERCHECK_SECRETS_B64');

globalThis.getVariable = function getVariable(key, options = {}) {
  const value = __scVariables[key];

  if (value === undefined) {
    if (options.required) {
      throw new Error(\`Required variable '\${key}' is not defined\`);
    }
    return options.default !== undefined ? options.default : '';
  }

  if (options.type === 'number') {
    const num = Number(value);
    if (Number.isNaN(num)) {
      throw new Error(\`Variable '\${key}' cannot be converted to number: \${value}\`);
    }
    return num;
  }

  if (options.type === 'boolean') {
    return String(value).toLowerCase() === 'true' || String(value) === '1';
  }

  return value;
};

globalThis.getSecret = function getSecret(key, options = {}) {
  const value = __scSecrets[key];

  if (value === undefined) {
    if (options.required) {
      throw new Error(\`Required secret '\${key}' is not defined\`);
    }
    return options.default !== undefined ? options.default : '';
  }

  if (options.type === 'number') {
    const num = Number(value);
    if (Number.isNaN(num)) {
      throw new Error(\`Secret '\${key}' cannot be converted to number\`);
    }
    return num;
  }

  if (options.type === 'boolean') {
    return String(value).toLowerCase() === 'true' || String(value) === '1';
  }

  return value;
};

const __scFiles = __scParseMap('SUPERCHECK_FILES_B64');
const __scTmpDir = (__scEnv.TMPDIR || __scEnv.TMP || '/tmp').replace(/\\/+$/, '');

globalThis.getFile = function getFile(key) {
  const filePath = __scFiles[key];
  if (filePath === undefined) {
    throw new Error(\`File variable '\${key}' is not defined. Make sure you have created a file-type variable with this key.\`);
  }
  return __scTmpDir + '/' + filePath;
};
}
`;

    // Inject k6/encoding import for reliable base64 decoding in k6's Sobek runtime.
    // k6 v1.x exposes a non-functional Buffer polyfill that silently breaks
    // Buffer.from(value, 'base64'), so we use k6's native b64decode instead.
    const k6EncodingImport = `import { b64decode as __scB64Decode } from 'k6/encoding';`;

    // On the script's first line, with the helpers hoisted from below it: errors keep the user's own line numbers, and
    // the script itself is never searched for its import block.
    return `${k6EncodingImport} __scInstallHelpers(); ${script}\n${helperCode}`;
  }

  /**
   * Get active k6 runs count (for monitoring)
   */
  getActiveRunsCount(): number {
    return this.activeK6Runs.size;
  }

  /**
   * Get active k6 runs details (for monitoring)
   */
  getActiveRuns(): Array<{ runId: string; pid: number; duration: number }> {
    const now = Date.now();
    return Array.from(this.activeK6Runs.entries()).map(
      ([, { pid, startTime, runId }]) => {
        return {
          runId,
          pid,
          duration: now - startTime,
        };
      },
    );
  }
}
