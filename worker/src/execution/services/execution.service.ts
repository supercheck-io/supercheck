import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs/promises';
import { existsSync } from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import { S3Service } from './s3.service';
import { DbService } from './db.service';
import { RedisService } from './redis.service';
import { ReportUploadService } from '../../common/services/report-upload.service';
import {
  ContainerExecutorService,
  CLUSTER_UNAVAILABLE_ERROR,
  EXECUTION_QUOTA_ERROR,
  WORKER_INTERRUPTED_ERROR,
} from '../../common/security/container-executor.service';
import {
  CancellationService,
  RUN_CANCELLATION_MARKER,
} from '../../common/services/cancellation.service';
import { RequirementCoverageService } from './requirement-coverage.service';
import {
  filterSecretVariablesToUsedKeys,
  filterFileVariablesToUsedKeys,
} from '../../common/utils/script-analysis';
import {
  consoleRedactor,
  createSecretStream,
  redactConsoleText,
  stripAnsi,
  withEncodedSecretsBlob,
} from '../../common/utils/secret-stream';
import { limitLiveOutput } from '../../common/utils/live-output-limit';
import { parseRunJson } from '../../common/utils/run-json';
import { decodeStoredTestScript } from '../../common/utils/test-script';
import {
  ExecutionAdmissionService,
  type ExecutionReservation,
  LIMITED_RUN_OVERHEAD_MS,
  ExecutionCapacityError,
} from './execution-admission.service';
import { UnrecoverableError } from 'bullmq';
import {
  agentMetadata,
  readAgentSummaries,
  type AgentTestSummary,
} from './agent-summary';
import { attachBillableMs } from '../../common/billable-ms';
import { VariableResolverService } from '../../common/services/variable-resolver.service';
import { parsePositiveIntEnv } from '../../common/utils/positive-int-env';
import {
  TestResult,
  TestExecutionResult,
  TestExecutionTask,
  JobExecutionTask,
  PlaywrightReport,
  PlaywrightTestEntry,
  PlaywrightTestResult,
} from '../interfaces';

// Helper function to check if running on Windows
export const isWindows = process.platform === 'win32';

/** A runner that exits 0 without a report. */
export const NO_REPORT_ERROR =
  'The tests ended without writing a report. A script that calls process.exit() can cause this.';

/** A report is there, but it is broken or over the limits of `parseRunJson`. */
export const REPORT_UNREADABLE_ERROR =
  'The report of this run is damaged or too large, so its result could not be read.';

/** Why a job failed although no test did. */
export function testsNotRunError(names: string[]): string {
  // On one line, or the run page and alerts would not show it on Cloud.
  const shown = names.slice(0, 5).join(', ').replace(/\s+/g, ' ');
  const more = names.length > 5 ? ` and ${names.length - 5} more` : '';
  return `No test found in the script of: ${shown}${more}`;
}

// Gets the content type based on file extension (simple version)
export function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html';
    case '.css':
      return 'text/css';
    case '.js':
      return 'application/javascript';
    case '.json':
      return 'application/json';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.svg':
      return 'image/svg+xml';
    case '.txt':
      return 'text/plain';
    default:
      return 'application/octet-stream';
  }
}

/** Extra pod time after a single test's own limit, so its report is still written and exported. */
const REPORT_EXPORT_GRACE_MS = 60_000;

// Interface defining the result from the internal _executePlaywright function
interface PlaywrightExecutionResult {
  success: boolean;
  cancelled?: boolean;
  interrupted?: boolean;
  timedOut?: boolean;
  capacityExhausted?: boolean;
  clusterUnavailable?: boolean;
  runnerFault?: 'cluster' | 'output';
  started?: boolean;
  error: string | null;
  stdout: string;
  stderr: string;
  executionTimeMs?: number; // Actual execution time in milliseconds
  billableMs?: number; // Container run time evidenced by Kubernetes
}

/** A job result repeats the failure text for each of its tests, and alerts and the run hold it too. */
const MAX_FAILURE_TEXT_CHARS = 1_000;

/** The test id in a job's `NNN-<testId>.spec.ts`. Read once per name: a script can write a very long one. */
const jobTestId = (file: string) =>
  file
    .split(/[\\/]/)
    .pop()
    ?.match(/^\d+-(.+?)(?:\.agent)?\.spec\.ts$/)?.[1];

@Injectable()
export class ExecutionService implements OnModuleDestroy {
  private readonly logger = new Logger(ExecutionService.name);
  private readonly testExecutionTimeoutMs: number;
  private readonly jobExecutionTimeoutMs: number;
  private readonly playwrightConfigPath: string;

  /**
   * Maximum concurrent executions per worker instance.
   *
   * ARCHITECTURE DECISION: This is hardcoded to 1 because:
   *
   * 1. HORIZONTAL SCALING: We scale by adding more worker replicas (WORKER_REPLICAS=2)
   *    rather than running multiple executions in a single worker. This provides:
   *    - Better resource isolation (each test gets dedicated CPU/memory)
   *    - Simpler failure handling (one test failure doesn't affect others)
   *    - More predictable performance (no resource contention)
   *
   * 2. CONTAINER RESOURCES: Each test container uses 1.5 CPU and 2GB RAM
   *    (default for 2 vCPU / 4GB servers). Running multiple Playwright
   *    instances in parallel would cause:
   *    - Memory pressure and OOM kills
   *    - CPU contention affecting test reliability
   *    - Video/trace recording failures
   *
   * 3. PLAYWRIGHT PARALLELIZATION: Playwright's --workers flag controls test-level
   *    parallelism WITHIN a single execution. We use 1 worker (see playwright.config.js)
   *    which is optimal for 2GB container. For faster execution on larger servers,
   *    set PLAYWRIGHT_WORKERS=2 and increase container resources.
   *
   * To increase capacity: docker compose up -d --scale worker=4 (not this value)
   */
  private readonly maxConcurrentExecutions = 1;

  private readonly containerCpuLimit: number;
  private readonly containerMemoryLimitMb: number;
  private readonly memoryThresholdMB = 2048; // 2GB memory threshold (matches container limit)
  private activeExecutions: Map<
    string,
    {
      pid?: number;
      startTime: number;
      memoryUsage: number;
      countsTowardsLimit: boolean;
    }
  > = new Map();
  private memoryCleanupInterval: NodeJS.Timeout;
  private gcInterval: NodeJS.Timeout | undefined;

  /**
   * Refreshes requirement coverage once the run's terminal status is committed, so the
   * linked-test status read sees this run. Best effort: errors are logged, never thrown.
   */
  async updateRequirementCoverageAfterRun(
    task: Pick<JobExecutionTask, 'jobId' | 'organizationId' | 'projectId'>,
    runId: string,
  ): Promise<void> {
    if (!task.jobId || !task.organizationId || !task.projectId) return;
    try {
      await this.requirementCoverageService.updateCoverageAfterJobRun(
        task.jobId,
        task.organizationId,
        task.projectId,
      );
    } catch (err: unknown) {
      this.logger.warn(
        `[${runId}] Failed to update requirement coverage: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  constructor(
    private configService: ConfigService,
    private s3Service: S3Service,
    private dbService: DbService,
    private redisService: RedisService,
    private reportUploadService: ReportUploadService,
    private containerExecutorService: ContainerExecutorService,
    private cancellationService: CancellationService,
    private requirementCoverageService: RequirementCoverageService,
    private variableResolverService: VariableResolverService,
    private admissionService: ExecutionAdmissionService,
  ) {
    // Set timeouts: configurable via env vars with sensible defaults
    // Note: Environment variables are always strings, so we must parse them as numbers
    const testTimeoutEnv = this.configService.get<string>(
      'TEST_EXECUTION_TIMEOUT_MS',
    );
    this.testExecutionTimeoutMs = parsePositiveIntEnv(
      testTimeoutEnv,
      5 * 60 * 1000, // 5 minutes default
    );

    const jobTimeoutEnv = this.configService.get<string>(
      'JOB_EXECUTION_TIMEOUT_MS',
    );
    this.jobExecutionTimeoutMs = parsePositiveIntEnv(
      jobTimeoutEnv,
      60 * 60 * 1000, // 1 hour default
    );

    // Container resource limits (configurable for different deployment environments)
    // Defaults for 2 vCPU / 4GB servers:
    // - Container gets 1.5 CPU, 2GB RAM
    // - Leaves 0.5 CPU, 2GB RAM for worker process + OS
    this.containerCpuLimit = parseFloat(
      this.configService.get<string>('CONTAINER_CPU_LIMIT', '1.5'),
    );
    this.containerMemoryLimitMb = parseInt(
      this.configService.get<string>('CONTAINER_MEMORY_LIMIT_MB', '2048'),
      10,
    );

    // Determine Playwright config path
    const configPath = path.join(process.cwd(), 'playwright.config.js');
    if (!existsSync(configPath)) {
      this.logger.warn(
        'playwright.config.js not found at project root. Playwright might use defaults or fail.',
      );
      // Consider throwing an error if config is mandatory
    }
    this.playwrightConfigPath = configPath;

    // Container-only execution: No host directories needed for test files
    // Test scripts are passed inline to the executor
    // Reports are written to /tmp and extracted via fs.cp
    this.logger.log(
      `Execution mode: Container-only (no host filesystem dependencies)`,
    );
    this.logger.log(
      `Test execution timeout set to: ${this.testExecutionTimeoutMs}ms (${this.testExecutionTimeoutMs / 1000}s)`,
    );
    this.logger.log(
      `Job execution timeout set to: ${this.jobExecutionTimeoutMs}ms (${this.jobExecutionTimeoutMs / 1000}s)`,
    );
    this.logger.log(
      `Using Playwright config (relative): ${path.relative(process.cwd(), this.playwrightConfigPath)}`,
    );

    // Log configuration
    this.logger.log(
      `Concurrent executions per worker: ${this.maxConcurrentExecutions} (scale via WORKER_REPLICAS, not this value)`,
    );
    this.logger.log(
      `Container limits: CPU=${this.containerCpuLimit}, Memory=${this.containerMemoryLimitMb}MB`,
    );
    this.logger.log(`Memory threshold: ${this.memoryThresholdMB}MB`);

    // Container-only execution: No base directory setup required

    // Setup basic memory monitoring
    this.setupMemoryMonitoring();
  }

  /**
   * Counts how many executions currently consume concurrency slots.
   */
  private getActiveConcurrencyCount(): number {
    let count = 0;
    for (const execution of this.activeExecutions.values()) {
      if (execution.countsTowardsLimit !== false) {
        count++;
      }
    }
    return count;
  }

  /**
   * Sets up optimized memory monitoring for reduced CPU usage
   */
  private setupMemoryMonitoring(): void {
    // Reduced frequency memory monitoring - only when needed
    this.memoryCleanupInterval = setInterval(() => {
      // Only monitor if we have active executions
      if (this.activeExecutions.size > 0) {
        this.monitorActiveExecutions();
        void this.performMemoryCleanup();
      }
    }, 300000); // Every 5 minutes instead of 2

    // Less aggressive garbage collection
    if (global.gc) {
      this.gcInterval = setInterval(() => {
        const memUsage = process.memoryUsage();
        const memUsageMB = Math.round(memUsage.heapUsed / 1024 / 1024);

        // Only run GC if memory is critically high and we have active executions
        if (
          memUsageMB > this.memoryThresholdMB * 0.9 &&
          this.activeExecutions.size > 0
        ) {
          global.gc?.();
          this.logger.debug(`Manual GC triggered at ${memUsageMB}MB`);
        }
      }, 600000); // Every 10 minutes instead of 5
    }
  }

  /**
   * Monitors active executions and cleans up stale ones - optimized for lower CPU usage
   */
  private monitorActiveExecutions(): void {
    const now = Date.now();
    const staleTimeout =
      Math.max(this.testExecutionTimeoutMs, this.jobExecutionTimeoutMs) +
      10 * 60 * 1000;

    // Only process if we have executions to monitor
    if (this.activeExecutions.size === 0) {
      return;
    }

    for (const [executionId, execution] of this.activeExecutions.entries()) {
      const runtime = now - execution.startTime;

      if (runtime > staleTimeout) {
        this.logger.warn(
          `Cleaning up stale execution ${executionId} after ${runtime}ms`,
        );

        // Just remove from tracking, don't kill processes
        this.activeExecutions.delete(executionId);
      }
    }

    // Only check memory usage if we have active executions
    const memUsage = process.memoryUsage();
    const memUsageMB = Math.round(memUsage.heapUsed / 1024 / 1024);

    // Only log warnings if memory is critically high
    if (memUsageMB > this.memoryThresholdMB * 1.1) {
      this.logger.warn(
        `Critical memory usage detected: ${memUsageMB}MB (threshold: ${this.memoryThresholdMB}MB)`,
      );
    }

    // Reduce debug logging frequency
    if (this.activeExecutions.size > 0) {
      this.logger.debug(
        `Active executions: ${this.activeExecutions.size}, Memory: ${memUsageMB}MB`,
      );
    }
  }

  /**
   * Performs optimized memory monitoring - only when needed
   * Note: Local file cleanup removed - execution now runs in containers
   */
  private performMemoryCleanup(): void {
    try {
      const memUsage = process.memoryUsage();
      const memUsageMB = Math.round(memUsage.heapUsed / 1024 / 1024);

      // Reduced logging frequency
      if (memUsageMB > this.memoryThresholdMB * 0.9) {
        this.logger.debug(`Memory usage: ${memUsageMB}MB`);
      }
    } catch (error) {
      this.logger.error(
        `Error during memory monitoring: ${(error as Error).message}`,
      );
    }
  }

  /**
   * Runs a single test defined by the task data.
   * Container-only execution: No host filesystem dependencies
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

  async runSingleTest(
    task: TestExecutionTask,
    bypassConcurrencyCheck = false,
    isMonitorExecution = false,
  ): Promise<TestResult> {
    return this.admissionService.run(
      task.organizationId,
      task.runId ?? `test:${crypto.randomUUID()}`,
      'playwright',
      this.testExecutionTimeoutMs,
      (reservation) =>
        this.runSingleTestReserved(
          task,
          bypassConcurrencyCheck,
          isMonitorExecution,
          reservation,
        ),
    );
  }

  private async runSingleTestReserved(
    task: TestExecutionTask,
    bypassConcurrencyCheck = false,
    isMonitorExecution = false,
    reservation?: ExecutionReservation,
  ): Promise<TestResult> {
    if (task.projectId) {
      const resolved =
        await this.variableResolverService.resolveProjectVariables(
          task.projectId,
          [task.code],
        );
      task = {
        ...task,
        variables: resolved.variables,
        secrets: resolved.secrets,
        files: resolved.files,
      };
    }
    const { testId, code } = task;
    const runtimeVariables = task.variables ?? {};
    const runtimeSecrets = task.secrets ?? {};
    const runtimeFiles = task.files ?? {};

    // Filter file variables to only those referenced by getFile()/readFile() in the script,
    // then download from S3 and prepare container paths
    const filteredFiles = filterFileVariablesToUsedKeys(runtimeFiles, [code]);
    const { additionalFiles: fileAdditionalFiles, filePaths } =
      await this.prepareFileVariables(filteredFiles);

    const runtimeEnv = this.buildVariableRuntimeEnv(
      runtimeVariables,
      filterSecretVariablesToUsedKeys(runtimeSecrets, [code]),
      filePaths,
    );
    // Failure text is rebuilt from the report after the container redacts, so redact it here with the encoded map too.
    const redactionSecrets = withEncodedSecretsBlob(runtimeSecrets, runtimeEnv);

    // Check concurrency limits (unless bypassed for monitors)
    if (
      !bypassConcurrencyCheck &&
      this.getActiveConcurrencyCount() >= this.maxConcurrentExecutions
    ) {
      throw new Error(
        `Maximum concurrent executions limit reached: ${this.maxConcurrentExecutions}`,
      );
    }

    this.logger.log(
      `[${testId}] Starting single test execution (container-only).`,
    );

    // Generate unique ID for this run to avoid conflicts in parallel executions
    const uniqueRunId = `${testId}-${crypto.randomUUID().substring(0, 8)}`;
    // For monitor executions, use uniqueRunId to preserve historical reports and separate bucket
    // Run-backed tests own immutable directories, including repeated saved-test executions.
    const executionId = isMonitorExecution ? uniqueRunId : task.runId || testId;
    const s3ReportKeyPrefix = `${executionId}/report`;
    const entityType = isMonitorExecution ? 'monitor' : 'test';
    let finalResult: TestResult;
    let s3Url: string | null = null;
    // Container run time once the execution pod has actually started.
    let billableMs = 0;
    let containerRan = false;
    let userCancelled = false;

    // Create temp directory for extracted reports (OS-managed temp)
    const extractedReportsDir = path.join(
      process.env.TMPDIR || process.env.TEMP || '/tmp',
      `supercheck-reports-${uniqueRunId}`,
    );

    // Track this execution
    this.activeExecutions.set(uniqueRunId, {
      startTime: Date.now(),
      memoryUsage: process.memoryUsage().heapUsed,
      countsTowardsLimit: !bypassConcurrencyCheck,
    });

    try {
      // 1. Validate input
      if (!code || typeof code !== 'string' || code.trim().length === 0) {
        throw new Error('No test code provided.');
      }

      // Check for cancellation signal before starting execution
      if (
        task.runId &&
        (await this.cancellationService.isCancelled(task.runId))
      ) {
        this.logger.warn(
          `[${testId}] Execution cancelled before start - runId: ${task.runId}`,
        );
        throw new Error('Execution cancelled by user');
      }

      // 2. Store initial metadata about the run
      await this.dbService.storeReportMetadata({
        entityId: executionId,
        aliasEntityId:
          !isMonitorExecution && task.runId && task.runId !== testId
            ? testId
            : undefined,
        entityType,
        status: 'running',
        reportPath: s3ReportKeyPrefix,
      });

      // 3. Prepare test script content (container-only, no host files)
      // Inject helper functions that resolve variables/secrets from runtime env,
      // so secret values are not embedded in test source code.
      let testScript: { scriptContent: string; fileName: string };

      try {
        testScript = this.prepareSingleTest(
          testId,
          this.prependVariableRuntimeHelpers(code),
          task.testType,
        );
      } catch (error) {
        throw new Error(`Failed to prepare test: ${(error as Error).message}`);
      }

      // Check for cancellation signal before executing Playwright
      if (
        task.runId &&
        (await this.cancellationService.isCancelled(task.runId))
      ) {
        this.logger.warn(
          `[${testId}] Execution cancelled before Playwright execution - runId: ${task.runId}`,
        );
        throw new Error('Execution cancelled by user');
      }

      // 4. Execute the test script using container-only execution with timeout
      const execResult = await this._executePlaywrightNativeRunner(
        testScript,
        extractedReportsDir,
        false,
        Object.keys(fileAdditionalFiles).length > 0
          ? fileAdditionalFiles
          : undefined,
        task.runId || undefined, // Pass runId for cancellation tracking
        runtimeEnv,
        reservation,
      );

      billableMs = execResult.billableMs ?? 0;
      // Without start evidence the pod never ran, so a retry cannot hit the target twice.
      containerRan = execResult.started === true || billableMs > 0;
      execResult.stdout = redactConsoleText(
        execResult.stdout,
        redactionSecrets,
      );
      execResult.stderr = redactConsoleText(
        execResult.stderr,
        redactionSecrets,
      );
      execResult.error = redactConsoleText(execResult.error, redactionSecrets);

      const wasCancelled = execResult.cancelled === true;
      if (wasCancelled) {
        this.logger.warn(`[${testId}] Execution was cancelled (exit code 137)`);
        userCancelled = true;
        throw new Error('Execution cancelled by user');
      }
      // The execution quota was full and no pod exists: re-queue instead of failing the run.
      if (execResult.capacityExhausted && !containerRan)
        throw new ExecutionCapacityError(EXECUTION_QUOTA_ERROR);
      if (execResult.clusterUnavailable && !containerRan)
        throw new ExecutionCapacityError(CLUSTER_UNAVAILABLE_ERROR);
      if (execResult.interrupted) {
        // The pod never started: let the queue delay the run so a new worker runs it.
        if (!containerRan)
          throw new ExecutionCapacityError(WORKER_INTERRUPTED_ERROR);
        // A started run is terminal: an execution error for the processor and monitors, not a cancellation.
        throw new Error(WORKER_INTERRUPTED_ERROR);
      }

      // 5. Process result and upload report
      // A passing report cannot override a runner or artifact extraction failure.
      // Flaky tests that pass on retry still have a successful runner outcome.
      const reportOutcome =
        await this.evaluatePlaywrightReport(extractedReportsDir);
      const finalStatus: 'passed' | 'failed' =
        execResult.success && !reportOutcome.hasFailures ? 'passed' : 'failed';
      // Agent numbers go to the run (and, for a monitor, to the check result); never a reason to fail it.
      const agentTests =
        task.testType === 'agent'
          ? await this.readAgentTests(
              extractedReportsDir,
              task.runId,
              redactionSecrets,
            )
          : undefined;

      if (finalStatus === 'passed') {
        // Removed success log - only log errors and completion summary

        // For synthetic monitors: only upload reports on failure (not on success)
        // For other entity types: always upload reports
        if (!isMonitorExecution) {
          const uploadResult = await this.reportUploadService.uploadReport({
            runDir: extractedReportsDir, // Container-extracted reports in OS temp
            testId,
            executionId,
            s3ReportKeyPrefix,
            entityType,
            processReportFiles: true,
            secrets: redactionSecrets,
          });

          if (uploadResult.success) {
            s3Url = uploadResult.reportUrl;
          } else {
            this.logger.warn(
              `[${testId}] Report upload failed: ${uploadResult.error || 'Unknown error'}`,
            );
            s3Url = null;
          }
        }
        // For synthetic monitors on success: s3Url remains null (no report saved)

        // Publish final status
        await this.dbService.storeReportMetadata({
          entityId: executionId,
          aliasEntityId:
            !isMonitorExecution && task.runId && task.runId !== testId
              ? testId
              : undefined,
          entityType,
          reportPath: s3ReportKeyPrefix,
          status: finalStatus,
          s3Url: s3Url ?? undefined,
        });

        finalResult = {
          success: true,
          reportUrl: s3Url,
          testId: uniqueRunId, // Use unique execution ID instead of test ID
          stdout: execResult.stdout,
          stderr: execResult.stderr,
          error: null,
          executionTimeMs: execResult.executionTimeMs,
          billableMs,
        };
        this.logger.log(
          `[Playwright Test] ${testId} passed (${execResult.executionTimeMs ?? 0}ms)`,
        );
      } else {
        // Playwright execution failed
        const specificError =
          execResult.error ||
          (reportOutcome.reportError ??
            'Playwright execution failed with an unknown error.');
        this.logger.error(
          `[run-output] [${testId}] Playwright execution failed: ${specificError}`,
        );

        // Log stdout and stderr specifically on failure *before* upload attempt
        if (execResult.stdout) {
          this.logger.error(
            `[${testId}] Playwright stdout:\n--- STDOUT START ---\n${execResult.stdout}\n--- STDOUT END ---\n`,
          );
        }
        if (execResult.stderr) {
          this.logger.error(
            `[${testId}] Playwright stderr:\n--- STDERR START ---\n${execResult.stderr}\n--- STDERR END ---\n`,
          );
        }

        // Even on failure, attempt to upload the container-extracted report directory
        const uploadResult = await this.reportUploadService.uploadReport({
          runDir: extractedReportsDir, // Container-extracted reports in OS temp
          testId,
          executionId,
          s3ReportKeyPrefix,
          entityType,
          processReportFiles: true,
          secrets: redactionSecrets,
        });

        if (uploadResult.success) {
          s3Url = uploadResult.reportUrl;
        } else {
          this.logger.warn(
            `[${testId}] Report upload failed for failure case: ${uploadResult.error || 'Unknown error'}`,
          );
          s3Url = null;
        }

        // Update status *after* logging and upload attempt
        await this.dbService.storeReportMetadata({
          entityId: executionId,
          aliasEntityId:
            !isMonitorExecution && task.runId && task.runId !== testId
              ? testId
              : undefined,
          entityType,
          reportPath: s3ReportKeyPrefix,
          status: 'failed',
          s3Url: s3Url ?? undefined, // Use final s3Url
        });

        // <<< CHANGED: Construct and return failure result object >>>
        finalResult = {
          success: false,
          error: specificError,
          reportUrl: s3Url,
          testId: uniqueRunId, // Use unique execution ID instead of test ID
          stdout: execResult.stdout,
          stderr: execResult.stderr,
          executionTimeMs: execResult.executionTimeMs,
          billableMs,
          ...(execResult.runnerFault
            ? { runnerFault: execResult.runnerFault }
            : {}),
        };
        this.logger.error(
          `[run-output] [Playwright Test] ${testId} failed: ${specificError} (${execResult.executionTimeMs ?? 0}ms)`,
        );

        // <<< REMOVED: Do not throw error here; return the result object >>>
        // throw new Error(specificError); // OLD WAY
      }
      if (agentTests?.length) finalResult.agent = agentTests;
    } catch (error: any) {
      if (error instanceof ExecutionCapacityError) throw error;
      // Check if this is a cancellation error. After the container ran, only the explicit
      // cancellation above counts; a message that merely contains "cancelled" does not.
      const errorMessage = (error as Error).message;
      const isCancellation =
        userCancelled ||
        (!containerRan &&
          (errorMessage.includes('cancelled') ||
            errorMessage.includes('cancellation')));

      // Use 'error' status for cancellation, 'failed' for other errors
      const finalStatus = isCancellation ? 'error' : 'failed';
      const errorDetails = isCancellation
        ? RUN_CANCELLATION_MARKER
        : errorMessage;

      // The message may carry customer run data, so only the error name stays untagged.
      this.logger.error(
        `[${testId}] ${isCancellation ? 'Cancelled' : 'Unhandled error'} during single test execution (${(error as Error).name})`,
      );
      this.logger.error(
        `[run-output] [${testId}] Single test execution error: ${errorMessage}`,
        (error as Error).stack,
      );

      // Ensure DB status is marked appropriately
      await this.dbService
        .storeReportMetadata({
          entityId: executionId,
          aliasEntityId:
            !isMonitorExecution && task.runId && task.runId !== testId
              ? testId
              : undefined,
          entityType,
          reportPath: s3ReportKeyPrefix,
          status: finalStatus,
          s3Url: s3Url ?? undefined, // Use final s3Url
        })
        .catch((dbErr) =>
          this.logger.error(
            `[${testId}] Failed to update DB status on error: ${dbErr instanceof Error ? dbErr.message : String(dbErr)}`,
          ),
        );

      finalResult = {
        success: false,
        error: errorDetails,
        reportUrl: null,
        testId: uniqueRunId, // Use unique execution ID instead of test ID
        stdout: '',
        stderr: (error as Error).stack || (error as Error).message,
      };
      this.logger.error(
        `[run-output] [Playwright Test] ${testId} ${isCancellation ? 'cancelled' : 'crashed'}: ${errorMessage}`,
      );
      // Propagate the error to the BullMQ processor so the job is marked as failed.
      // Carry container run time so metering charges only work that ran.
      // After the container ran, a retry would run the test again against the customer's target.
      throw attachBillableMs(
        containerRan && !userCancelled
          ? new UnrecoverableError(errorMessage)
          : error,
        billableMs,
      );
    } finally {
      // Remove from active executions
      this.activeExecutions.delete(uniqueRunId);

      // Cleanup extracted reports directory from OS temp
      // Container internals are automatically cleaned up on container destruction
      // We only need to clean up the host-extracted reports after S3 upload
      try {
        if (extractedReportsDir && existsSync(extractedReportsDir)) {
          await fs.rm(extractedReportsDir, { recursive: true, force: true });
          this.logger.debug(
            `[${testId}] Cleaned up extracted reports: ${extractedReportsDir}`,
          );
        }
      } catch (cleanupErr) {
        this.logger.warn(
          `[${testId}] Failed to cleanup extracted reports ${extractedReportsDir}: ${(cleanupErr as Error).message}`,
        );
      }
    }

    return finalResult;
  }

  /**
   * Runs a job (multiple tests) defined by the task data.
   * Uses the native Playwright test runner and HTML reporter.
   */
  async runJob(task: JobExecutionTask): Promise<TestExecutionResult> {
    return this.admissionService.run(
      task.organizationId,
      task.runId,
      'playwright',
      this.jobExecutionTimeoutMs,
      (reservation) => this.runJobReserved(task, reservation),
    );
  }

  private async runJobReserved(
    task: JobExecutionTask,
    reservation?: ExecutionReservation,
  ): Promise<TestExecutionResult> {
    const resolved = await this.variableResolverService.resolveProjectVariables(
      task.projectId,
      task.testScripts.map((ts) => {
        try {
          return decodeStoredTestScript(ts.script);
        } catch {
          return ts.script;
        }
      }),
    );
    task = {
      ...task,
      variables: resolved.variables,
      secrets: resolved.secrets,
      files: resolved.files,
    };
    const { runId, testScripts } = task;

    if (task.jobType === 'k6') {
      throw new Error(
        `Received performance job ${task.jobId} in Playwright execution pipeline. k6 jobs must be enqueued on the k6-job-execution queue.`,
      );
    }

    // Check concurrency limits
    if (this.getActiveConcurrencyCount() >= this.maxConcurrentExecutions) {
      throw new Error(
        `Maximum concurrent executions limit reached: ${this.maxConcurrentExecutions}`,
      );
    }

    const entityType = 'job';
    this.logger.log(
      `[${runId}] Starting job execution with ${testScripts.length} tests (container-only).`,
    );

    // Generate unique ID for this run to avoid conflicts in parallel executions
    const uniqueRunId = `${runId}-${crypto.randomUUID().substring(0, 8)}`;
    const s3ReportKeyPrefix = `${runId}/report`;
    let finalResult: TestExecutionResult;
    let s3Url: string | null = null;
    // Container run time once the execution pod has actually started.
    let jobBillableMs = 0;
    let finalError: string | null = null;
    let timeoutError: string | null = null; // set once the run is known to have reached its limit
    let userCancelled = false;
    let interrupted = false;
    let jobStarted = false;
    const timestamp = new Date().toISOString();
    let overallSuccess = false; // Default to failure
    let stdout_log = '';
    let stderr_log = '';

    // Create temp directory for extracted reports (OS-managed temp)
    const extractedReportsDir = path.join(
      process.env.TMPDIR || process.env.TEMP || '/tmp',
      `supercheck-job-reports-${uniqueRunId}`,
    );

    // Track this execution
    this.activeExecutions.set(uniqueRunId, {
      startTime: Date.now(),
      memoryUsage: process.memoryUsage().heapUsed,
      countsTowardsLimit: true,
    });

    try {
      // 1. Validate input
      if (!testScripts || testScripts.length === 0) {
        throw new Error('No test scripts provided for job execution');
      }

      // Check for cancellation signal before starting job execution
      if (await this.cancellationService.isCancelled(runId)) {
        this.logger.warn(`[${runId}] Job execution cancelled before start`);
        throw new Error('Execution cancelled by user');
      }

      // 2. Store initial metadata
      await this.dbService.storeReportMetadata({
        entityId: runId,
        entityType,
        status: 'running',
        reportPath: s3ReportKeyPrefix,
      });

      // 3. Prepare all test scripts as inline content (container-only, no host files)
      this.logger.log(
        `[${runId}] Preparing ${testScripts.length} test scripts for container execution`,
      );

      const preparedScripts: Record<string, string> = {}; // filename -> content
      const rawDecodedScripts: string[] = []; // original scripts before helper injection
      let mainTestFile: string | null = null;

      for (let i = 0; i < testScripts.length; i++) {
        // Check for cancellation between test preparations
        if (await this.cancellationService.isCancelled(runId)) {
          this.logger.warn(
            `[${runId}] Job execution cancelled during test preparation`,
          );
          throw new Error('Execution cancelled by user');
        }

        const { id, script: originalScript, name } = testScripts[i];
        const testId = id;
        const testName = name || `Test ${i + 1}`;

        this.logger.debug(
          `[Playwright Job] Processing test: ${testName} (${testId})`,
        );

        try {
          let decodedScript = originalScript;
          try {
            decodedScript = decodeStoredTestScript(originalScript);
            if (decodedScript !== originalScript) {
              this.logger.debug(
                `[Playwright Job] Decoded stored script for test ${testName}`,
              );
            }
          } catch (decodeError) {
            this.logger.warn(
              `[Playwright Job] Failed to decode stored script for test ${testName}:`,
              decodeError,
            );
          }

          // Track raw decoded script for file variable analysis
          // (before injecting runtime helpers, which define getFile() and
          // would cause false-positive detection — see P1 bug fix)
          rawDecodedScripts.push(decodedScript);

          const script = this.prependVariableRuntimeHelpers(decodedScript);

          // Prepare script for inline container execution
          // Prefix with zero-padded order number for correct sorting in Playwright report
          const orderPrefix = String(i + 1).padStart(3, '0');
          const fileName = `${orderPrefix}-${testId}${testScripts[i].type === 'agent' ? '.agent' : ''}.spec.ts`;
          preparedScripts[fileName] = script;

          // Use the first script as the main test file
          if (i === 0) {
            mainTestFile = fileName;
          }

          this.logger.debug(
            `[Playwright Job] Test spec prepared: ${testName} -> ${fileName}`,
          );
        } catch (error) {
          this.logger.error(
            `[Playwright Job] Error creating test file for ${testName}: ${(error as Error).message}`,
            (error as Error).stack,
          );
          continue; // Skip this test but continue with others
        }
      }

      if (!mainTestFile || Object.keys(preparedScripts).length === 0) {
        throw new Error('No valid test scripts found to execute for this job.');
      }

      this.logger.log(
        `[${runId}] Prepared ${Object.keys(preparedScripts).length} test spec files for container execution.`,
      );

      // 4. Execute ALL tests using container-only execution
      // For jobs, we use a wrapper directory approach: all scripts go in /tmp/tests/
      // and we run playwright test /tmp/tests/ to execute all of them
      this.logger.log(
        `[${runId}] Executing ${Object.keys(preparedScripts).length} test specs via Playwright runner (timeout: ${this.jobExecutionTimeoutMs}ms)...`,
      );

      // Prepare additionalFiles with subdirectory structure
      // Main script content becomes the first file, others are additional
      const [mainFileName, mainContent] = Object.entries(preparedScripts)[0];
      const additionalFiles: Record<string, string> = {};

      // Add all other scripts as additional files (skip first one)
      Object.entries(preparedScripts)
        .slice(1)
        .forEach(([fileName, content]) => {
          additionalFiles[fileName] = content;
        });

      // Filter file variables to only those referenced by getFile()/readFile() in the scripts.
      // Use raw decoded scripts (before runtime helper injection) to avoid
      // false-positive detection from the injected getFile()/readFile() helper definitions.
      const filteredJobFiles = filterFileVariablesToUsedKeys(
        task.files ?? {},
        rawDecodedScripts,
      );
      const { additionalFiles: fileAdditionalFiles, filePaths } =
        await this.prepareFileVariables(filteredJobFiles);
      Object.assign(additionalFiles, fileAdditionalFiles);
      const jobEnv = this.buildVariableRuntimeEnv(
        task.variables ?? {},
        filterSecretVariablesToUsedKeys(task.secrets ?? {}, rawDecodedScripts),
        filePaths,
      );

      // Check for cancellation signal before executing Playwright
      if (await this.cancellationService.isCancelled(runId)) {
        this.logger.warn(
          `[${runId}] Job execution cancelled before Playwright execution`,
        );
        throw new Error('Execution cancelled by user');
      }

      const execResult = await this._executePlaywrightNativeRunner(
        {
          scriptContent: mainContent,
          fileName: mainFileName,
        },
        extractedReportsDir,
        true,
        additionalFiles, // Pass additional test files to execute in container
        runId, // Pass runId for cancellation tracking
        jobEnv,
        reservation,
      );

      const taskSecrets = withEncodedSecretsBlob(task.secrets ?? {}, jobEnv);
      jobBillableMs = execResult.billableMs ?? 0;
      jobStarted = execResult.started === true || jobBillableMs > 0;
      execResult.stdout = redactConsoleText(execResult.stdout, taskSecrets);
      execResult.stderr = redactConsoleText(execResult.stderr, taskSecrets);
      execResult.error = redactConsoleText(execResult.error, taskSecrets);

      overallSuccess = execResult.success;
      stdout_log = execResult.stdout;
      stderr_log = execResult.stderr;
      finalError = execResult.error;

      const wasCancelled = execResult.cancelled === true;
      if (wasCancelled) {
        this.logger.warn(`[${runId}] Execution was cancelled (exit code 137)`);
        userCancelled = true;
        throw new Error('Execution cancelled by user');
      }
      // The execution quota was full and no pod exists: re-queue instead of failing the run.
      if (execResult.capacityExhausted && !jobStarted)
        throw new ExecutionCapacityError(EXECUTION_QUOTA_ERROR);
      if (execResult.clusterUnavailable && !jobStarted)
        throw new ExecutionCapacityError(CLUSTER_UNAVAILABLE_ERROR);
      if (execResult.interrupted) {
        interrupted = true;
        // The pod never started: let the queue delay the run so a new worker runs it.
        if (!jobStarted)
          throw new ExecutionCapacityError(WORKER_INTERRUPTED_ERROR);
        // A started run is terminal and recorded as the restart, not a cancellation.
        throw new Error(WORKER_INTERRUPTED_ERROR);
      }
      if (execResult.timedOut) timeoutError = execResult.error;

      // 5. Process result and upload report
      // Removed log - only log errors and final summary

      s3Url =
        this.s3Service.getBaseUrlForEntity(entityType, runId) + '/index.html';

      // Upload report using centralized service (container-extracted reports)
      const uploadResult = await this.reportUploadService.uploadReport({
        runDir: extractedReportsDir, // Container-extracted reports in OS temp
        testId: uniqueRunId, // Use uniqueRunId for jobs to match report directory naming
        executionId: runId, // Use runId for S3 path consistency
        s3ReportKeyPrefix,
        entityType: 'job',
        processReportFiles: true,
        secrets: taskSecrets,
      });

      if (uploadResult.success) {
        s3Url = uploadResult.reportUrl;
        this.logger.log(`[${runId}] Report uploaded successfully to: ${s3Url}`);
      } else {
        this.logger.warn(
          `[${runId}] Report upload failed: ${uploadResult.error || 'Unknown error'}`,
        );
        // A report that could not be stored says nothing about the tests: keep their result.
        s3Url = null;
      }

      // Before publishing final status, calculate duration
      const endTime = new Date();
      const startTimeMs = new Date(timestamp).getTime();
      const durationMs = endTime.getTime() - startTimeMs;
      const durationStr = this.formatDuration(durationMs);

      // Evaluate report contents to determine real outcome; default to failed if unknown
      const report = this.loadPlaywrightReport(extractedReportsDir);
      report.catch(() => undefined); // each consumer handles the rejection itself
      const reportOutcome = await this.evaluatePlaywrightReport(
        extractedReportsDir,
        report,
      );
      overallSuccess = overallSuccess && !reportOutcome.hasFailures;

      // Per-test outcomes let requirement coverage tell tests of one run apart. Best effort:
      // without them readers fall back to the run status.
      const unfinishedTests = new Set<string>();
      const testStatuses = await this.readJobTestStatuses(
        extractedReportsDir,
        testScripts.map((ts) => ts.id),
        report,
        unfinishedTests,
      );
      // Playwright does not mention a file that holds no test, and passes the rest. With no entry at all the
      // report says nothing about any test, so the run's own result stands.
      const notRun = testScripts.filter((ts) => !testStatuses[ts.id]);
      const someNotRun =
        notRun.length > 0 && notRun.length < testScripts.length;
      if (someNotRun) {
        overallSuccess = false;
        finalError ||= testsNotRunError(notRun.map((ts) => ts.name || ts.id));
      } else if (await this.foundNoTests(report)) {
        finalError = testsNotRunError(notRun.map((ts) => ts.name || ts.id));
      }
      if (reportOutcome.reportError) finalError ||= reportOutcome.reportError;
      const testRetries = await this.readJobTestRetries(
        extractedReportsDir,
        testScripts.map((ts) => ts.id),
        report,
      );
      // Always written: an empty object replaces stale statuses from an earlier attempt of a re-driven run.
      await this.dbService
        .mergeRunMetadata(runId, {
          // Coverage reads a missing entry as "the test was not in this run", so a script without a test is stored as failed.
          testStatuses: someNotRun
            ? {
                ...testStatuses,
                ...Object.fromEntries(notRun.map((ts) => [ts.id, 'failed'])),
              }
            : testStatuses,
          testsNotRun: someNotRun ? notRun.map((ts) => ts.id) : [],
          testRetries,
        })
        .catch((err: unknown) =>
          this.logger.warn(
            `[${runId}] Failed to store per-test statuses: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );

      if (testScripts.some((ts) => ts.type === 'agent'))
        await this.readAgentTests(
          extractedReportsDir,
          runId,
          taskSecrets,
          report,
        );

      // Update the finalResult to include duration
      finalResult = {
        jobId: runId,
        success: overallSuccess,
        error: overallSuccess ? null : finalError,
        reportUrl: s3Url,
        results: testScripts.map((ts) => {
          const status = testStatuses[ts.id];
          // Playwright also marks tests that it stopped or never reached (time limit, too many failures) as skipped.
          const success =
            overallSuccess ||
            status === 'passed' ||
            (status === 'skipped' &&
              !execResult.timedOut &&
              !unfinishedTests.has(ts.id));
          return {
            testId: ts.id,
            success,
            error: success
              ? null
              : someNotRun && !status
                ? testsNotRunError([ts.name || ts.id])
                : finalError,
            reportUrl: s3Url, // Link to the combined job report
          };
        }),
        timestamp,
        duration: durationStr,
        billableMs: jobBillableMs,
        timedOut: execResult.timedOut,
        stdout: stdout_log,
        stderr: stderr_log,
      };

      // 6. Store final metadata in DB & publish status
      const finalStatus = overallSuccess ? 'passed' : 'failed';
      await this.dbService.storeReportMetadata({
        entityId: runId,
        entityType,
        reportPath: s3ReportKeyPrefix,
        status: finalStatus,
        s3Url: s3Url ?? undefined,
      });

      // The processor commits the terminal run status and durable usage receipt
      // together once this result returns. Reports can be uploaded beforehand.
      this.logger.log(
        `[Playwright Job] ${runId} ${finalStatus} (${durationMs}ms, ${testScripts.length} tests)`,
      );
    } catch (error) {
      if (error instanceof ExecutionCapacityError) throw error;
      const errorMessage = (error as Error).message;
      const isCancellation =
        userCancelled ||
        (!jobStarted &&
          (errorMessage.includes('cancelled') ||
            errorMessage.includes('cancellation')));

      // The message may carry customer run data, so only the error name stays untagged.
      this.logger.error(
        `[${runId}] Unhandled error during job execution (${(error as Error).name})`,
      );
      this.logger.error(
        `[run-output] [${runId}] Job execution error: ${errorMessage}`,
        (error as Error).stack,
      );

      // Use 'error' status for cancellation, 'failed' for other errors
      const finalStatus = isCancellation ? 'error' : 'failed';
      const errorDetails = isCancellation
        ? RUN_CANCELLATION_MARKER
        : (timeoutError ?? errorMessage);

      // Attempt to mark DB with appropriate status
      await this.dbService
        .storeReportMetadata({
          entityId: runId,
          entityType,
          reportPath: s3ReportKeyPrefix,
          status: finalStatus,
          s3Url: s3Url ?? undefined,
        })
        .catch((dbErr) =>
          this.logger.error(
            `[${runId}] Failed to update DB status on error: ${(dbErr as Error).message}`,
          ),
        );

      // The processor persists the returned error/cancellation result with usage.

      // Set finalResult for error case
      finalResult = {
        jobId: runId,
        success: false,
        error: errorDetails,
        reportUrl: null,
        results: [],
        timestamp,
        billableMs: jobBillableMs,
        ...(timeoutError && !isCancellation ? { timedOut: true } : {}),
        ...(interrupted ? { interrupted: true } : {}),
        stdout: stdout_log,
        stderr: stderr_log + ((error as Error).stack || ''),
      };
      this.logger.error(
        `[run-output] [Playwright Job] ${runId} ${isCancellation ? 'cancelled' : 'crashed'}: ${errorMessage}`,
      );
      return finalResult; // Return result to prevent further execution that would overwrite the error status
    } finally {
      // Remove from active executions
      this.activeExecutions.delete(uniqueRunId);

      // Cleanup extracted reports directory from OS temp
      // Container internals are automatically cleaned up on container destruction
      // We only need to clean up the host-extracted reports after S3 upload
      try {
        if (extractedReportsDir && existsSync(extractedReportsDir)) {
          await fs.rm(extractedReportsDir, { recursive: true, force: true });
          this.logger.debug(
            `[${runId}] Cleaned up extracted reports: ${extractedReportsDir}`,
          );
        }
      } catch (cleanupErr) {
        this.logger.warn(
          `[${runId}] Failed to cleanup extracted reports ${extractedReportsDir}: ${(cleanupErr as Error).message}`,
        );
      }
    }

    return finalResult;
  }

  /**
   * Execute a Playwright test using the native binary
   * @param runDir The base directory for this specific run where test files are located
   * @param isJob Whether this is a job execution (multiple tests)
   */
  /**
   * Executes Playwright test(s) in container-only mode
   * @param testScript - Script content and filename for inline container execution
   * @param extractedReportsDir - Host directory where container reports will be extracted
   * @param isJob - Whether this is a job (multiple tests) or single test
   * @param additionalFiles - Additional test files for job execution
   */
  private async _executePlaywrightNativeRunner(
    testScript: { scriptContent: string; fileName: string },
    extractedReportsDir: string,
    isJob: boolean = false,
    additionalFiles?: Record<string, string>,
    runId?: string,
    runtimeEnvOverrides?: Record<string, string>,
    reservation?: ExecutionReservation,
  ): Promise<PlaywrightExecutionResult> {
    return this.executePlaywrightDirectly(
      testScript,
      extractedReportsDir,
      isJob,
      additionalFiles,
      runId,
      runtimeEnvOverrides,
      reservation,
    );
  }

  /**
   * Pure execution logic without span creation - Container-only execution
   * Test scripts passed inline, reports extracted from container /tmp
   * @param testScript - Script content and filename for inline container execution
   * @param extractedReportsDir - Host directory where container reports will be extracted
   * @param isJob - Whether this is a job (multiple tests) or single test
   * @param additionalFiles - Additional test files for job execution (all in /tmp/)
   */
  private async executePlaywrightDirectly(
    testScript: { scriptContent: string; fileName: string },
    extractedReportsDir: string,
    isJob: boolean,
    additionalFiles?: Record<string, string>,
    runId?: string,
    runtimeEnvOverrides?: Record<string, string>,
    reservation?: ExecutionReservation,
  ): Promise<PlaywrightExecutionResult> {
    // For jobs with multiple tests, run playwright test /tmp/ to execute all tests
    // For single tests, target specific file
    const containerTestPath = isJob ? '/tmp/' : `/tmp/${testScript.fileName}`;

    // Reports go to /tmp inside execution sandbox (extracted via fs.cp)
    const containerReportsDir = '/tmp/playwright-reports';
    const containerBlobReport = path.join(containerReportsDir, 'blob');
    const containerJsonResults = path.join(containerReportsDir, 'results.json');

    // Create a unique ID for this execution to prevent conflicts in parallel runs
    const executionId = crypto.randomUUID().substring(0, 8);

    // Resolve working directory: /worker in Docker, process.cwd() locally
    const workerDir = await this.containerExecutorService.resolveWorkerDir();
    // Resolve browsers path: /ms-playwright in Docker, system default locally
    const browsersPath =
      await this.containerExecutorService.resolveBrowsersPath();

    try {
      this.logger.log(
        `[${isJob ? 'Job' : 'Test'} Execution ${executionId}] Running Playwright in container (${testScript.fileName})`,
      );

      // Environment variables for container execution
      // All paths point to container /tmp (test script + reports, nothing mounted)
      const envVars = {
        PLAYWRIGHT_TEST_DIR: '/tmp', // Test script is in /tmp
        PLAYWRIGHT_JSON_OUTPUT: containerJsonResults, // JSON results in container /tmp
        CI: 'true',
        PLAYWRIGHT_EXECUTION_ID: executionId,
        NODE_PATH: `${workerDir}/node_modules`,
        PLAYWRIGHT_OUTPUT_DIR: containerReportsDir,
        // All artifacts and reports go to container /tmp (unmounted, extracted later)
        PLAYWRIGHT_ARTIFACTS_DIR: `${containerReportsDir}/artifacts-${executionId}`,
        PLAYWRIGHT_BLOB_OUTPUT_DIR: containerBlobReport,
        // Set compilation cache directory to /tmp (writable tmpfs in container)
        PLAYWRIGHT_CACHE_DIR: '/tmp/.playwright-cache',
        // Set TMPDIR to container's /tmp
        TMPDIR: '/tmp',
        // Add timestamp to prevent caching issues
        PLAYWRIGHT_TIMESTAMP: Date.now().toString(),
        // Set browsers path to pre-installed location in Docker image;
        // omit when running locally so Playwright uses system default
        ...(browsersPath ? { PLAYWRIGHT_BROWSERS_PATH: browsersPath } : {}),
        ...(runtimeEnvOverrides ?? {}),
        // A limited run may not use more workload time than it reserved. The pod deadline keeps the
        // extra headroom for startup and report export, which is not charged. Set after the overrides
        // so nothing a test supplies can lift it.
        ...(reservation?.limited
          ? { PLAYWRIGHT_GLOBAL_TIMEOUT_MS: String(reservation.reservedMs) }
          : isJob
            ? {}
            : {
                PLAYWRIGHT_GLOBAL_TIMEOUT_MS: String(
                  this.testExecutionTimeoutMs,
                ),
              }),
      };

      this.logger.debug(
        `Executing playwright with execution ID: ${executionId}`,
      );

      // Playwright command for container-only execution
      // Test file will be created in /tmp inside container via inline script
      // Reporters are configured in playwright.config.js via environment variables
      const command = 'npx';
      const args = [
        'playwright',
        'test',
        containerTestPath, // Test file path inside container /tmp
        `--config=${workerDir}/playwright.config.js`, // Config in worker directory
        `--output=${containerReportsDir}/output-${executionId}`, // Output to container /tmp
      ];

      // Execute in container with inline script and report extraction
      const execResult = await this.executeCommandSafely(command, args, {
        env: envVars,
        cwd: workerDir,
        shell: false,
        timeout: reservation?.limited
          ? reservation.reservedMs + LIMITED_RUN_OVERHEAD_MS
          : isJob
            ? this.jobExecutionTimeoutMs
            : this.testExecutionTimeoutMs + REPORT_EXPORT_GRACE_MS,
        hardDeadlineMs: reservation?.limited
          ? reservation.reservedMs + LIMITED_RUN_OVERHEAD_MS
          : undefined,
        expiresAtMs: reservation?.expiresAt?.getTime(),
        scriptPath: null, // No host path to mount - using inline script
        workingDir: workerDir,
        runId, // Pass runId for cancellation tracking
        // Inline script execution mode
        inlineScriptContent: testScript.scriptContent,
        inlineScriptFileName: testScript.fileName,
        additionalFiles, // Additional test files for job execution
        ensureDirectories: [containerReportsDir, containerBlobReport],
        // Extract playwright-reports directory contents (trailing /. copies contents, not the directory itself)
        extractFromContainer: `${containerReportsDir}/.`,
        extractToHost: extractedReportsDir,
      });

      // Improve error reporting - but preserve original error for cancellation detection
      let extractedError: string | null = null;
      let timedOut = execResult.timedOut === true;
      if (!execResult.success) {
        // IMPORTANT: Preserve the original error if it contains exit code info (for cancellation detection)
        if (
          execResult.error &&
          (execResult.error.includes('code 137') ||
            execResult.error.includes('timed out') ||
            execResult.runnerFault ||
            execResult.interrupted)
        ) {
          extractedError = execResult.error;
        } else if (
          (extractedError = await this.playwrightTimeout(extractedReportsDir))
        ) {
          timedOut = true;
        } else if (
          execResult.stderr &&
          execResult.stderr.trim().length > 0 &&
          !execResult.stderr.toLowerCase().includes('deprecationwarning')
        ) {
          extractedError = execResult.stderr.trim();
        } else {
          // Name the failing tests and their errors from the report, so `run get` says why without opening it. The
          // summary line is missing when the runner's output could not be read, or only in part.
          // The lookbehind starts one match per number: without it a very long one blocks the worker for minutes.
          const summary = execResult.stdout?.match(
            /(?<!\d)(\d{1,9} failed)/,
          )?.[1];
          const failures = await this.playwrightFailures(
            extractedReportsDir,
            runtimeEnvOverrides,
          );
          const reasons = [
            summary,
            failures.length > 1
              ? `Failures: ${failures.join('; ')}`
              : failures.length
                ? `First failure: ${failures[0]}`
                : undefined,
          ].filter(Boolean);
          const unreadable =
            !failures.length &&
            (await this.evaluatePlaywrightReport(extractedReportsDir))
              .reportError === REPORT_UNREADABLE_ERROR;
          if (unreadable)
            extractedError = [...reasons, REPORT_UNREADABLE_ERROR].join('. ');
          else
            extractedError = reasons.length
              ? `${reasons.join('. ')}. See the report for details.`
              : execResult.stdout
                ? 'Script execution failed. See the report for details.'
                : 'Script execution failed with no error message.';
        }
      }

      return {
        success: execResult.success,
        cancelled: execResult.cancelled,
        interrupted: execResult.interrupted,
        timedOut,
        capacityExhausted: execResult.capacityExhausted,
        clusterUnavailable: execResult.clusterUnavailable,
        runnerFault: execResult.runnerFault,
        started: execResult.started,
        error: extractedError, // Use the extracted error message
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        executionTimeMs: execResult.executionTimeMs,
        // The export grace of a single test is not charged.
        billableMs:
          isJob || reservation?.limited
            ? (execResult.billableMs ?? 0)
            : Math.min(execResult.billableMs ?? 0, this.testExecutionTimeoutMs),
      };
    } catch (error) {
      return {
        success: false,
        error: (error as Error).message,
        stdout: '',
        stderr: (error as Error).stack || '',
      };
    }
  }

  /** Reads and parses results.json once; rejects when it is missing or unparseable. */
  private async loadPlaywrightReport(
    extractedReportsDir: string,
  ): Promise<PlaywrightReport> {
    return parseRunJson(
      await fs.readFile(path.join(extractedReportsDir, 'results.json')),
    ) as PlaywrightReport;
  }

  /** Every script was empty. A script that does not load adds its own error to the list, and that one is the reason. */
  private async foundNoTests(
    report: Promise<PlaywrightReport>,
  ): Promise<boolean> {
    const errors: unknown = await report.then(
      (r) => r?.errors,
      () => undefined,
    );
    return (
      Array.isArray(errors) &&
      errors.length > 0 &&
      errors.every((error: { message?: unknown } | null) =>
        String(error?.message).startsWith('Error: No tests found'),
      )
    );
  }

  /**
   * The error for a run Playwright stopped at its own limit for the whole run (globalTimeout), else null.
   * Read from the report's run-level errors, never from output a test can print.
   */
  private async playwrightTimeout(
    extractedReportsDir: string,
  ): Promise<string | null> {
    const report = await this.loadPlaywrightReport(extractedReportsDir).catch(
      () => undefined,
    );
    // The report may have any shape: a throw here would lose the run's measured time.
    const errors: unknown = report?.errors;
    for (const error of (Array.isArray(errors) ? errors : []) as unknown[]) {
      const message = (error as { message?: unknown } | null)?.message;
      if (typeof message !== 'string') continue;
      const seconds = message
        .slice(0, 500)
        .match(/Timed out waiting ([\d.]+)s for the .+ to run/)?.[1];
      // Same text as the container deadline, which the run page and alerts may show on Cloud.
      if (seconds)
        return `Execution timed out after ${Math.round(Number(seconds) * 1000)}ms`;
    }
    return null;
  }

  /**
   * Inspect the extracted Playwright results.json to determine if any failures occurred.
   * Defaults to "hasFailures=true" when the report is missing or unreadable to stay fail-safe.
   */
  private async evaluatePlaywrightReport(
    extractedReportsDir: string,
    report: Promise<PlaywrightReport> = this.loadPlaywrightReport(
      extractedReportsDir,
    ),
  ): Promise<{
    hasFailures: boolean;
    foundReport: boolean;
    reportError?: string;
  }> {
    const resultsPath = path.join(extractedReportsDir, 'results.json');

    try {
      const parsed = await report;

      const collectedTests = this.collectPlaywrightTests(parsed);
      this.logger.debug(
        `[Playwright Report] Parsed results.json - detected ${collectedTests.length} tests`,
      );

      if (collectedTests.length > 0) {
        const summarized = collectedTests.slice(0, 5).map((test) => ({
          title: typeof test?.title === 'string' ? test.title : 'unknown',
          outcome: this.determinePlaywrightTestOutcome(test),
          attempts: Array.isArray(test?.results)
            ? test.results.map((result: PlaywrightTestResult) => result?.status)
            : undefined,
        }));
        this.logger.debug(
          `[Playwright Report] Sample test outcomes: ${JSON.stringify(summarized)}`,
        );

        const hasActualFailures = collectedTests.some((test) =>
          this.isPlaywrightTestFailure(test),
        );

        if (hasActualFailures) {
          this.logger.debug(
            `[Playwright Report] At least one test has only failing attempts`,
          );
          return { hasFailures: true, foundReport: true };
        }

        this.logger.debug(
          `[Playwright Report] All tests either passed or were flaky (passed on retry)`,
        );
        return { hasFailures: false, foundReport: true };
      }

      // Fallback: Check summary fields if tests array is not available
      if (parsed?.summary && typeof parsed.summary.failed === 'number') {
        if (parsed.summary.failed > 0) {
          this.logger.debug(
            `[Playwright Report] Found ${parsed.summary.failed} failed tests in summary`,
          );
          return { hasFailures: true, foundReport: true };
        }
      }

      if (typeof parsed?.status === 'string') {
        const status = parsed.status.toLowerCase();
        if (status === 'failed' || status === 'timedout') {
          return { hasFailures: true, foundReport: true };
        }
        if (status === 'passed' || status === 'success') {
          return { hasFailures: false, foundReport: true };
        }
      }

      // Deep scan for any failed status or errors (last resort fallback)
      const deepFailure = this.detectPlaywrightFailure(parsed);
      return { hasFailures: deepFailure, foundReport: true };
    } catch (error) {
      // A JSON parse error quotes the customer-produced report.
      this.logger.warn(
        `[Playwright Report] Could not evaluate results at ${resultsPath} (${
          error instanceof Error ? error.name : typeof error
        })`,
      );
      this.logger.warn(
        `[run-output] [Playwright Report] results.json read error: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return {
        hasFailures: true,
        foundReport: false,
        reportError:
          (error as NodeJS.ErrnoException | null)?.code === 'ENOENT'
            ? NO_REPORT_ERROR
            : REPORT_UNREADABLE_ERROR,
      };
    }
  }

  /**
   * Stores runs.metadata.agent from the agent-summary attachments of results.json and returns the tests.
   * Best effort: a missing, oversized or malformed summary leaves the run as the script's assertions made it.
   */
  private async readAgentTests(
    extractedReportsDir: string,
    runId: string | null | undefined,
    secrets: Record<string, string>,
    report: Promise<PlaywrightReport> = this.loadPlaywrightReport(
      extractedReportsDir,
    ),
  ): Promise<AgentTestSummary[] | undefined> {
    let agent: ReturnType<typeof agentMetadata>;
    try {
      const tests = await readAgentSummaries(
        await report,
        extractedReportsDir,
        consoleRedactor(secrets),
      );
      agent = agentMetadata(tests);
    } catch (err) {
      // A JSON parse error quotes the customer-produced summary.
      this.logger.warn(
        `[${runId ?? 'test'}] Failed to read agent summary (${err instanceof Error ? err.name : typeof err})`,
      );
      this.logger.warn(
        `[run-output] [${runId ?? 'test'}] Agent summary read error: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // null clears numbers left by an earlier attempt of a re-driven run
    if (runId)
      await this.dbService
        .mergeRunMetadata(runId, { agent: agent ?? null })
        .catch((err: unknown) =>
          this.logger.warn(
            `[${runId}] Failed to store agent summary: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
    return agent?.tests;
  }

  /**
   * Maps each `NNN-<testId>.spec.ts` in results.json to passed/failed/skipped; {} when the report is unusable.
   * `unfinished` collects the tests that the run ended before finishing or starting.
   */
  private async readJobTestStatuses(
    extractedReportsDir: string,
    testIds: string[],
    report: Promise<PlaywrightReport> = this.loadPlaywrightReport(
      extractedReportsDir,
    ),
    unfinished = new Set<string>(),
  ): Promise<Record<string, 'passed' | 'failed' | 'skipped'>> {
    const known = new Set(testIds);
    const statuses: Record<string, 'passed' | 'failed' | 'skipped'> = {};
    try {
      const parsed = await report;
      const visit = (node: unknown, inherited?: string) => {
        if (!node || typeof node !== 'object') return;
        const obj = node as Record<string, unknown>;
        const testId =
          typeof obj.file === 'string' ? jobTestId(obj.file) : inherited;
        if (testId && known.has(testId) && Array.isArray(obj.tests)) {
          for (const test of obj.tests as PlaywrightTestEntry[]) {
            if (!test) continue;
            if (statuses[testId] === 'failed') continue;
            const attempts = this.extractPlaywrightAttemptStatuses(test);
            // Not skipped by the script: the run ended before this test finished or started.
            const cut =
              test.status === 'skipped' &&
              typeof test.expectedStatus === 'string' &&
              test.expectedStatus !== 'skipped';
            if (cut) unfinished.add(testId);
            const entry = this.isPlaywrightTestFailure(test)
              ? 'failed'
              : attempts.includes('skipped') && !attempts.includes('passed')
                ? 'skipped'
                : 'passed';
            // fail wins; any pass beats skipped; skipped only when every entry skipped
            if (entry === 'failed' || entry === 'passed' || !statuses[testId]) {
              statuses[testId] = entry;
            }
          }
        }
        for (const key of ['suites', 'projects', 'specs']) {
          const children = obj[key];
          if (Array.isArray(children)) {
            children.forEach((child) => visit(child, testId));
          }
        }
      };
      visit(parsed);
    } catch {
      return {};
    }
    // Part of the test never ran to its end, so the parts that passed do not make it a pass.
    for (const id of unfinished) {
      if (statuses[id] === 'passed') statuses[id] = 'skipped';
    }
    return statuses;
  }

  /**
   * Per job test: retries Playwright used and whether it passed only after a failed attempt (flaky).
   * Written as runs.metadata.testRetries; {} when the report is unusable.
   */
  private async readJobTestRetries(
    extractedReportsDir: string,
    testIds: string[],
    report: Promise<PlaywrightReport> = this.loadPlaywrightReport(
      extractedReportsDir,
    ),
  ): Promise<Record<string, { retries: number; flaky: boolean }>> {
    const known = new Set(testIds);
    const result: Record<string, { retries: number; flaky: boolean }> = {};
    const hardFailed = new Set<string>();
    try {
      const parsed = await report;
      const visit = (node: unknown, inherited?: string) => {
        if (!node || typeof node !== 'object') return;
        const obj = node as Record<string, unknown>;
        const testId =
          typeof obj.file === 'string' ? jobTestId(obj.file) : inherited;
        if (testId && known.has(testId) && Array.isArray(obj.tests)) {
          for (const test of obj.tests as PlaywrightTestEntry[]) {
            if (!test) continue;
            const outcome = this.determinePlaywrightTestOutcome(test);
            // Skipped tests and empty results ran no attempt worth recording.
            if (outcome === 'unknown') continue;
            const attempts = Array.isArray(test.results)
              ? test.results.length
              : 1;
            const entry = (result[testId] ??= { retries: 0, flaky: false });
            entry.retries += Math.max(attempts - 1, 0);
            if (this.isPlaywrightTestFailure(test)) hardFailed.add(testId);
            if (outcome === 'flaky') entry.flaky = true;
          }
        }
        for (const key of ['suites', 'projects', 'specs']) {
          const children = obj[key];
          if (Array.isArray(children)) {
            children.forEach((child) => visit(child, testId));
          }
        }
      };
      visit(parsed);
    } catch {
      return {};
    }
    // A test with any hard-failing entry failed the run, so a retry elsewhere does not make it flaky.
    for (const id of hardFailed) result[id].flaky = false;
    return result;
  }

  private detectPlaywrightFailure(node: unknown): boolean {
    if (!node) return false;

    if (Array.isArray(node)) {
      // For test results array, check if ANY test has a final status of 'failed' or 'timedout'
      // Flaky tests will have status 'passed' (the final retry result), so they won't be flagged
      return node.some((child) => {
        if (typeof child === 'object' && child !== null) {
          const obj = child as Record<string, unknown>;
          // Check the test's final status
          if (
            typeof obj.status === 'string' &&
            ['failed', 'timedout'].includes(obj.status.toLowerCase())
          ) {
            return true;
          }
        }
        return this.detectPlaywrightFailure(child);
      });
    }

    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;

      // Only flag as failure if status is 'failed' or 'timedout' (not 'skipped')
      // For flaky tests, the final status in results.json is 'passed', so this won't trigger
      if (
        typeof obj.status === 'string' &&
        ['failed', 'timedout'].includes(obj.status.toLowerCase())
      ) {
        return true;
      }

      // Check for actual errors (not just attempts with errors)
      if (Array.isArray(obj.errors) && obj.errors.length > 0) {
        // Only flag as failure if this is a test-level error, not an attempt-level error
        // Test-level errors indicate the test ultimately failed
        if (obj.status !== 'passed') {
          return true;
        }
      }

      return Object.values(obj).some((value) =>
        this.detectPlaywrightFailure(value),
      );
    }

    return false;
  }

  /**
   * Up to `limit` failing tests in results.json as "<test title>: <first line of its error>", one per spec, in report
   * order; [] when the report is missing or names none. ANSI codes and the run's secrets, in any encoded form, are removed.
   */
  private async playwrightFailures(
    extractedReportsDir: string,
    env?: Record<string, string>,
    limit = 3,
  ): Promise<string[]> {
    const redact = consoleRedactor(
      withEncodedSecretsBlob(this.decodeRuntimeSecretsFromEnv(env), env),
      Infinity,
    );
    // Redacted before the first line is taken: half of a secret with several lines would no longer match. And
    // before the escapes go: a broken one can take the first character of a secret with it.
    const clean = (text: unknown) =>
      typeof text === 'string'
        ? (stripAnsi(redact(text))
            .split('\n')
            .map((line) => line.trim())
            .find(Boolean)
            ?.slice(0, MAX_FAILURE_TEXT_CHARS) ?? '')
        : '';
    try {
      const report = await this.loadPlaywrightReport(extractedReportsDir);
      // results.json nests suites (file, describe) > specs (title) > tests (one per project) > results.
      const found: string[] = [];
      const find = (node: unknown, titles: string[]): void => {
        if (!node || typeof node !== 'object' || found.length >= limit) return;
        const obj = node as Record<string, unknown>;
        const path =
          typeof obj.title === 'string' && obj.title
            ? [...titles, obj.title]
            : titles;
        for (const test of (Array.isArray(obj.tests)
          ? obj.tests
          : []) as PlaywrightTestEntry[]) {
          if (found.length >= limit) return;
          if (!test || !this.isPlaywrightTestFailure(test)) continue;
          const results = Array.isArray(test.results)
            ? [...test.results].reverse()
            : [];
          const failed = results.find(
            (r) => r?.error || (Array.isArray(r?.errors) && r.errors.length),
          );
          const error = (failed?.error ??
            (failed?.errors as unknown[] | undefined)?.[0]) as
            { message?: unknown } | undefined;
          // Drop the file name (the first suite): it is the generated spec file, not the user's test name.
          const title =
            clean(path.slice(1).join(' › ') || path.join(' › ')) ||
            'Unnamed test';
          const message = clean(error?.message);
          found.push(message ? `${title}: ${message}` : title);
          break; // one entry per spec, even when it failed in several projects
        }
        for (const key of ['suites', 'specs'] as const) {
          for (const child of (Array.isArray(obj[key])
            ? obj[key]
            : []) as unknown[]) {
            find(child, path);
          }
        }
      };
      find(report, []);
      return found;
    } catch {
      return [];
    }
  }

  private collectPlaywrightTests(report: unknown): PlaywrightTestEntry[] {
    const collected: PlaywrightTestEntry[] = [];

    const visit = (node: unknown) => {
      if (!node || typeof node !== 'object') {
        return;
      }

      const obj = node as Record<string, unknown>;

      if (Array.isArray(obj.tests)) {
        for (const test of obj.tests) {
          if (test) {
            collected.push(test as PlaywrightTestEntry);
          }
        }
      }

      const nestedCollections: Array<unknown> = [];
      if (Array.isArray(obj.suites)) {
        nestedCollections.push(...(obj.suites as unknown[]));
      }
      if (Array.isArray(obj.projects)) {
        nestedCollections.push(...(obj.projects as unknown[]));
      }
      if (Array.isArray(obj.specs)) {
        nestedCollections.push(...(obj.specs as unknown[]));
      }

      if (nestedCollections.length > 0) {
        nestedCollections.forEach(visit);
      }
    };

    visit(report);
    return collected;
  }

  private determinePlaywrightTestOutcome(
    test: PlaywrightTestEntry,
  ): 'passed' | 'flaky' | 'failed' | 'unknown' {
    // A test.fail() test that failed as expected on a retry has no passed attempt.
    if (test.status === 'flaky') return 'flaky';
    const statuses = this.extractPlaywrightAttemptStatuses(test);
    const hasPassed = statuses.includes('passed');
    const hasFailure = statuses.some((status) =>
      this.isTerminalPlaywrightFailure(status),
    );

    if (hasPassed && hasFailure) {
      return 'flaky';
    }
    if (hasPassed) {
      return 'passed';
    }
    if (hasFailure) {
      return 'failed';
    }
    return 'unknown';
  }

  private isPlaywrightTestFailure(test: PlaywrightTestEntry): boolean {
    // Playwright's own verdict knows about test.fail(), where a failed attempt is the pass. It reports a cut-off
    // test as "skipped", so that one is still judged by its attempts below.
    if (test.status === 'expected' || test.status === 'flaky') return false;
    if (test.status === 'unexpected') return true;

    const statuses = this.extractPlaywrightAttemptStatuses(test);
    const hasPassed = statuses.includes('passed');
    const hasFailure = statuses.some((status) =>
      this.isTerminalPlaywrightFailure(status),
    );

    // Treat as failure only if there is no passing attempt
    if (!hasPassed && hasFailure) {
      return true;
    }

    const topLevelStatus = this.normalizePlaywrightStatus(test?.status);
    if (
      !hasPassed &&
      topLevelStatus &&
      this.isTerminalPlaywrightFailure(topLevelStatus)
    ) {
      return true;
    }

    return false;
  }

  private extractPlaywrightAttemptStatuses(
    test: PlaywrightTestEntry,
  ): string[] {
    const statuses: string[] = [];

    if (Array.isArray(test?.results)) {
      for (const result of test.results) {
        const normalized = this.normalizePlaywrightStatus(result?.status);
        if (normalized) {
          statuses.push(normalized);
        }
      }
    }

    const normalized = this.normalizePlaywrightStatus(test?.status);
    if (normalized) {
      statuses.push(normalized);
    }

    return statuses;
  }

  private normalizePlaywrightStatus(status: unknown): string | null {
    if (!status || typeof status !== 'string') {
      return null;
    }
    return status.toLowerCase();
  }

  private isTerminalPlaywrightFailure(status: string | null): boolean {
    if (!status) {
      return false;
    }

    return ['failed', 'timedout', 'interrupted', 'crashed'].includes(status);
  }
  /**
   * Execute a command safely - uses container isolation exclusively
   * This provides defense-in-depth security for user-supplied scripts
   *
   * IMPORTANT: Container execution is mandatory. Docker must be available.
   */
  private async executeCommandSafely(
    command: string,
    args: string[],
    options: {
      env?: Record<string, string | undefined>;
      cwd?: string;
      shell?: boolean;
      timeout?: number;
      hardDeadlineMs?: number;
      expiresAtMs?: number;
      scriptPath?: string | null; // Path to the script being executed (for container mounting), null for inline mode
      workingDir?: string; // Working directory inside container
      runId?: string; // Run ID for cancellation tracking
      extractFromContainer?: string; // Path inside container to extract
      extractToHost?: string; // Host path where extracted files should be placed
      inlineScriptContent?: string; // Inline script content for container-only execution
      inlineScriptFileName?: string; // Filename for inline script
      additionalFiles?: Record<string, string>; // Additional files for job execution
      ensureDirectories?: string[]; // Directories to create inside container before execution
    } = {},
  ): Promise<{
    success: boolean;
    cancelled?: boolean;
    interrupted?: boolean;
    timedOut?: boolean;
    capacityExhausted?: boolean;
    clusterUnavailable?: boolean;
    runnerFault?: 'cluster' | 'output';
    started?: boolean;
    stdout: string;
    stderr: string;
    executionTimeMs?: number;
    billableMs?: number;
    error?: string;
  }> {
    const startTime = Date.now();
    const runtimeSecrets = withEncodedSecretsBlob(
      this.decodeRuntimeSecretsFromEnv(options.env),
      options.env,
    );

    // Validate execution mode: either scriptPath OR inlineScriptContent must be provided
    const useInlineScript = !!options.inlineScriptContent;
    const useMountedScript = !!options.scriptPath;

    if (!useInlineScript && !useMountedScript) {
      this.logger.error(
        '[Container] Either scriptPath or inlineScriptContent is required',
      );
      return {
        success: false,
        stdout: '',
        stderr:
          'Either scriptPath or inlineScriptContent must be provided for container execution.',
        executionTimeMs: Date.now() - startTime,
      };
    }

    // Resolve working directory: /worker in Docker, process.cwd() locally
    const resolvedWorkingDir =
      options.workingDir ||
      (await this.containerExecutorService.resolveWorkerDir());

    this.logger.debug(
      `[Container] Executing in container: ${command} ${args.join(' ')}`,
    );

    const consoleStream = createSecretStream(
      runtimeSecrets,
      limitLiveOutput(async (text) => {
        if (!options.runId) return;
        try {
          await this.redisService
            .getClient()
            .publish(`k6:run:${options.runId}:console`, text);
        } catch (error) {
          this.logger.warn(
            `Failed to publish run console: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }),
    );

    // Execute in container - this is the only execution path
    const containerResult =
      await this.containerExecutorService.executeInContainer(
        options.scriptPath || null,
        [command, ...args],
        {
          timeoutMs: options.timeout,
          hardDeadlineMs: options.hardDeadlineMs,
          expiresAtMs: options.expiresAtMs,
          runId: options.runId, // Pass runId for cancellation tracking
          env: options.env as Record<string, string>,
          workingDir: resolvedWorkingDir,
          memoryLimitMb: this.containerMemoryLimitMb,
          cpuLimit: this.containerCpuLimit,
          networkMode: 'bridge', // Allow network for Playwright
          autoRemove: true, // Will be disabled automatically if extraction is requested
          extractFromContainer: options.extractFromContainer,
          extractToHost: options.extractToHost,
          // Inline script options for container-only execution
          inlineScriptContent: options.inlineScriptContent,
          inlineScriptFileName: options.inlineScriptFileName,
          additionalFiles: options.additionalFiles, // Additional test files for job execution
          ensureDirectories: options.ensureDirectories,
          onStdoutChunk: options.runId
            ? (chunk) => consoleStream.write(chunk)
            : undefined,
        },
      );

    await consoleStream.flush();

    // Return the container execution result with proper error context
    const redactedStdout = redactConsoleText(
      containerResult.stdout,
      runtimeSecrets,
      containerResult.stdoutTruncated,
    );
    const redactedStderr = redactConsoleText(
      containerResult.stderr,
      runtimeSecrets,
    );
    const redactedError = redactConsoleText(
      containerResult.error,
      runtimeSecrets,
    );

    if (!containerResult.success) {
      this.logger.error(
        `[Container] Container execution failed: ${redactedError || 'Unknown error'}`,
      );
    }

    return {
      success: containerResult.success,
      cancelled: containerResult.cancelled,
      interrupted: containerResult.interrupted,
      timedOut: containerResult.timedOut,
      capacityExhausted: containerResult.capacityExhausted,
      clusterUnavailable: containerResult.clusterUnavailable,
      runnerFault: containerResult.runnerFault,
      started: containerResult.started,
      stdout: redactedStdout,
      stderr: redactedStderr,
      executionTimeMs: containerResult.duration,
      billableMs: containerResult.billableMs ?? 0,
      error: redactedError,
    };
  }

  /**
   * Maps a container /tmp path to the extracted host directory.
   */
  private mapTmpPathToExtracted(
    containerPath: string,
    extractedDir: string,
  ): string {
    const relativePath = path.relative('/tmp', containerPath);
    if (!relativePath || relativePath.startsWith('..')) {
      return path.join(extractedDir, path.basename(containerPath));
    }
    return path.join(extractedDir, relativePath);
  }

  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  private async logExtractedDirectory(
    rootDir: string,
    heading: string,
    maxDepth = 3,
    maxEntries = 200,
  ): Promise<void> {
    try {
      const entries: string[] = [];
      const traverse = async (currentPath: string, depth: number) => {
        if (entries.length >= maxEntries || depth > maxDepth) {
          return;
        }
        const items = await fs.readdir(currentPath, { withFileTypes: true });
        for (const item of items) {
          const relativePath = path.relative(
            rootDir,
            path.join(currentPath, item.name),
          );
          entries.push(
            `${'  '.repeat(depth)}${item.isDirectory() ? '[D]' : '[F]'} ${relativePath || '.'}`,
          );
          if (entries.length >= maxEntries) {
            break;
          }
          if (item.isDirectory()) {
            await traverse(path.join(currentPath, item.name), depth + 1);
          }
        }
      };
      await traverse(rootDir, 0);
      this.logger.warn(heading);
      entries.forEach((entry) => this.logger.warn(entry));
      if (entries.length >= maxEntries) {
        this.logger.warn(
          `[artifact-debug] output truncated after ${maxEntries} entries`,
        );
      }
    } catch (error) {
      this.logger.debug(
        `[artifact-debug] Failed to list ${rootDir}: ${(error as Error).message}`,
      );
    }
  }
  /**
   * Prepares test script content for container execution
   * Returns the script content ready to be passed inline to container
   * Container-only: No host filesystem access needed
   */
  private prepareSingleTest(
    testId: string,
    testScript: string,
    testType?: string,
  ): { scriptContent: string; fileName: string } {
    try {
      return {
        scriptContent: decodeStoredTestScript(testScript),
        // `.agent.spec.ts` selects the agent project (no retries, no browser)
        fileName: `${testId}${testType === 'agent' ? '.agent' : ''}.spec.ts`,
      };
    } catch (error) {
      this.logger.error(
        `[${testId}] Failed to prepare test: ${(error as Error).message}`,
        (error as Error).stack,
      );
      throw new Error(`Test preparation failed: ${(error as Error).message}`);
    }
  }

  /**
   * Formats duration in ms to a human-readable string
   * @param durationMs Duration in milliseconds
   * @returns Formatted duration string like "3s" or "1m 30s"
   */
  private formatDuration(durationMs: number): string {
    const seconds = Math.floor(durationMs / 1000);
    if (seconds < 60) {
      return `${seconds}s`;
    } else {
      const minutes = Math.floor(seconds / 60);
      const remainingSeconds = seconds % 60;
      return remainingSeconds > 0
        ? `${minutes}m ${remainingSeconds}s`
        : `${minutes}m`;
    }
  }

  /**
   * Gets the duration in seconds from milliseconds
   * @param durationMs Duration in milliseconds
   * @returns Total seconds
   */
  private getDurationSeconds(durationMs: number): number {
    return Math.floor(durationMs / 1000);
  }

  /**
   * Prepares file variables for container execution by downloading from S3
   * and creating the file content map + path map for runtime helpers.
   */
  private async prepareFileVariables(
    files: Record<
      string,
      {
        storagePath: string;
        fileName: string;
        mimeType: string;
        fileSize: number | null;
      }
    >,
  ): Promise<{
    additionalFiles: Record<string, string>;
    filePaths: Record<string, string>;
  }> {
    return this.s3Service.prepareFileVariables(files);
  }

  private buildVariableRuntimeEnv(
    variables: Record<string, string>,
    secrets: Record<string, string>,
    filePaths?: Record<string, string>, // key -> container file path
  ): Record<string, string> {
    return {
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
  }

  private prependVariableRuntimeHelpers(script: string): string {
    const runtimeHelpers = `
function __scInstallHelpers() {
  const env = (typeof process !== 'undefined' && process.env) ? process.env : {};

  function parseMap(key) {
    try {
      const encoded = env[key];
      if (!encoded) return {};
      return JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) || {};
    } catch {
      return {};
    }
  }

  const __scVariables = parseMap('SUPERCHECK_VARIABLES_B64');
  const __scSecrets = parseMap('SUPERCHECK_SECRETS_B64');
  const __scSecretValues = Object.values(__scSecrets).filter((v) => typeof v === 'string' && v.length > 0);
  // The encoded map itself would reveal every secret if a test logs process.env.
  if (__scSecretValues.length > 0) __scSecretValues.push(env.SUPERCHECK_SECRETS_B64);
  // Longest first: a short secret replaced inside the map (or a longer secret) would break its match.
  __scSecretValues.sort((a, b) => b.length - a.length);

  function redactText(text) {
    if (typeof text !== 'string' || __scSecretValues.length === 0) return text;
    let out = text;
    for (const secret of __scSecretValues) {
      out = out.split(secret).join('[SECRET]');
    }
    return out;
  }

  function redactValue(value) {
    if (typeof value === 'string') return redactText(value);
    // Keep errors printable: a plain-object copy would log as {} and lose the message and stack.
    if (value instanceof Error) {
      const copy = new Error(redactText(value.message));
      copy.name = value.name;
      copy.stack = redactText(value.stack);
      return copy;
    }
    if (Array.isArray(value)) return value.map(redactValue);
    if (value && typeof value === 'object') {
      const clone = {};
      for (const [k, v] of Object.entries(value)) {
        clone[k] = redactValue(v);
      }
      return clone;
    }
    return value;
  }

  if (typeof console !== 'undefined' && !(console).__scSecretPatched) {
    const methods = ['log', 'info', 'warn', 'error', 'debug', 'dir', 'table', 'trace'];
    for (const method of methods) {
      if (typeof console[method] !== 'function') continue;
      const original = console[method].bind(console);
      console[method] = (...args) => original(...args.map(redactValue));
    }
    Object.defineProperty(console, '__scSecretPatched', { value: true, enumerable: false });
  }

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

  const __scFiles = parseMap('SUPERCHECK_FILES_B64');
  const __scTmpDir = (env.TMPDIR || env.TMP || '/tmp').replace(/\\/+$/, '');

  globalThis.getFile = function getFile(key) {
    const filePath = __scFiles[key];

    if (filePath === undefined) {
      throw new Error(\`File variable '\${key}' is not defined. Make sure you have created a file-type variable with this key.\`);
    }

    return __scTmpDir + '/' + filePath;
  };

  globalThis.readFile = function readFile(key, encoding) {
    const filePath = __scFiles[key];

    if (filePath === undefined) {
      throw new Error(\`File variable '\${key}' is not defined. Make sure you have created a file-type variable with this key.\`);
    }

    const fullPath = __scTmpDir + '/' + filePath;
    const fs = require('fs');
    // A number is the index that keys.map(readFile) adds.
    return fs.readFileSync(fullPath, (typeof encoding !== 'number' && encoding) || 'utf-8');
  };
}
`;

    // Hoisted from below the script, so reports and stack traces keep the user's own line numbers. The empty lines
    // keep the helpers out of a code frame, which shows up to three lines after the error.
    return `__scInstallHelpers(); ${script}\n\n\n${runtimeHelpers}`;
  }

  private decodeRuntimeSecretsFromEnv(
    env?: Record<string, string | undefined>,
  ): Record<string, string> {
    const encodedSecrets = env?.SUPERCHECK_SECRETS_B64;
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
      return {};
    }
  }

  /**
   * Cleanup method called when service is being destroyed
   */
  onModuleDestroy() {
    this.logger.log(
      'ExecutionService cleanup: clearing intervals and active executions',
    );

    // Clear intervals
    if (this.memoryCleanupInterval) {
      clearInterval(this.memoryCleanupInterval);
    }
    if (this.gcInterval) {
      clearInterval(this.gcInterval);
    }

    // Clear active executions without killing processes
    this.activeExecutions.clear();

    // Removed aggressive browser process cleanup
  }
}
