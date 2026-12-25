/**
 * Secure Script Execution Service
 *
 * Production execution backend:
 *
 * - `kubernetes`: Used for both cloud and self-hosted Docker/K3s deployments.
 *   Creates an ephemeral Job in the
 *   `supercheck-execution` namespace so untrusted code is isolated away from the
 *   long-lived worker control plane.
 */

import { isSelfHostedEnvironment } from '../runtime-mode';
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as fs from 'fs/promises';
import * as crypto from 'crypto';
import * as path from 'path';
import * as tar from 'tar';
import type * as k8s from '@kubernetes/client-node';
import { PassThrough, Readable, Writable } from 'stream';
import { finished } from 'stream/promises';
import { StringDecoder } from 'string_decoder';
import { CancellationService } from '../services/cancellation.service';
import { inFlightCount, stopIntake, trackInFlight } from '../shutdown-intake';
import {
  type ImagePullPolicy,
  isMutableImageReference,
  parseImagePullPolicyOverride,
} from '../utils/image-reference';
import { EGRESS_GUARD_MAX_WAIT_MS, EGRESS_GUARD_SCRIPT } from './egress-guard';
import { TIMEOUTS } from '../constants/timeouts.constants';
import { EXECUTION_QUOTA_ERROR } from '../capacity-deferral';
import { networkErrorCodes } from '../utils/network-error';
import { getErrorMessage } from '../validation/data-sanitizer';
import { parsePositiveIntEnv } from '../utils/positive-int-env';

/** Recorded for a run whose execution Job the shutdown drain deleted. */
export const WORKER_INTERRUPTED_ERROR = 'Interrupted by worker restart';

export { EXECUTION_QUOTA_ERROR };

/** Capacity was full, but the run could not be proven unstarted, so it is not re-queued. */
export const EXECUTION_QUOTA_UNCONFIRMED_ERROR =
  'Execution capacity was full and the run could not be confirmed as not started, so it was not retried';

/**
 * The worker could not reach the Kubernetes API (refused, timed out, credentials rejected, server error)
 * before an execution Job existed. The run never started: a cluster fault, not the test's or the target's.
 */
export const CLUSTER_UNAVAILABLE_ERROR =
  'The execution cluster could not be reached: the run did not start and waits to retry';

/** One-off calls during a run are repeated for about 20 seconds, the time an API server restart takes. */
const CLUSTER_CALL_ATTEMPTS = 8;
const CLUSTER_CALL_RETRY_MS = 3000;
/** Rejection of ContainerExecutorService.bounded. */
const REQUEST_TIMED_OUT = 'Kubernetes request timed out';

/** What users see when Kubernetes fails after the Job was created; the raw text names internal addresses. */
export const CLUSTER_LOST_ERROR =
  'The execution cluster stopped answering while the test was running';

/** The files a run left behind exceed MAX_ARTIFACT_ARCHIVE_BYTES. */
export const EXECUTION_OUTPUT_TOO_LARGE_ERROR =
  'The files this run produced are larger than 100 MB, so its report could not be saved';
/** The run's own files were refused: caused by the test, unlike a cluster fault. */
export class ExecutionOutputError extends Error {}

const CLUSTER_NETWORK_ERROR =
  /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND)\b|socket hang up/i;

/** A Kubernetes API call failed for a reason that is the cluster's, not the run's. */
export function isClusterUnavailable(error: unknown): boolean {
  const { code, message, name } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
    name?: unknown;
  };
  // KUBERNETES_REQUEST_TIMEOUT_MS ended the request.
  if (name === 'AbortError') return true;
  if (typeof code === 'number') return code === 401 || code >= 500;
  // Codes on the error and its cause chain: undici throws `TypeError: fetch failed` with the code on `cause`.
  if (networkErrorCodes(error).some((c) => CLUSTER_NETWORK_ERROR.test(c)))
    return true;
  return typeof message === 'string' && CLUSTER_NETWORK_ERROR.test(message);
}

/** The connection to a pod ended before its command did, so what arrived may be incomplete. */
class ExecCutError extends Error {}

/** The Kubernetes client rejects a failed exec with a WebSocket event: its error, with the network code, is inside. */
function execError(rejection: unknown): unknown {
  const { error, message } = (rejection ?? {}) as {
    error?: unknown;
    message?: unknown;
  };
  if (rejection instanceof Error) return rejection;
  if (error instanceof Error) return error;
  return typeof message === 'string' && message
    ? new Error(message)
    : rejection;
}

/** The API server is restarting, changing leader or shedding load: the same call can succeed a moment later. */
function isTransientClusterError(error: unknown): boolean {
  const { code, message } = (error ?? {}) as {
    code?: unknown;
    message?: unknown;
  };
  return (
    error instanceof ExecCutError ||
    isClusterUnavailable(error) ||
    code === 429 ||
    // A refused exec carries its HTTP status only in the message.
    (typeof message === 'string' &&
      (message === REQUEST_TIMED_OUT ||
        /Unexpected server response: (429|5\d\d)/.test(message)))
  );
}

/** KUBECONFIG points at nothing usable (Docker bind-mounts a missing host file as a directory). */
class KubeconfigMissingError extends Error {}

/** Connection refused: nothing listens at the API address, so retrying a status check will not help. */
function isConnectionRefused(error: unknown): boolean {
  return (
    error instanceof KubeconfigMissingError ||
    networkErrorCodes(error).some((c) => /ECONNREFUSED/.test(c)) ||
    /ECONNREFUSED/.test(String((error as { message?: unknown })?.message))
  );
}

/** The pod never appeared because the namespace ResourceQuota stayed full. */
class ExecutionQuotaError extends Error {}

/** A Kubernetes API 403 caused by the namespace ResourceQuota (not RBAC or admission policy). */
function isQuotaRejection(error: unknown): boolean {
  if (error instanceof ExecutionQuotaError) return true;
  const { code, body, message } = (error ?? {}) as {
    code?: unknown;
    body?: unknown;
    message?: unknown;
  };
  const text = `${typeof message === 'string' ? message : ''} ${typeof body === 'string' ? body : JSON.stringify(body ?? '')}`;
  return code === 403 && /exceeded quota/i.test(text);
}

export interface ContainerExecutionOptions {
  /**
   * Run ID for cancellation tracking.
   * If provided, the executor will poll for cancellation signals.
   */
  runId?: string;

  /**
   * Timeout in milliseconds.
   */
  timeoutMs?: number;
  hardDeadlineMs?: number;
  expiresAtMs?: number;

  /**
   * Memory limit in megabytes (validated but advisory — actual enforcement
   * is at the container runtime level via Docker/K8s resource limits).
   */
  memoryLimitMb?: number;

  /**
   * CPU limit (fraction of CPU, e.g., 0.5 for 50%).
   * Validated but advisory — actual enforcement is at the container runtime level.
   */
  cpuLimit?: number;

  /**
   * Environment variables to pass to the execution process.
   */
  env?: Record<string, string>;

  /**
   * Working directory for the child process.
   */
  workingDir?: string;

  /**
   * Container image (ignored — included for caller compatibility).
   */
  image?: string;

  /**
   * Network mode (reserved for future use).
   */
  networkMode?: 'none' | 'bridge' | 'host';

  /**
   * Whether to remove container after execution (reserved for future use).
   */
  autoRemove?: boolean;

  /**
   * Path to extract after execution (same local filesystem).
   */
  extractFromContainer?: string;

  /**
   * Host path where extracted files should be placed.
   * Required if extractFromContainer is specified.
   */
  extractToHost?: string;

  /**
   * Inline script content to write before execution.
   */
  inlineScriptContent?: string;

  /**
   * Filename for inline script (required if inlineScriptContent is provided).
   * Example: 'test.spec.ts'
   */
  inlineScriptFileName?: string;

  /**
   * Additional files to write before execution.
   * Key: relative path, Value: file content.
   */
  additionalFiles?: Record<string, string>;

  /**
   * Directories to create before execution.
   */
  ensureDirectories?: string[];

  /**
   * Streaming hooks for stdout/stderr chunks (used for live log streaming).
   */
  onStdoutChunk?: (chunk: string) => void | Promise<void>;
  onStderrChunk?: (chunk: string) => void | Promise<void>;
}

export interface ContainerExecutionResult {
  success: boolean;
  exitCode: number;
  stdout: string;
  /** The size limit cut `stdout`. The caller masks secrets in it and adds the note, see redactConsoleText. */
  stdoutTruncated?: boolean;
  stderr: string;
  duration: number;
  /**
   * Wall-clock time the execution container actually ran, from the container
   * status reported by Kubernetes. Zero when there is no evidence the container
   * started (preflight/validation failures, scheduling or image-pull timeouts,
   * cancellation while pending), and zero for a run that our own restart or
   * outage cut off, so use `started` to tell whether it ran. Billing and usage
   * metering must use this, not `duration`.
   */
  billableMs?: number;
  timedOut: boolean;
  cancelled?: boolean;
  /** Kubernetes reported the container started. Billable time can still be zero for a sub-second run, so retry guards use this. */
  started?: boolean;
  /** The worker restart ended this execution (its Job was deleted by shutdown, or never created). Not a user cancellation. */
  interrupted?: boolean;
  /** The namespace ResourceQuota was full and no pod exists, so the run never started and can be re-queued. */
  capacityExhausted?: boolean;
  /** The Kubernetes API was unreachable before the execution Job existed, so the run never started and can be re-queued. */
  clusterUnavailable?: boolean;
  /**
   * The failure is not a verdict on the test or its target: `cluster` when the runner or Kubernetes failed,
   * `output` when the files the test produced could not be accepted.
   */
  runnerFault?: 'cluster' | 'output';
  error?: string;
}

type CollectedOutput = Pick<
  ContainerExecutionResult,
  'stdout' | 'stdoutTruncated'
>;

/** Last container-start evidence observed while polling an execution pod. */
interface ContainerStartEvidence {
  startedAtMs: number | null;
  finishedAtMs: number | null;
  /** From and to of each time the Kubernetes API did not answer. A finished script waits for us meanwhile, so it is not billed. */
  outages?: Array<[fromMs: number, toMs: number]>;
  /** When a read of the pod last failed. Unlike our commands in its container, the run's own code cannot break that. */
  apiFailedAtMs?: number;
}

/** Notes when Kubernetes stops answering one kind of call, and when it is back. */
function trackOutage(evidence: ContainerStartEvidence) {
  let current: [number, number] | undefined;
  return {
    /** Returns when this outage began. */
    failed(calledAt: number): number {
      if (!current)
        (evidence.outages ??= []).push((current = [calledAt, Infinity]));
      return current[0];
    },
    over(): void {
      if (current) current[1] = Date.now();
      current = undefined;
    },
  };
}

/** Billable time for a container: zero unless Kubernetes reported it started. */
/** Kubernetes reports the zero time (epoch) for containers that never started. */
const MIN_PLAUSIBLE_START_MS = Date.UTC(2000, 0, 1);
/** Longest wait for the execution pod to appear (the 120s in its error messages). */
export const EXECUTION_POD_WAIT_MS = 120_000;

/** Job activeDeadline is the timeout plus 120s; allow the same grace here. */
const BILLABLE_DEADLINE_GRACE_MS = 150_000;
const CANCELLATION_LOOKUP_TIMEOUT_MS = 5_000;
/** The client sets no limit, so a half-open connection would hold the worker's only execution slot for good. */
const KUBERNETES_REQUEST_TIMEOUT_MS = 30_000;
/** Longest unbroken failure to read a pod before the run is given up (an API restart or failover is shorter). */
const POD_READ_OUTAGE_MS = 120_000;
/** Kubernetes counts a Job's deadline from a start time in whole seconds, so it can be a little ahead of our count. */
const JOB_DEADLINE_MARGIN_MS = 2_000;
/** Kubernetes shows that a machine shut down only after its containers have ended. */
const POD_STATE_DELAY_MS = 5_000;

/** Kubernetes stopped the pod because its machine was short of memory or disk. */
const isEvicted = (pod: k8s.V1Pod): boolean => pod.status?.reason === 'Evicted';

const hasCondition = (pod: k8s.V1Pod, type: string, status: string): boolean =>
  pod.status?.conditions?.some(
    (condition) => condition.type === type && condition.status === status,
  ) === true;

/**
 * Whether the pod's machine stopped reporting, or Kubernetes took the pod off it. Kubernetes marks every pod of a
 * silent machine as not ready. Ours has no readiness probe, so while its container runs nothing else does that.
 */
function lostItsMachine(pod: k8s.V1Pod): boolean {
  return (
    hasCondition(pod, 'DisruptionTarget', 'True') ||
    (hasCondition(pod, 'Ready', 'False') &&
      pod.status?.containerStatuses?.some(
        (container) =>
          container.name === 'execution' && !!container.state?.running,
      ) === true)
  );
}

function hasStartEvidence(evidence: ContainerStartEvidence): boolean {
  return (
    evidence.startedAtMs !== null &&
    evidence.startedAtMs >= MIN_PLAUSIBLE_START_MS
  );
}

export function computeBillableMs(
  evidence: ContainerStartEvidence,
  timeoutMs?: number,
): number {
  if (
    evidence.startedAtMs === null ||
    evidence.startedAtMs < MIN_PLAUSIBLE_START_MS
  ) {
    return 0;
  }
  const end = evidence.finishedAtMs ?? Date.now();
  // Only what an outage took out of the container's own run time, and never twice where two overlap.
  let elapsed = Math.max(0, end - evidence.startedAtMs);
  let countedTo = evidence.startedAtMs;
  for (const [from, to] of [...(evidence.outages ?? [])].sort(
    (a, b) => a[0] - b[0],
  )) {
    const start = Math.max(from, countedTo);
    const stop = Math.min(to, end);
    if (stop <= start) continue;
    elapsed -= stop - start;
    countedTo = stop;
  }
  // A container cannot outlive its Job's deadline, so never bill past it
  // (guards against clock skew or malformed timestamps).
  return timeoutMs === undefined
    ? elapsed
    : Math.min(elapsed, timeoutMs + BILLABLE_DEADLINE_GRACE_MS);
}

/** Internal validated resource limits */
interface ValidatedLimits {
  valid: boolean;
  error?: string;
  memoryLimitMb: number;
  cpuLimit: number;
  timeoutMs: number;
}

interface ExecSocket {
  readonly readyState: number;
  close(): void;
  on(event: 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

// Reads of a deleted Job's pod while waiting for it to be gone or terminating.
const POD_TERMINATING_READS = 5;
// Waiting reasons that point at the image or pod config, not capacity; report them as a timeout so they show.
const POD_START_FAILURES = new Set([
  'ErrImagePull',
  'ImagePullBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CreateContainerError',
  'ErrImageNeverPull',
  'RunContainerError',
  'ContainerStatusUnknown',
]);

@Injectable()
export class ContainerExecutorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ContainerExecutorService.name);
  private podTerminatingPollMs = 1000;
  private static readonly WORKSPACE_ROOT = '/tmp/supercheck';
  private static readonly POST_EXECUTION_GRACE_SECONDS = 300;
  private static readonly DEFAULT_DNS_OPTIONS: ReadonlyArray<k8s.V1PodDNSConfigOption> =
    Object.freeze([
      { name: 'ndots', value: '1' },
      { name: 'timeout', value: '2' },
      { name: 'attempts', value: '3' },
    ]);
  private static readonly SLOW_POD_STARTUP_WARN_MS = 5_000;
  private static readonly POD_EVENT_CHECK_MS = 5_000;
  private static readonly QUOTA_POD_RECHECK_MS = 2_000;
  /** Consecutive unverifiable activity checks (10s apart) before failing loudly. */
  private static readonly MAX_UNCERTAIN_EXECUTION_CHECKS = 30;
  // Refused connections fail fast (the 3rd failed check, about 20-30s at the 10s redelivery delay) so a missing cluster is not a 5 minute hang.
  private static readonly MAX_REFUSED_EXECUTION_CHECKS = 3;
  private static readonly OUTCOME_POLL_FAST_UNTIL_MS = 15_000;
  private static readonly OUTCOME_POLL_MEDIUM_UNTIL_MS = 120_000;
  private static readonly OUTCOME_POLL_FAST_MS = 1_000;
  private static readonly OUTCOME_POLL_MEDIUM_MS = 2_000;
  private static readonly OUTCOME_POLL_SLOW_MS = 5_000;
  private readonly activeCancellationIntervals: Set<NodeJS.Timeout> = new Set();

  /** Max combined stdout+stderr size in bytes (10 MB) */
  private static readonly MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
  private static readonly LOG_SNAPSHOT_HEADROOM_BYTES = 64 * 1024;
  private static readonly EXEC_SOCKET_TIMEOUT_MS = 30_000;
  private static readonly EXEC_TEXT_MAX_BYTES = 4096;
  private static readonly DEFAULT_ARTIFACT_SOCKET_TIMEOUT_MS = 5 * 60_000;
  private static readonly PAYLOAD_CHUNK_BYTES = 700 * 1024;

  /** Max artifact tar archive size in bytes (100 MB) */
  private static readonly MAX_ARTIFACT_ARCHIVE_BYTES = 100 * 1024 * 1024;

  /**
   * Memory overhead added to the pod memory limit to account for:
   * - gVisor Sentry process (~100 MB)
   * - /dev/shm tmpfs counts against cgroup memory in K8s (unlike Docker --shm-size)
   *
   * In Docker, --memory and --shm-size are independent limits.
   * In Kubernetes, emptyDir with medium: Memory counts against the container's
   * cgroup memory limit.  Without this headroom, tests that used close to the
   * Docker memory ceiling will OOM under K8s/gVisor.
   */
  private static readonly SHM_SIZE_MB = 512;
  private static readonly GVISOR_SENTRY_OVERHEAD_MB = 150;
  private static readonly TOTAL_MEMORY_OVERHEAD_MB =
    ContainerExecutorService.SHM_SIZE_MB +
    ContainerExecutorService.GVISOR_SENTRY_OVERHEAD_MB;
  private static readonly DEFAULT_EPHEMERAL_STORAGE_REQUEST = '1Gi';
  private static readonly DEFAULT_EPHEMERAL_STORAGE_LIMIT = '8Gi';
  private static readonly RESOURCE_QUANTITY_RE =
    /^([1-9]\d*)(m|Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/;

  /** Allowed filename pattern: alphanumeric, dots, hyphens, underscores */
  private static readonly SAFE_FILENAME_RE = /^[\w.-]+$/;
  private readonly defaultImage: string;
  /** Validated `EXECUTION_IMAGE_PULL_POLICY`, resolved once at startup. */
  private readonly executionImagePullPolicyOverride?: ImagePullPolicy;
  private readonly executionNamespace: string;
  private readonly executionRuntimeClassName: string | undefined;
  private readonly executionNodeSelector?: Record<string, string>;
  private readonly executionTolerations?: k8s.V1Toleration[];
  private readonly executionDnsNameservers?: string[];
  private readonly executionEphemeralStorageRequest: string;
  private readonly executionEphemeralStorageLimit: string;
  private readonly executionTmpSizeLimit: string;
  private readonly maxExecutionEphemeralStorageLimit: string;
  private readonly artifactSocketTimeoutMs: number;
  private readonly maxExecutionMemoryLimitMb: number;
  private readonly maxExecutionCpuLimit: number;
  private k8sModule: typeof import('@kubernetes/client-node') | null = null;
  private kubeConfig: k8s.KubeConfig | null = null;
  private batchApi: k8s.BatchV1Api | null = null;
  private coreApi: k8s.CoreV1Api | null = null;
  /** Set once any Kubernetes API call succeeds; a later refusal is an API restart, not a missing cluster. */
  private kubernetesReachable = false;
  private podEventsUnavailableLogged = false;
  private logClient: k8s.Log | null = null;
  private execClient: k8s.Exec | null = null;
  // Runs whose Job the shutdown drain deleted; their pod disappearing is not a user cancellation.
  private readonly shutdownDeletedRunIds = new Set<string>();
  // Set once the drain ended: nothing may create a new execution Job after that.
  private shuttingDown = false;
  private readonly runningJobs: Map<string, string> = new Map();
  private readonly uncertainExecutionChecks: Map<string, number> = new Map();
  /** Track pods that have already logged an exec failure at warn level to avoid log spam. */
  private readonly execFailureLogged: Set<string> = new Set();

  /**
   * Choose the execution Job pull policy.
   *
   * Mutable references (`:latest` or untagged) are pulled on every run so a
   * sandboxed run cannot use a stale cached image that drifted from the worker
   * control plane. Immutable references (explicit tag or digest) use the
   * cheaper `IfNotPresent`. `EXECUTION_IMAGE_PULL_POLICY` overrides this for
   * environments that intentionally serve a preloaded image without a registry.
   */
  private resolveExecutionImagePullPolicy(image: string): ImagePullPolicy {
    return (
      this.executionImagePullPolicyOverride ??
      (isMutableImageReference(image) ? 'Always' : 'IfNotPresent')
    );
  }

  constructor(
    private configService: ConfigService,
    private cancellationService: CancellationService,
  ) {
    const configuredImage = this.configService
      .get<string>('WORKER_IMAGE')
      ?.trim();
    const isCloudProduction =
      process.env.NODE_ENV === 'production' && !isSelfHostedEnvironment();
    if (isCloudProduction && !configuredImage) {
      throw new Error(
        'WORKER_IMAGE must be explicitly configured in cloud production',
      );
    }
    this.defaultImage =
      configuredImage || 'ghcr.io/supercheck-io/supercheck/worker:latest';

    const pullPolicyOverride = parseImagePullPolicyOverride(
      this.configService.get<string>('EXECUTION_IMAGE_PULL_POLICY'),
    );
    if (pullPolicyOverride.invalidOverride) {
      this.logger.warn(
        `Ignoring invalid EXECUTION_IMAGE_PULL_POLICY="${pullPolicyOverride.invalidOverride}"; expected "Always", "IfNotPresent", or "Never".`,
      );
    }
    this.executionImagePullPolicyOverride = pullPolicyOverride.policy;

    if (
      isMutableImageReference(this.defaultImage) &&
      this.resolveExecutionImagePullPolicy(this.defaultImage) === 'Always'
    ) {
      this.logger.warn(
        `Execution image "${this.defaultImage}" uses a mutable tag. ` +
          'Jobs will pull on every run to avoid drifting from the worker ' +
          'control plane. Pin WORKER_IMAGE to a release tag or digest.',
      );
    }
    this.executionNamespace = this.configService.get<string>(
      'EXECUTION_NAMESPACE',
      'supercheck-execution',
    );
    const runtimeClass = this.configService
      .get<string>('EXECUTION_RUNTIME_CLASS_NAME', 'gvisor')
      ?.trim();
    this.executionRuntimeClassName =
      runtimeClass === 'none' || runtimeClass === ''
        ? undefined
        : runtimeClass || 'gvisor';
    if (isCloudProduction && !this.executionRuntimeClassName) {
      throw new Error(
        'EXECUTION_RUNTIME_CLASS_NAME=gvisor is required in cloud production',
      );
    }
    // Placement decides where execution pods physically run (e.g. EU-only).
    // In cloud production a malformed value must stop the worker instead of
    // silently running with no pinning.
    // SELF_HOSTED=1 is a supported spelling of self-hosted mode.
    const strictPlacement = isCloudProduction && !isSelfHostedEnvironment();
    this.executionNodeSelector = this.parseExecutionNodeSelector(
      this.configService.get<string>('EXECUTION_NODE_SELECTOR'),
      strictPlacement,
    );
    const workerLocation = (
      this.configService.get<string>('WORKER_LOCATION') ?? ''
    )
      .trim()
      .toLowerCase();
    const selectedRegion = this.executionNodeSelector?.region?.toLowerCase();
    if (
      strictPlacement &&
      selectedRegion &&
      workerLocation &&
      workerLocation !== 'local' &&
      selectedRegion !== workerLocation
    ) {
      throw new Error(
        `EXECUTION_NODE_SELECTOR region "${selectedRegion}" does not match WORKER_LOCATION "${workerLocation}"`,
      );
    }
    this.executionTolerations = this.parseExecutionTolerations(
      this.configService.get<string>('EXECUTION_TOLERATIONS_JSON'),
      strictPlacement,
    );
    this.executionDnsNameservers = this.parseExecutionDnsNameservers(
      this.configService.get<string>('EXECUTION_DNS_NAMESERVERS'),
    );
    this.executionEphemeralStorageRequest = this.resolveResourceQuantity(
      'EXECUTION_EPHEMERAL_STORAGE_REQUEST',
      ContainerExecutorService.DEFAULT_EPHEMERAL_STORAGE_REQUEST,
    );
    this.executionEphemeralStorageLimit = this.resolveResourceQuantity(
      'EXECUTION_EPHEMERAL_STORAGE_LIMIT',
      ContainerExecutorService.DEFAULT_EPHEMERAL_STORAGE_LIMIT,
    );
    this.executionTmpSizeLimit = this.resolveResourceQuantity(
      'EXECUTION_TMP_EMPTYDIR_SIZE_LIMIT',
      this.executionEphemeralStorageLimit,
    );
    this.maxExecutionEphemeralStorageLimit = this.resolveResourceQuantity(
      'EXECUTION_MAX_EPHEMERAL_STORAGE_LIMIT',
      '10Gi',
    );
    this.validateEphemeralStorageConfiguration();
    this.artifactSocketTimeoutMs = this.resolvePositiveInteger(
      'EXECUTION_ARTIFACT_SOCKET_TIMEOUT_MS',
      ContainerExecutorService.DEFAULT_ARTIFACT_SOCKET_TIMEOUT_MS,
    );
    // These defaults match the execution LimitRange applied to the cluster. Memory
    // excludes the fixed 662 MiB gVisor + /dev/shm overhead added to every Job.
    this.maxExecutionMemoryLimitMb = this.resolvePositiveInteger(
      'EXECUTION_MAX_MEMORY_LIMIT_MB',
      3434,
    );
    this.maxExecutionCpuLimit = this.resolvePositiveNumber(
      'EXECUTION_MAX_CPU_LIMIT',
      2,
    );
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.ensureKubernetesClients();
    } catch (error) {
      if (!(error instanceof KubeconfigMissingError)) throw error;
      // Monitors and other non-execution features still work, so stay up; each run re-checks and fails with this message.
      this.logger.error(error.message);
    }
    this.logger.log('Container executor initialized');
    this.logger.log(`Execution namespace: ${this.executionNamespace}`);
    this.logger.log(`Default execution image: ${this.defaultImage}`);
    this.logger.log(
      `Execution runtimeClassName: ${this.executionRuntimeClassName ?? 'none (default runtime)'}`,
    );
    if (!this.executionRuntimeClassName) {
      this.logger.warn(
        'Sandbox isolation is DISABLED (EXECUTION_RUNTIME_CLASS_NAME=none). ' +
          'User-submitted code will run without gVisor protection. ' +
          'Do NOT use this setting in production.',
      );
    }
    if (this.executionNodeSelector) {
      this.logger.log(
        `Execution nodeSelector: ${JSON.stringify(this.executionNodeSelector)}`,
      );
    }
    if (this.executionTolerations?.length) {
      this.logger.log(
        `Execution tolerations: ${JSON.stringify(this.executionTolerations)}`,
      );
    }
    if (this.executionDnsNameservers?.length) {
      this.logger.log(
        `Execution DNS nameservers: ${this.executionDnsNameservers.join(', ')} (dnsPolicy: None, ndots=1, timeout=2, attempts=3)`,
      );
    } else {
      this.logger.log(
        'Execution DNS policy: ClusterFirst with resolver options ndots=1, timeout=2, attempts=3',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    // Ordering: queue consumers stop fetching first (the drain below would otherwise be refilled
    // by the next job), and they only close in onApplicationShutdown, after this drain.
    await stopIntake();
    // Give in-flight runs a bounded window to finish before deleting the Jobs that are still
    // alive. The window must stay below the orchestrator's grace period (Kubernetes
    // terminationGracePeriodSeconds, default 30s; Compose stop_grace_period, 30s in the bundled
    // files), or the process is SIGKILLed before the cleanup below runs. Raise that grace period
    // before raising this value; the cap covers a 60-minute run plus margin.
    const raw = process.env.WORKER_SHUTDOWN_DRAIN_MS?.trim();
    const configured = raw ? Number(raw) : NaN; // blank means the default
    const drainMs =
      Number.isFinite(configured) && configured >= 0
        ? Math.min(configured, 3_900_000)
        : 20_000;
    // Monotonic clock: a wall-clock step must not stretch or cut the window.
    const drainDeadline = performance.now() + drainMs;
    // inFlightCount covers work that is still in admission or setup (no Job in runningJobs yet).
    while (
      (this.runningJobs.size > 0 || inFlightCount() > 0) &&
      performance.now() < drainDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    this.shuttingDown = true;

    // Clear all cancellation intervals
    for (const interval of this.activeCancellationIntervals) {
      clearInterval(interval);
    }
    this.activeCancellationIntervals.clear();

    const jobCleanup = Array.from(this.runningJobs.entries()).map(
      async ([runId, jobName]) => {
        this.logger.warn(
          `Deleting orphaned execution job ${jobName} for ${runId}`,
        );
        // Marked first so the run reads as interrupted by the restart, not cancelled by the user.
        this.shutdownDeletedRunIds.add(runId);
        await this.deleteExecutionJob(jobName);
      },
    );
    await Promise.allSettled(jobCleanup);
    this.runningJobs.clear();
  }

  /**
   * Whether a live execution Job exists for the run. When Kubernetes cannot be
   * queried the answer is "assume active" so a live run is never duplicated or
   * marked terminal. Queue processors pass `boundUncertainty` so a prolonged API
   * outage fails loudly instead of re-delaying the run forever.
   */
  async hasActiveExecution(
    runId: string,
    options: {
      boundUncertainty?: boolean;
      /** Lazy: only asked after a refused connection. Absent means "assume started" (safe). */
      runStarted?: () => Promise<boolean>;
    } = {},
  ): Promise<boolean> {
    if (this.runningJobs.has(runId)) return true;

    try {
      const jobs = await this.listLiveJobs(runId);
      this.kubernetesReachable = true;
      this.uncertainExecutionChecks.delete(runId);
      // Its worker died, so nobody else watches for the cancellation. The caller looks again until the Job is gone.
      if (jobs.length > 0 && (await this.cancellationRequested(runId)))
        for (const job of jobs)
          await this.deleteExecutionJob(job.metadata?.name ?? '');
      return jobs.length > 0;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Unable to verify Kubernetes execution state for ${runId}: ${reason}`,
      );
      if (options.boundUncertainty) {
        const uncertain = (this.uncertainExecutionChecks.get(runId) ?? 0) + 1;
        // Fast fail only for a run that never started: a started run may own a live Pod
        // that a brief API outage must not mark failed.
        const refused =
          !this.kubernetesReachable &&
          isConnectionRefused(error) &&
          !(await (options.runStarted
            ? options.runStarted().catch(() => true)
            : true));
        const max = refused
          ? ContainerExecutorService.MAX_REFUSED_EXECUTION_CHECKS
          : ContainerExecutorService.MAX_UNCERTAIN_EXECUTION_CHECKS;
        if (uncertain >= max) {
          this.uncertainExecutionChecks.delete(runId);
          if (refused) {
            this.logger.error(
              `Run ${runId} failed: execution cluster unreachable (${reason}). Run setup-k3s.sh on the host, then restart the worker.`,
            );
          }
          // fastFail: only the never-claimed bound; the tolerant 30-check bound must fail a claimed run too.
          throw Object.assign(
            new Error(
              `Unable to verify Kubernetes execution state for ${runId} after ${max} attempts: ${reason}`,
            ),
            { fastFail: refused },
          );
        }
        this.uncertainExecutionChecks.set(runId, uncertain);
      }
      // Fail safe: uncertainty must not cause a live run to be marked terminal.
      return true;
    }
  }

  /** Bounded: with Redis down the lookup waits for it instead of failing, and would hold the caller. */
  private cancellationRequested(runId: string): Promise<boolean> {
    return Promise.race([
      this.cancellationService.isCancelled(runId).catch(() => false),
      this.sleep(CANCELLATION_LOOKUP_TIMEOUT_MS).then(() => false),
    ]);
  }

  private async listLiveJobs(runId: string): Promise<k8s.V1Job[]> {
    await this.ensureKubernetesClients();
    const jobs = await this.batchApi!.listNamespacedJob({
      namespace: this.executionNamespace,
      labelSelector: `supercheck.io/run-id=${this.buildLabelValue(runId)}`,
    });
    return jobs.items.filter(
      (job) =>
        (job.status?.succeeded ?? 0) === 0 &&
        !job.status?.completionTime &&
        (job.status?.failed ?? 0) === 0,
    );
  }

  // =====================================================================
  //  PUBLIC API
  // =====================================================================

  /**
   * Resolves the worker directory. Returns `/worker` if it exists (Docker),
   * otherwise falls back to `process.cwd()` (local dev).
   */
  async resolveWorkerDir(): Promise<string> {
    try {
      await fs.access('/worker');
      return '/worker';
    } catch {
      return process.cwd();
    }
  }

  /**
   * Resolves the Playwright browsers path. Returns `/ms-playwright` if it
   * exists (Docker image with pre-installed browsers), otherwise `undefined`
   * so Playwright falls back to its system default (e.g. ~/Library/Caches/ms-playwright).
   */
  async resolveBrowsersPath(): Promise<string | undefined> {
    try {
      await fs.access('/ms-playwright');
      return '/ms-playwright';
    } catch {
      return undefined;
    }
  }

  /**
   * Executes a script in a separate ephemeral Kubernetes Job.
   *
   * All callers (execution.service.ts, k6-execution.service.ts) pass the
   * same arguments — gVisor isolation is transparent at the runtime level.
   */
  async executeInContainer(
    scriptPath: string | null,
    command: string[],
    options: ContainerExecutionOptions = {},
  ): Promise<ContainerExecutionResult> {
    if (this.shuttingDown) {
      return {
        success: false,
        exitCode: 137,
        stdout: '',
        stderr: '',
        duration: 0,
        billableMs: 0,
        timedOut: false,
        interrupted: true,
        error: WORKER_INTERRUPTED_ERROR,
      };
    }
    return trackInFlight(() =>
      this.executeInContainerCounted(scriptPath, command, options),
    );
  }

  private async executeInContainerCounted(
    scriptPath: string | null,
    command: string[],
    options: ContainerExecutionOptions,
  ): Promise<ContainerExecutionResult> {
    if (options.networkMode && options.networkMode !== 'bridge') {
      throw new Error(
        `Unsupported Kubernetes execution network mode: ${options.networkMode}`,
      );
    }
    // Validate that scriptPath is null (legacy mode is not supported)
    if (scriptPath !== null) {
      return {
        success: false,
        exitCode: 1,
        stdout: '',
        stderr:
          'Legacy mode with scriptPath is no longer supported. Use inlineScriptContent instead.',
        duration: 0,
        timedOut: false,
        error: 'Legacy execution mode not supported',
      };
    }

    // Validate inline script options
    if (!options.inlineScriptContent) {
      return {
        success: false,
        exitCode: 1,
        stdout: '',
        stderr: 'inlineScriptContent is required for container execution',
        duration: 0,
        timedOut: false,
        error: 'Missing inline script content',
      };
    }

    if (!options.inlineScriptFileName) {
      return {
        success: false,
        exitCode: 1,
        stdout: '',
        stderr:
          'inlineScriptFileName is required when using inlineScriptContent',
        duration: 0,
        timedOut: false,
        error: 'Missing script filename',
      };
    }

    // Validate filename safety — reject path traversal and shell metacharacters
    if (
      !ContainerExecutorService.SAFE_FILENAME_RE.test(
        options.inlineScriptFileName,
      )
    ) {
      return {
        success: false,
        exitCode: 1,
        stdout: '',
        stderr: `Invalid script filename: ${options.inlineScriptFileName}`,
        duration: 0,
        timedOut: false,
        error: 'Script filename contains invalid characters',
      };
    }

    const normalizedOptions: ContainerExecutionOptions = {
      ...options,
    };

    // Validate additionalFiles keys — no path traversal, no absolute paths
    if (options.additionalFiles) {
      const sanitizedAdditionalFiles: Record<string, string> = {};
      for (const [filePath, content] of Object.entries(
        options.additionalFiles,
      )) {
        const normalizedFilePath = this.normalizeRelativeWorkspacePath(
          filePath,
          'additional file path',
        );
        if (!normalizedFilePath.valid) {
          return {
            success: false,
            exitCode: 1,
            stdout: '',
            stderr: `Invalid additional file path: ${filePath}`,
            duration: 0,
            timedOut: false,
            error:
              normalizedFilePath.error ||
              'Additional file path contains invalid characters',
          };
        }
        sanitizedAdditionalFiles[normalizedFilePath.normalized!] = content;
      }
      normalizedOptions.additionalFiles = sanitizedAdditionalFiles;
    }

    if (options.ensureDirectories) {
      const sanitizedEnsureDirectories: string[] = [];
      for (const dirPath of options.ensureDirectories) {
        const normalizedDirPath = this.normalizeWorkspaceScopedPath(
          dirPath,
          'ensure directory path',
          { allowWorkspaceRoot: true },
        );
        if (!normalizedDirPath.valid) {
          return {
            success: false,
            exitCode: 1,
            stdout: '',
            stderr: `Invalid ensure directory path: ${dirPath}`,
            duration: 0,
            timedOut: false,
            error:
              normalizedDirPath.error ||
              'Ensure directory path contains invalid characters',
          };
        }
        if (
          !sanitizedEnsureDirectories.includes(normalizedDirPath.normalized!)
        ) {
          sanitizedEnsureDirectories.push(normalizedDirPath.normalized!);
        }
      }
      normalizedOptions.ensureDirectories = sanitizedEnsureDirectories;
    }

    // Validate extraction options
    if (options.extractFromContainer && !options.extractToHost) {
      return {
        success: false,
        exitCode: 1,
        stdout: '',
        stderr:
          'extractToHost is required when extractFromContainer is specified',
        duration: 0,
        timedOut: false,
        error: 'Invalid extraction configuration',
      };
    }

    if (options.extractFromContainer) {
      const normalizedExtractPath = this.normalizeWorkspaceScopedPath(
        options.extractFromContainer,
        'extractFromContainer',
        { allowWorkspaceRoot: true },
      );
      if (!normalizedExtractPath.valid) {
        return {
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: `Invalid extractFromContainer path: ${options.extractFromContainer}`,
          duration: 0,
          timedOut: false,
          error:
            normalizedExtractPath.error || 'Invalid extractFromContainer path',
        };
      }
      normalizedOptions.extractFromContainer = normalizedExtractPath.normalized;
    }

    if (
      options.hardDeadlineMs !== undefined &&
      (!Number.isSafeInteger(options.hardDeadlineMs) ||
        options.hardDeadlineMs < 1000)
    ) {
      throw new Error('Execution allowance must provide at least one second');
    }

    // Default options
    const { timeoutMs = 300000, memoryLimitMb = 512, cpuLimit = 0.5 } = options;

    // Validate resource limits
    const validatedLimits = this.validateResourceLimits({
      memoryLimitMb,
      cpuLimit,
      timeoutMs,
    });

    if (!validatedLimits.valid) {
      return {
        success: false,
        exitCode: 1,
        stdout: '',
        stderr: validatedLimits.error || 'Invalid resource limits',
        duration: 0,
        timedOut: false,
        error: validatedLimits.error,
      };
    }

    return this.executeInKubernetes(
      command,
      normalizedOptions,
      validatedLimits,
    );
  }

  private async ensureKubernetesClients(): Promise<void> {
    if (
      this.kubeConfig &&
      this.batchApi &&
      this.coreApi &&
      this.logClient &&
      this.execClient
    ) {
      return;
    }

    // In-cluster credentials come from the service account, not a kubeconfig file.
    const files = process.env.KUBERNETES_SERVICE_HOST
      ? []
      : (process.env.KUBECONFIG ?? '').split(path.delimiter).filter(Boolean);
    const stats = await Promise.all(
      files.map((file) => fs.stat(file).catch(() => null)),
    );
    if (files.length && !stats.some((stat) => stat?.isFile())) {
      throw new KubeconfigMissingError(
        `kubeconfig missing at ${files.join(path.delimiter)}; run setup-k3s.sh on the host, then restart the worker`,
      );
    }

    const k8sModule =
      this.k8sModule || (await import('@kubernetes/client-node'));
    this.k8sModule = k8sModule;

    const kubeConfig = new k8sModule.KubeConfig();
    kubeConfig.loadFromDefault();

    const cluster = kubeConfig.getCurrentCluster();
    if (!cluster) throw new Error('No active Kubernetes cluster');
    // As kubeConfig.makeApiClient does, plus the time limit.
    const configuration = k8sModule.createConfiguration({
      baseServer: new k8sModule.ServerConfiguration(cluster.server, {}),
      authMethods: { default: kubeConfig },
      promiseMiddleware: [
        {
          pre: (context) => {
            context.setSignal(
              AbortSignal.timeout(KUBERNETES_REQUEST_TIMEOUT_MS),
            );
            return Promise.resolve(context);
          },
          post: (context) => Promise.resolve(context),
        },
      ],
    });

    this.kubeConfig = kubeConfig;
    this.batchApi = new k8sModule.BatchV1Api(configuration);
    this.coreApi = new k8sModule.CoreV1Api(configuration);
    this.logClient = new k8sModule.Log(kubeConfig);
    this.execClient = new k8sModule.Exec(kubeConfig);
  }

  private static readonly CONTAINER_WORKER_DIR = '/worker';

  /**
   * Rewrites host-local worker paths to the container-internal `/worker` path.
   * When the worker process runs on the host (local dev), `resolveWorkerDir()`
   * returns `process.cwd()` (e.g. `/Users/x/Code/supercheck/worker`). These
   * host paths leak into command args and env vars passed by callers. Inside
   * the K8s execution container, all worker files live at `/worker`.
   */
  private rewriteHostPathsForContainer(
    value: string,
    hostWorkerDir: string,
  ): string {
    if (
      !hostWorkerDir ||
      hostWorkerDir === ContainerExecutorService.CONTAINER_WORKER_DIR
    ) {
      return value;
    }
    // Replace all occurrences of the host worker dir with /worker
    return value
      .split(hostWorkerDir)
      .join(ContainerExecutorService.CONTAINER_WORKER_DIR);
  }

  private async executeInKubernetes(
    command: string[],
    options: ContainerExecutionOptions,
    limits: ValidatedLimits,
  ): Promise<ContainerExecutionResult> {
    const startTime = Date.now();
    const workspace = this.buildWorkspacePath(options.runId);

    // The K8s container image always has worker files at /worker.
    // When running locally, callers pass host-local paths (e.g. process.cwd())
    // which must be rewritten to /worker for the container.
    const hostWorkerDir =
      options.workingDir || ContainerExecutorService.CONTAINER_WORKER_DIR;
    const workingDir = ContainerExecutorService.CONTAINER_WORKER_DIR;

    // Rewrite host-local paths in command args
    const containerCommand = command.map((arg) =>
      this.rewriteHostPathsForContainer(arg, hostWorkerDir),
    );

    // Rewrite host-local paths in env vars
    const containerOptions = { ...options, workingDir };
    if (options.env) {
      const rewrittenEnv: Record<string, string> = {};
      for (const [key, value] of Object.entries(options.env)) {
        rewrittenEnv[key] = this.rewriteHostPathsForContainer(
          value,
          hostWorkerDir,
        );
      }
      containerOptions.env = rewrittenEnv;
    }

    const shellScript = this.buildShellScript(
      { ...containerOptions, _workspace: workspace },
      containerCommand,
    );
    const jobName = this.buildExecutionJobName(options.runId);
    // Runs are tracked by run id; synthetic monitor checks have none, so they are tracked by Job name.
    const trackKey = options.runId ?? `job:${jobName}`;
    const exitCodeFile = this.getWorkspaceExitCodeFile(workspace);
    const exitSignalFile = this.getWorkspaceExitSignalFile(workspace);
    const wrappedScript = this.buildKubernetesWrapperScript(
      shellScript,
      exitCodeFile,
      exitSignalFile,
    );
    const payloadChunks = this.chunkExecutionPayload(wrappedScript);
    const payloadSecretNames = payloadChunks.map(
      (_chunk, index) => `${jobName}-payload-${index}`,
    );
    const encodedRuntimeSecrets = containerOptions.env?.SUPERCHECK_SECRETS_B64;
    const runtimeSecretName = encodedRuntimeSecrets
      ? `${jobName}-runtime`
      : undefined;

    let podName: string | null = null;
    // Once the Secrets exist the container may start without us observing it.
    let secretsReady = false;
    let jobCreated = false;
    // Kubernetes itself stops the pod after this.
    let jobEndsAt = Infinity;
    let logAbort: AbortController | null = null;
    let cancellationInterval: NodeJS.Timeout | null = null;
    let killed = false;
    // We stopped it ourselves because of our own outage.
    let killedByOutage = false;
    let timedOut = false;
    // If it had timed out before, or the user had cancelled it as well, it is billed like any such run.
    const stoppedByOutage = async () =>
      killedByOutage &&
      !timedOut &&
      !(await this.cancellationRequested(options.runId!));
    let podStartupDurationMs = 0;
    let artifactExtractionDurationMs = 0;
    let artifactsExtracted = false;
    const startEvidence: ContainerStartEvidence = {
      startedAtMs: null,
      finishedAtMs: null,
    };
    const logCollector = this.createLogCollector(options);

    try {
      await this.ensureKubernetesClients();

      const job = this.buildExecutionJob({
        jobName,
        workspace,
        workingDir,
        limits,
        options: containerOptions,
        payloadSecretNames,
        runtimeSecretName,
      });

      jobEndsAt =
        Date.now() +
        (job.spec?.activeDeadlineSeconds ?? Infinity) * 1000 -
        JOB_DEADLINE_MARGIN_MS;
      const createdJob = await this.batchApi!.createNamespacedJob({
        namespace: this.executionNamespace,
        body: job,
      });
      jobCreated = true;
      this.kubernetesReachable = true;
      const jobUid = createdJob.metadata?.uid;
      if (!jobUid) {
        throw new Error(
          `Kubernetes did not return a UID for execution job ${jobName}`,
        );
      }

      if (this.shuttingDown) {
        // The drain ended while the Job was being created; the finally below deletes it. Its
        // Secrets do not exist, so the container cannot have started.
        this.shutdownDeletedRunIds.add(trackKey);
        throw new Error(WORKER_INTERRUPTED_ERROR);
      }
      // Registered before the Secrets are awaited, so a drain that ends while they are pending
      // still finds, marks and deletes this Job.
      this.runningJobs.set(trackKey, jobName);

      await Promise.all([
        ...payloadChunks.map((chunk, index) =>
          this.createExecutionSecret(
            payloadSecretNames[index],
            { chunk: chunk.toString('base64') },
            jobName,
            jobUid,
          ),
        ),
        ...(runtimeSecretName && encodedRuntimeSecrets
          ? [
              this.createExecutionSecret(
                runtimeSecretName,
                {
                  value: Buffer.from(encodedRuntimeSecrets, 'utf8').toString(
                    'base64',
                  ),
                },
                jobName,
                jobUid,
              ),
            ]
          : []),
      ]);

      secretsReady = true;
      if (this.shuttingDown) {
        this.shutdownDeletedRunIds.add(trackKey);
        throw new Error(WORKER_INTERRUPTED_ERROR);
      }

      if (options.runId) {
        cancellationInterval = this.startKubernetesCancellationPoller(
          options.runId,
          jobName,
          (ourOutage) => {
            killed = true;
            killedByOutage = ourOutage;
          },
        );
      }

      const podWaitStartedAt = Date.now();
      podName = await this.waitForExecutionPod(jobName, trackKey, () => killed);
      podStartupDurationMs = Date.now() - podWaitStartedAt;
      if (
        podStartupDurationMs > ContainerExecutorService.SLOW_POD_STARTUP_WARN_MS
      ) {
        this.logger.warn(
          `[${jobName}] Execution pod ${podName} became visible after ${podStartupDurationMs}ms. Slow startup usually indicates image pull, scheduling pressure, or cluster DNS/network latency.`,
        );
      } else {
        this.logger.debug(
          `[${jobName}] Execution pod ${podName} became visible after ${podStartupDurationMs}ms`,
        );
      }

      logAbort = this.startLogStreamWithReconnect(
        podName,
        logCollector.stream,
        jobName,
      );

      const outcome = await this.waitForExecutionOutcome(
        podName,
        workspace,
        limits.timeoutMs,
        startEvidence,
        async () => {
          if (options.extractFromContainer && options.extractToHost) {
            const extractSource = this.rewriteTmpPath(
              options.extractFromContainer,
              workspace,
            );
            const extractionStartedAt = Date.now();
            try {
              await this.extractPodArtifacts(
                podName!,
                extractSource,
                options.extractToHost,
                workspace,
                startEvidence,
              );
              artifactsExtracted = true;
              artifactExtractionDurationMs = Date.now() - extractionStartedAt;
              this.logger.debug(
                `[${jobName}] Extracted artifacts from ${podName} in ${artifactExtractionDurationMs}ms`,
              );
            } catch (extractError) {
              artifactExtractionDurationMs = Date.now() - extractionStartedAt;
              // tar stderr and artifact paths come from the customer pod.
              this.logger.error(
                `Failed to extract pod artifacts after ${artifactExtractionDurationMs}ms (${
                  extractError instanceof Error
                    ? extractError.name
                    : typeof extractError
                })`,
              );
              this.logger.error(
                `[run-output] Failed to extract pod artifacts: ${
                  extractError instanceof Error
                    ? extractError.message
                    : String(extractError)
                }`,
              );
              throw extractError;
            }
          }
        },
        // The egress wait runs before the script; it must not extend script time.
        EGRESS_GUARD_MAX_WAIT_MS,
        jobEndsAt,
      );
      const deletedByShutdown = this.shutdownDeletedRunIds.has(trackKey);
      // Kubernetes also stops a started pod when the Job's own deadline passes, which for a limited run can come
      // first. It is seen gone or killed (137/143); an out-of-memory kill keeps its own reason.
      const stoppedByDeadline =
        !killed &&
        !deletedByShutdown &&
        hasStartEvidence(startEvidence) &&
        (outcome.missingAtMs ?? outcome.endedAtMs ?? Date.now()) >= jobEndsAt &&
        (outcome.podLost ||
          ((outcome.exitCode === 137 || outcome.exitCode === 143) &&
            outcome.message !== 'OOMKilled'));
      timedOut = outcome.timedOut || stoppedByDeadline;
      const podLost = outcome.podLost && !stoppedByDeadline;
      // A cancellation may be requested just before the poller's next look.
      if (podLost && !killed && !deletedByShutdown && options.runId) {
        const requested = await this.cancellationRequested(options.runId);
        killed = killed || requested;
      }
      // A pod nobody cancelled was lost with its node, or deleted by shutdown (seen gone or killed first).
      const interrupted =
        !killed &&
        (podLost ||
          (deletedByShutdown &&
            (outcome.exitCode === 137 || outcome.exitCode === 143)));
      // The pod stayed unscheduled for the whole run timeout (no node free, or a slow node scale-up):
      // nothing ran. A pod already bound to a node (for example still pulling its image) keeps the timeout. That is the cluster's capacity, not the run's result, so re-queue it like a
      // full quota instead of reporting a timeout (which a synthetic monitor would record as "down").
      let neverStarted = false;
      if (
        outcome.timedOut &&
        !killed &&
        !interrupted &&
        !hasStartEvidence(startEvidence)
      ) {
        const confirmation = await this.confirmPodNeverStarted(
          jobName,
          podName,
        );
        neverStarted = confirmation.neverStarted;
        // A container seen running or finished during the reads started: keep it billable.
        if (confirmation.startedAtMs !== undefined) {
          startEvidence.startedAtMs = confirmation.startedAtMs;
          startEvidence.finishedAtMs ??= confirmation.finishedAtMs ?? null;
        }
      }
      // A cancellation that landed during that check wins: it must be reported as cancelled, not re-queued.
      if (neverStarted && !killed) {
        this.logger.warn(
          `[${jobName}] Execution pod ${podName} never started within the run timeout; the run is re-queued`,
        );
        if (logAbort) logAbort.abort();
        return {
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: EXECUTION_QUOTA_ERROR,
          duration: Date.now() - startTime,
          billableMs: 0,
          timedOut: false,
          started: false,
          capacityExhausted: true,
          error: EXECUTION_QUOTA_ERROR,
        };
      }
      if (
        outcome.exitCode === 0 &&
        options.extractFromContainer &&
        options.extractToHost &&
        !artifactsExtracted
      ) {
        throw new Error(
          'Execution pod terminated before requested artifacts could be collected',
        );
      }

      if (logAbort) {
        logAbort.abort();
      }

      const collected = logCollector.getOutput();
      const output = await this.fetchPodLogsSnapshot(podName).catch(
        () => collected,
      );

      const duration = Date.now() - startTime;
      const billableMs = computeBillableMs(startEvidence, limits.timeoutMs);
      const exitCode = killed
        ? 137
        : (outcome.exitCode ?? (timedOut ? 124 : 1));
      this.logger.log(
        `[${jobName}] Execution finished exitCode=${exitCode} duration=${duration}ms podStartup=${podStartupDurationMs}ms artifactExtraction=${artifactExtractionDurationMs}ms timedOut=${timedOut} cancelled=${killed}`,
      );

      return {
        success: exitCode === 0 && !timedOut && !killed,
        exitCode,
        ...output,
        stderr: '',
        duration,
        // Our own fault cut it off, so the customer has no result. A script can cause its own eviction.
        billableMs:
          (await stoppedByOutage()) || (interrupted && !outcome.evicted)
            ? 0
            : billableMs,
        timedOut,
        // An interrupted run with no observed start may still have started: never call it unstarted.
        started: hasStartEvidence(startEvidence) || interrupted,
        cancelled: killed,
        ...(interrupted ? { interrupted: true } : {}),
        // The script never ran: the guard refused it, the runtime could not start it, or it was not up in time.
        ...(!killed &&
        !interrupted &&
        exitCode !== 0 &&
        !hasStartEvidence(startEvidence)
          ? { runnerFault: 'cluster' as const }
          : {}),
        error: timedOut
          ? `Execution timed out after ${limits.timeoutMs}ms`
          : interrupted
            ? WORKER_INTERRUPTED_ERROR
            : killed
              ? 'Execution cancelled (exit code 137)'
              : exitCode !== 0
                ? outcome.message || `Process exited with code ${exitCode}`
                : undefined,
      };
    } catch (error) {
      // The wait for the read below is not the run's.
      const billableMs = computeBillableMs(startEvidence, limits.timeoutMs);
      const duration = Date.now() - startTime;
      const outputFault = error instanceof ExecutionOutputError;
      // Kubernetes itself was out, so the run is free. The run's own code can cause the other faults, so they are
      // billed. Read before the checks for a shutdown and a cancel, because either can come in meanwhile.
      const clusterOutage =
        !outputFault &&
        !killed &&
        podName !== null &&
        hasStartEvidence(startEvidence) &&
        (Date.now() - (startEvidence.apiFailedAtMs ?? 0) < POD_READ_OUTAGE_MS ||
          (!this.shutdownDeletedRunIds.has(trackKey) &&
            (await this.isPodLost(podName, jobEndsAt))));
      // Any failure after shutdown deleted this run's Job is the restart, not a fault of the run.
      const deletedByShutdown = this.shutdownDeletedRunIds.has(trackKey);
      // A cancel deletes the pod too, so one that came in during that read must not look like an outage.
      const free =
        (await stoppedByOutage()) ||
        (!killed && (clusterOutage || deletedByShutdown));
      const message = error instanceof Error ? error.message : String(error);
      // Cancelled (before the pod existed, or a post-run step failed after the cancel deleted the Job): a cancellation, never a failure or re-queue.
      if (killed && !deletedByShutdown) {
        return {
          success: false,
          exitCode: 137,
          ...(podName ? logCollector.getOutput() : { stdout: '' }),
          stderr: '',
          duration,
          billableMs: free ? 0 : billableMs,
          timedOut,
          started: hasStartEvidence(startEvidence),
          cancelled: true,
          error: 'Execution cancelled (exit code 137)',
        };
      }
      // No Job exists, so nothing ran: re-queue instead of failing the run or a monitor check.
      if (!deletedByShutdown && !jobCreated && isClusterUnavailable(error)) {
        this.logger.error(
          `[cluster-unavailable] [${jobName}] Kubernetes API unreachable before the execution Job was created: ${message.slice(0, 500)}`,
        );
        return {
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: CLUSTER_UNAVAILABLE_ERROR,
          duration: Date.now() - startTime,
          billableMs: 0,
          timedOut,
          started: false,
          clusterUnavailable: true,
          error: CLUSTER_UNAVAILABLE_ERROR,
        };
      }
      if (
        !deletedByShutdown &&
        !hasStartEvidence(startEvidence) &&
        isQuotaRejection(error)
      ) {
        // The raw quota text is for operators only; users see EXECUTION_QUOTA_ERROR.
        this.logger.warn(
          `[${jobName}] Execution quota is full: ${message.slice(0, 500)}`,
        );
        const unstarted = await this.confirmNoExecutionPod(
          jobName,
          secretsReady,
        );
        return {
          success: false,
          exitCode: 1,
          stdout: '',
          stderr: unstarted
            ? EXECUTION_QUOTA_ERROR
            : EXECUTION_QUOTA_UNCONFIRMED_ERROR,
          duration: Date.now() - startTime,
          billableMs: 0,
          timedOut,
          started: !unstarted,
          ...(unstarted
            ? { capacityExhausted: true }
            : { runnerFault: 'cluster' as const }),
          error: unstarted
            ? EXECUTION_QUOTA_ERROR
            : EXECUTION_QUOTA_UNCONFIRMED_ERROR,
        };
      }
      const clusterLost = !outputFault && isTransientClusterError(error);
      let reason = message;
      if (clusterLost && !deletedByShutdown) {
        this.logger.error(
          `[cluster-unavailable] [${jobName}] Kubernetes API lost during the run: ${message.slice(0, 500)}`,
        );
        reason = CLUSTER_LOST_ERROR;
      }
      return {
        success: false,
        exitCode: 1,
        ...logCollector.getOutput(),
        stderr: deletedByShutdown ? '' : reason,
        duration,
        billableMs: free ? 0 : billableMs,
        timedOut,
        // After the Secrets exist an unobserved start cannot be ruled out, so it is not deferred.
        started:
          hasStartEvidence(startEvidence) ||
          ((deletedByShutdown || clusterLost) && secretsReady),
        ...(deletedByShutdown
          ? { interrupted: true }
          : { runnerFault: outputFault ? 'output' : 'cluster' }),
        error: deletedByShutdown ? WORKER_INTERRUPTED_ERROR : reason,
      };
    } finally {
      if (logAbort) {
        logAbort.abort();
      }
      if (cancellationInterval) {
        clearInterval(cancellationInterval);
        this.activeCancellationIntervals.delete(cancellationInterval);
      }
      this.runningJobs.delete(trackKey);
      this.shutdownDeletedRunIds.delete(trackKey);
      if (podName) {
        this.execFailureLogged.delete(podName);
      }
      await this.deleteExecutionJob(jobName);
    }
  }

  private buildExecutionJob(params: {
    jobName: string;
    workspace: string;
    shellScript?: string;
    workingDir: string;
    limits: ValidatedLimits;
    options: ContainerExecutionOptions;
    payloadSecretNames?: string[];
    runtimeSecretName?: string;
  }): k8s.V1Job {
    const {
      jobName,
      workspace,
      workingDir,
      limits,
      options,
      payloadSecretNames: configuredPayloadSecretNames,
      runtimeSecretName,
    } = params;
    const payloadSecretNames = configuredPayloadSecretNames ?? [];
    const image = options.image || this.defaultImage;
    const publicEnv = { ...(options.env ?? {}) };
    delete publicEnv.SUPERCHECK_SECRETS_B64;
    const envVars = this.buildKubernetesEnv(publicEnv, workspace);
    const dnsSettings = this.buildExecutionPodDnsSettings();
    const deadlineSeconds =
      options.hardDeadlineMs === undefined
        ? Math.ceil((limits.timeoutMs + 120_000) / 1000)
        : Math.floor(
            Math.min(
              limits.timeoutMs,
              options.hardDeadlineMs,
              options.expiresAtMs === undefined
                ? Infinity
                : options.expiresAtMs - Date.now(),
            ) / 1000,
          );
    if (!Number.isSafeInteger(deadlineSeconds) || deadlineSeconds < 1)
      throw new Error('Execution entitlement has expired');
    const resourceCpuLimit = `${Math.max(100, Math.round(limits.cpuLimit * 1000))}m`;
    const resourceCpuRequest = `${Math.max(100, Math.round(limits.cpuLimit * 500))}m`;
    // Add overhead for /dev/shm tmpfs (counts against cgroup in K8s) and gVisor Sentry
    const effectiveMemoryMb =
      limits.memoryLimitMb + ContainerExecutorService.TOTAL_MEMORY_OVERHEAD_MB;
    const resourceMemoryLimit = `${effectiveMemoryMb}Mi`;
    const resourceMemoryRequest = `${Math.max(128, Math.round(effectiveMemoryMb * 0.75))}Mi`;
    const runLabel = this.buildLabelValue(options.runId);
    const runnerPath = `${workspace}/.supercheck-runner.sh`;
    const payloadPaths = payloadSecretNames.map(
      (_name, index) => `/supercheck-payload-${index}/chunk`,
    );
    const bootstrapScript =
      payloadSecretNames.length > 0
        ? [
            `mkdir -p ${this.escapeShellArg(workspace)}`,
            `cat ${payloadPaths.map((value) => this.escapeShellArg(value)).join(' ')} > ${this.escapeShellArg(runnerPath)}`,
            ...(runtimeSecretName
              ? [
                  `export SUPERCHECK_SECRETS_B64="$(cat /supercheck-runtime/value)"`,
                ]
              : []),
            `/bin/sh ${this.escapeShellArg(runnerPath)}`,
          ].join(' && ')
        : this.buildKubernetesWrapperScript(
            params.shellScript ?? '',
            this.getWorkspaceExitCodeFile(workspace),
            this.getWorkspaceExitSignalFile(workspace),
          );
    const secretVolumeMounts: k8s.V1VolumeMount[] = [
      ...payloadSecretNames.map((_name, index) => ({
        name: `payload-${index}`,
        mountPath: `/supercheck-payload-${index}`,
        readOnly: true,
      })),
      ...(runtimeSecretName
        ? [
            {
              name: 'runtime-secrets',
              mountPath: '/supercheck-runtime',
              readOnly: true,
            },
          ]
        : []),
    ];
    const secretVolumes: k8s.V1Volume[] = [
      ...payloadSecretNames.map((name, index) => ({
        name: `payload-${index}`,
        secret: { secretName: name, defaultMode: 0o440 },
      })),
      ...(runtimeSecretName
        ? [
            {
              name: 'runtime-secrets',
              secret: { secretName: runtimeSecretName, defaultMode: 0o440 },
            },
          ]
        : []),
    ];

    return {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: jobName,
        namespace: this.executionNamespace,
        labels: {
          'app.kubernetes.io/managed-by': 'supercheck-worker',
          'app.kubernetes.io/component': 'execution',
          'supercheck.io/run-id': runLabel,
        },
      },
      spec: {
        ttlSecondsAfterFinished: 600,
        backoffLimit: 0,
        activeDeadlineSeconds: deadlineSeconds,
        template: {
          metadata: {
            // The worker redacts output itself; log collectors would store it raw.
            annotations: {
              'supercheck.io/scrape-logs': 'false',
              // The autoscaler must not evict a running execution; backoffLimit is 0.
              'cluster-autoscaler.kubernetes.io/safe-to-evict': 'false',
            },
            labels: {
              'app.kubernetes.io/managed-by': 'supercheck-worker',
              'app.kubernetes.io/component': 'execution',
              'supercheck.io/run-id': runLabel,
            },
          },
          spec: {
            ...(this.executionRuntimeClassName
              ? { runtimeClassName: this.executionRuntimeClassName }
              : {}),
            restartPolicy: 'Never',
            serviceAccountName: 'execution-runner',
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            terminationGracePeriodSeconds: 1,
            nodeSelector: this.executionNodeSelector,
            tolerations: this.executionTolerations,
            ...dnsSettings,
            securityContext: {
              runAsNonRoot: true,
              runAsUser: 1000,
              runAsGroup: 1000,
              fsGroup: 1000,
              seccompProfile: { type: 'RuntimeDefault' },
            },
            // Own init container: a failure leaves the execution container
            // unstarted (nothing billed) and its exit code cannot be forged by
            // user code or influenced by caller env.
            initContainers: [
              {
                name: 'egress-wait',
                image,
                imagePullPolicy: this.resolveExecutionImagePullPolicy(image),
                command: ['node', '-e', EGRESS_GUARD_SCRIPT],
                resources: {
                  requests: { cpu: '100m', memory: '128Mi' },
                  limits: { cpu: '200m', memory: '256Mi' },
                },
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 1000,
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ['ALL'] },
                  seccompProfile: { type: 'RuntimeDefault' },
                },
              },
            ],
            containers: [
              {
                name: 'execution',
                image,
                imagePullPolicy: this.resolveExecutionImagePullPolicy(image),
                command: ['/bin/sh', '-c', bootstrapScript],
                workingDir,
                env: envVars,
                resources: {
                  requests: {
                    cpu: resourceCpuRequest,
                    memory: resourceMemoryRequest,
                    'ephemeral-storage': this.executionEphemeralStorageRequest,
                  },
                  limits: {
                    cpu: resourceCpuLimit,
                    memory: resourceMemoryLimit,
                    'ephemeral-storage': this.executionEphemeralStorageLimit,
                  },
                },
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 1000,
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: {
                    drop: ['ALL'],
                  },
                  seccompProfile: {
                    type: 'RuntimeDefault',
                  },
                },
                volumeMounts: [
                  ...secretVolumeMounts,
                  {
                    name: 'tmp',
                    mountPath: '/tmp',
                  },
                  {
                    name: 'dshm',
                    mountPath: '/dev/shm',
                  },
                ],
              },
            ],
            volumes: [
              ...secretVolumes,
              {
                name: 'tmp',
                emptyDir: {
                  sizeLimit: this.executionTmpSizeLimit,
                },
              },
              {
                name: 'dshm',
                emptyDir: {
                  medium: 'Memory',
                  sizeLimit: `${ContainerExecutorService.SHM_SIZE_MB}Mi`,
                },
              },
            ],
          },
        },
      },
    };
  }

  private buildExecutionPodDnsSettings(): Pick<
    k8s.V1PodSpec,
    'dnsPolicy' | 'dnsConfig'
  > {
    const options = [...ContainerExecutorService.DEFAULT_DNS_OPTIONS];

    if (this.executionDnsNameservers?.length) {
      return {
        dnsPolicy: 'None',
        dnsConfig: {
          nameservers: this.executionDnsNameservers,
          searches: [
            `${this.executionNamespace}.svc.cluster.local`,
            'svc.cluster.local',
            'cluster.local',
          ],
          options,
        },
      };
    }

    return {
      dnsPolicy: 'ClusterFirst',
      dnsConfig: {
        options,
      },
    };
  }

  private resolveResourceQuantity(envName: string, fallback: string): string {
    const rawValue = this.configService.get<string>(envName, fallback);
    const value = rawValue?.trim() || fallback;

    if (!ContainerExecutorService.RESOURCE_QUANTITY_RE.test(value)) {
      this.logger.warn(
        `Invalid ${envName} value "${value}"; using ${fallback}`,
      );
      return fallback;
    }

    return value;
  }

  private resolvePositiveInteger(envName: string, fallback: number): number {
    const rawValue = this.configService.get<string>(envName);
    const value = parsePositiveIntEnv(rawValue, NaN);
    if (Number.isNaN(value)) {
      if (rawValue !== undefined) {
        this.logger.warn(
          `Invalid ${envName} value "${rawValue}"; using ${fallback}`,
        );
      }
      return fallback;
    }
    return value;
  }

  private resolvePositiveNumber(envName: string, fallback: number): number {
    const rawValue = this.configService.get<string>(envName);
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value <= 0) {
      if (rawValue !== undefined) {
        this.logger.warn(
          `Invalid ${envName} value "${rawValue}"; using ${fallback}`,
        );
      }
      return fallback;
    }
    return value;
  }

  private validateEphemeralStorageConfiguration(): void {
    const request = this.resourceQuantityToMilliBytes(
      this.executionEphemeralStorageRequest,
    );
    const limit = this.resourceQuantityToMilliBytes(
      this.executionEphemeralStorageLimit,
    );
    const maximum = this.resourceQuantityToMilliBytes(
      this.maxExecutionEphemeralStorageLimit,
    );

    if (request > limit) {
      throw new Error(
        `EXECUTION_EPHEMERAL_STORAGE_REQUEST (${this.executionEphemeralStorageRequest}) must not exceed EXECUTION_EPHEMERAL_STORAGE_LIMIT (${this.executionEphemeralStorageLimit})`,
      );
    }
    if (limit > maximum) {
      throw new Error(
        `EXECUTION_EPHEMERAL_STORAGE_LIMIT (${this.executionEphemeralStorageLimit}) exceeds EXECUTION_MAX_EPHEMERAL_STORAGE_LIMIT (${this.maxExecutionEphemeralStorageLimit})`,
      );
    }
  }

  private resourceQuantityToMilliBytes(value: string): bigint {
    const match = ContainerExecutorService.RESOURCE_QUANTITY_RE.exec(value);
    if (!match) {
      throw new Error(`Invalid Kubernetes resource quantity: ${value}`);
    }

    const amount = BigInt(match[1]);
    const suffix = match[2] ?? '';
    const multipliers: Readonly<Record<string, bigint>> = {
      m: 1n,
      '': 1_000n,
      k: 1_000_000n,
      M: 1_000_000_000n,
      G: 1_000_000_000_000n,
      T: 1_000_000_000_000_000n,
      P: 1_000_000_000_000_000_000n,
      E: 1_000_000_000_000_000_000_000n,
      Ki: 1_024_000n,
      Mi: 1_048_576_000n,
      Gi: 1_073_741_824_000n,
      Ti: 1_099_511_627_776_000n,
      Pi: 1_125_899_906_842_624_000n,
      Ei: 1_152_921_504_606_846_976_000n,
    };
    return amount * multipliers[suffix];
  }

  private buildKubernetesWrapperScript(
    shellScript: string,
    exitCodeFile: string,
    exitSignalFile: string,
  ): string {
    const escapedExitCodeFile = this.escapeShellArg(exitCodeFile);
    const escapedExitSignalFile = this.escapeShellArg(exitSignalFile);
    return [
      `(${shellScript})`,
      'EXIT_CODE=$?',
      `printf '%s' "$EXIT_CODE" > ${escapedExitCodeFile}`,
      "trap 'exit $EXIT_CODE' TERM INT",
      `DEADLINE=$(( $(date +%s) + ${ContainerExecutorService.POST_EXECUTION_GRACE_SECONDS} ))`,
      `while [ ! -f ${escapedExitSignalFile} ] && [ "$(date +%s)" -lt "$DEADLINE" ]; do sleep 1; done`,
      'exit $EXIT_CODE',
    ].join('; ');
  }

  private chunkExecutionPayload(script: string): Buffer[] {
    const payload = Buffer.from(script, 'utf8');
    const chunks: Buffer[] = [];
    for (
      let offset = 0;
      offset < payload.length;
      offset += ContainerExecutorService.PAYLOAD_CHUNK_BYTES
    ) {
      chunks.push(
        payload.subarray(
          offset,
          offset + ContainerExecutorService.PAYLOAD_CHUNK_BYTES,
        ),
      );
    }
    return chunks.length > 0 ? chunks : [Buffer.from('', 'utf8')];
  }

  private async createExecutionSecret(
    name: string,
    data: Record<string, string>,
    jobName: string,
    jobUid: string,
  ): Promise<void> {
    const body: k8s.V1Secret = {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      immutable: true,
      metadata: {
        name,
        namespace: this.executionNamespace,
        labels: {
          'app.kubernetes.io/managed-by': 'supercheck-worker',
          'app.kubernetes.io/component': 'execution-payload',
        },
        ownerReferences: [
          {
            apiVersion: 'batch/v1',
            kind: 'Job',
            name: jobName,
            uid: jobUid,
            controller: false,
            blockOwnerDeletion: true,
          },
        ],
      },
      data,
    };
    await this.retryClusterCall(async (attempt) => {
      try {
        await this.coreApi!.createNamespacedSecret({
          namespace: this.executionNamespace,
          body,
        });
      } catch (error) {
        // The attempt before reached the cluster and only its answer was lost.
        if (attempt > 1 && (error as { code?: unknown })?.code === 409) return;
        throw error;
      }
    });
  }

  /** Repeats a call through a short outage of the Kubernetes API. */
  private async retryClusterCall<T>(
    call: (attempt: number) => Promise<T>,
    run?: { podName: string; evidence: ContainerStartEvidence },
  ): Promise<T> {
    const startedAt = Date.now();
    const outage = run && trackOutage(run.evidence);
    for (let attempt = 1; ; attempt++) {
      const calledAt = Date.now();
      try {
        const result = await call(attempt);
        outage?.over();
        return result;
      } catch (error) {
        if (run && (await this.provesOutage(error, run.podName, run.evidence)))
          outage?.failed(calledAt);
        else outage?.over();
        if (
          !isTransientClusterError(error) ||
          attempt >= CLUSTER_CALL_ATTEMPTS ||
          // Each request can itself take KUBERNETES_REQUEST_TIMEOUT_MS to fail.
          Date.now() - startedAt >= POD_READ_OUTAGE_MS
        )
          throw error;
        await this.sleep(CLUSTER_CALL_RETRY_MS);
      }
    }
  }

  /**
   * Whether a failed command in a run's pod was an outage. A script can stop or break every command in its own
   * container, but not the reading of its pod.
   * shortcut: a node whose kubelet is down still has a readable pod, so that wait counts as run time; check the
   * node's Ready condition when that happens in practice.
   */
  private async provesOutage(
    error: unknown,
    podName: string,
    evidence: ContainerStartEvidence,
  ): Promise<boolean> {
    if (!isTransientClusterError(error)) return false;
    const proven = await this.coreApi!.readNamespacedPod({
      name: podName,
      namespace: this.executionNamespace,
    }).then(() => false, isTransientClusterError);
    if (proven) evidence.apiFailedAtMs = Date.now();
    return proven;
  }

  private buildKubernetesEnv(
    env: Record<string, string> | undefined,
    workspace: string,
  ): k8s.V1EnvVar[] {
    const merged = new Map<string, string>([
      ['HOME', `${workspace}/home`],
      ['npm_config_cache', `${workspace}/.npm`],
      ['NPM_CONFIG_CACHE', `${workspace}/.npm`],
      ['TMPDIR', workspace],
      ['TEMP', workspace],
      ['TMP', workspace],
    ]);

    if (env) {
      for (const [name, value] of Object.entries(env)) {
        if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
          merged.set(name, this.rewriteTmpPath(value, workspace));
        }
      }
    }

    return Array.from(merged.entries()).map(([name, value]) => ({
      name,
      value,
    }));
  }

  private buildExecutionJobName(runId?: string): string {
    const runSuffix = crypto
      .createHash('sha256')
      .update(runId || crypto.randomUUID())
      .digest('hex')
      .slice(0, 16);
    const attemptSuffix = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
    return `sc-exec-${runSuffix}-${attemptSuffix}`;
  }

  private buildLabelValue(value?: string): string {
    const normalized = (value || crypto.randomUUID())
      .toLowerCase()
      .replace(/[^a-z0-9.-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!normalized) {
      return 'unknown';
    }
    return normalized.slice(0, 63);
  }

  private async waitForExecutionPod(
    jobName: string,
    runId?: string,
    isCancelled?: () => boolean,
  ): Promise<string> {
    const timeoutAt = Date.now() + EXECUTION_POD_WAIT_MS;
    const labelSelector = `job-name=${jobName}`;
    let lastEventCheck = 0;
    let quotaBlocked = false;
    let listError: Error | undefined;

    while (Date.now() < timeoutAt) {
      // Shutdown deleted the Job before its pod was listed: no pod will ever appear.
      if (runId && this.shutdownDeletedRunIds.has(runId)) {
        throw new Error(WORKER_INTERRUPTED_ERROR);
      }
      // A cancel while the quota holds the pod should land now, not after the 120s wait.
      if (isCancelled?.()) throw new Error('Execution cancelled by user');
      let pods: k8s.V1PodList;
      try {
        pods = await this.coreApi!.listNamespacedPod({
          namespace: this.executionNamespace,
          labelSelector,
        });
        listError = undefined;
      } catch (error) {
        // The Job exists and its pod may be running: a short API outage must not end the run.
        if (!listError)
          this.logger.warn(
            `[${jobName}] Kubernetes API unavailable while waiting for the pod; still waiting: ${getErrorMessage(error)}`,
          );
        listError = error as Error;
        await this.sleep(1000);
        continue;
      }
      const pod = pods.items[0];
      if (pod?.metadata?.name) {
        // Return as soon as the pod exists (even in Pending phase).
        // On cold nodes, image pulls for the 3+ GB worker image can take
        // minutes — blocking here until Running would cause spurious
        // "did not appear within 120s" failures.
        // The log stream waits for the container phase before attaching, so
        // this early return no longer races the container start.
        return pod.metadata.name;
      }
      if (
        Date.now() - lastEventCheck >=
        ContainerExecutorService.POD_EVENT_CHECK_MS
      ) {
        lastEventCheck = Date.now();
        quotaBlocked = (await this.failIfPodRejected(jobName)) || quotaBlocked;
      }
      await this.sleep(1000);
    }

    if (quotaBlocked) {
      throw new ExecutionQuotaError(
        `Execution pod for job ${jobName} was held back by the execution quota for 120s`,
      );
    }
    if (listError) throw listError;
    throw new Error(
      `Execution pod for job ${jobName} did not appear within 120s`,
    );
  }

  /**
   * Throws when the cluster's admission control rejected the Job's pod, so the
   * run fails at once as an infrastructure error instead of waiting out the
   * 120s pod timeout. Quota exhaustion is transient and not treated as a
   * rejection; it returns true so the caller can re-queue the run once the pod
   * wait ends. Any event-read failure (e.g. 403 on older RBAC) falls back to
   * waiting for the pod.
   */
  private async failIfPodRejected(jobName: string): Promise<boolean> {
    let items: k8s.CoreV1Event[];
    try {
      // Bounded so a stalled events call cannot block pod polling or its 120s deadline.
      const request = this.coreApi!.listNamespacedEvent({
        namespace: this.executionNamespace,
        fieldSelector: `involvedObject.name=${jobName},reason=FailedCreate`,
      });
      ({ items } = await this.bounded(request));
    } catch (error) {
      if (!this.podEventsUnavailableLogged) {
        this.podEventsUnavailableLogged = true;
        const message = error instanceof Error ? error.message : String(error);
        this.logger.warn(
          `Cannot read execution events (${message}); pod admission failures will surface as a pod timeout. Grant "events" get/list in the execution namespace to fail fast.`,
        );
      }
      return false;
    }
    const denied = items.find(
      (event) =>
        /forbidden|denied|admission/i.test(event.message ?? '') &&
        !/quota|error looking up service account/i.test(event.message ?? ''),
    );
    if (denied) {
      // Control characters stripped and length capped: the text comes from the cluster.
      const reason = (denied.message ?? '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]+/g, ' ')
        .slice(0, 300);
      throw new Error(
        `Infrastructure error: Execution pod was rejected by the cluster: ${reason}`,
      );
    }
    return items.some((event) => /exceeded quota/i.test(event.message ?? ''));
  }

  /**
   * True when no pod of this Job exists or can still be created, so a re-queued run cannot
   * execute twice. Before the Secrets exist the container cannot start; afterwards the Job is
   * deleted first (the controller then creates no pod) and its pods are listed.
   */
  private async confirmNoExecutionPod(
    jobName: string,
    secretsReady: boolean,
  ): Promise<boolean> {
    if (!secretsReady) return true;
    const noPods = async () =>
      (
        await this.coreApi!.listNamespacedPod({
          namespace: this.executionNamespace,
          labelSelector: `job-name=${jobName}`,
        })
      ).items.length === 0;
    try {
      // Listed before the delete: its pods terminate within a second, which would hide a start.
      if (!(await noPods())) return false;
      // Not deleteExecutionJob: it swallows failures, and a Job that survives could still start a pod.
      await this.batchApi!.deleteNamespacedJob({
        name: jobName,
        namespace: this.executionNamespace,
        gracePeriodSeconds: 0,
        propagationPolicy: 'Background',
      }).catch((error: unknown) => {
        // Already gone (e.g. deleted by the cancellation poller): nothing can create a pod.
        if ((error as { code?: unknown })?.code !== 404) throw error;
      });
      // A pod created just before the delete is still listed (terminating) right after it.
      if (!(await noPods())) return false;
      // A pod create the Job controller already had in flight can land just after the delete.
      await this.sleep(ContainerExecutorService.QUOTA_POD_RECHECK_MS);
      if (!(await noPods())) return false;
      // Pod lists show only current pods; a pod created and then garbage-collected between them
      // leaves the controller's SuccessfulCreate event, which outlives the pod.
      // shortcut: events are best-effort (a dropped event hides a start); a Job suspend or Secret delete barrier needs more worker RBAC.
      const { items } = await this.coreApi!.listNamespacedEvent({
        namespace: this.executionNamespace,
        fieldSelector: `involvedObject.name=${jobName},reason=SuccessfulCreate`,
      });
      return items.length === 0;
    } catch {
      return false;
    }
  }

  /**
   * Whether the execution container of a timed-out pod never started and now never can, so a re-queued
   * run cannot execute twice. Capacity exhaustion leaves the pod unschedulable, so only a pod that was
   * never bound to a node (no `spec.nodeName`, phase Pending) counts: a bound pod may start its container
   * at any moment, and pod status lags the start. The pod is read before the Job is deleted (a missing pod
   * proves nothing: it may have run and been removed), then the Job is deleted in the foreground and the
   * pod is read until it is gone or terminating, still unbound. Anything else keeps the plain timeout.
   * When a read shows the container running or finished, its start time is returned for billing.
   */
  private async confirmPodNeverStarted(
    jobName: string,
    podName: string,
  ): Promise<{
    neverStarted: boolean;
    startedAtMs?: number;
    finishedAtMs?: number;
  }> {
    let observed: { startedAtMs: number; finishedAtMs?: number } | undefined;
    /** The pod, or null when it is gone. */
    const readPod = async (): Promise<k8s.V1Pod | null> => {
      try {
        return await this.bounded(
          this.coreApi!.readNamespacedPod({
            name: podName,
            namespace: this.executionNamespace,
          }),
        );
      } catch (podError) {
        if ((podError as { code?: unknown })?.code === 404) return null;
        throw podError;
      }
    };
    /** True for a pod that was never bound to a node and shows no start or start failure. */
    const unstarted = (pod: k8s.V1Pod): boolean => {
      const statuses = pod.status?.containerStatuses ?? [];
      const initStatuses = pod.status?.initContainerStatuses ?? [];
      const state = statuses.find(
        (container) => container.name === 'execution',
      )?.state;
      const startedAt =
        state?.running?.startedAt ?? state?.terminated?.startedAt;
      const parsed = startedAt ? new Date(startedAt).getTime() : NaN;
      if (Number.isFinite(parsed) && parsed >= MIN_PLAUSIBLE_START_MS) {
        const finished = state?.terminated?.finishedAt
          ? new Date(state.terminated.finishedAt).getTime()
          : NaN;
        observed = {
          startedAtMs: parsed,
          finishedAtMs: Number.isFinite(finished) ? finished : undefined,
        };
      }
      if (
        [...statuses, ...initStatuses].some((container) =>
          POD_START_FAILURES.has(
            container.state?.waiting?.reason ??
              container.state?.terminated?.reason ??
              '',
          ),
        )
      )
        return false;
      return (
        pod.status?.phase === 'Pending' &&
        !pod.spec?.nodeName &&
        !state?.running &&
        !state?.terminated
      );
    };
    const result = (neverStarted: boolean) => ({ neverStarted, ...observed });
    try {
      const before = await readPod();
      if (!before || !unstarted(before)) return result(false);
      await this.bounded(
        this.batchApi!.deleteNamespacedJob({
          name: jobName,
          namespace: this.executionNamespace,
          gracePeriodSeconds: 0,
          propagationPolicy: 'Foreground',
        }),
      ).catch((error: unknown) => {
        if ((error as { code?: unknown })?.code !== 404) throw error;
      });
      for (let attempt = 0; attempt < POD_TERMINATING_READS; attempt += 1) {
        const pod = await readPod();
        if (!pod) return result(true);
        if (!unstarted(pod)) return result(false);
        if (pod.metadata?.deletionTimestamp) return result(true);
        await new Promise((resolve) =>
          setTimeout(resolve, this.podTerminatingPollMs),
        );
      }
      return result(false);
    } catch {
      return result(false);
    }
  }

  private createLogCollector(options: ContainerExecutionOptions): {
    stream: Writable & {
      suppressLiveForwarding: () => void;
      resumeLiveForwarding: () => void;
    };
    getOutput: () => CollectedOutput;
    suppressLiveForwarding: () => void;
    resumeLiveForwarding: () => void;
  } {
    let output = '';
    let suppressLive = false;
    let truncated = false;
    // A chunk can end inside a character. Decoded alone, both halves are lost, and a secret with that character shows.
    const decoder = new StringDecoder('utf8');
    const stream = new Writable({
      write: (chunk, _encoding, callback) => {
        const text = Buffer.isBuffer(chunk)
          ? decoder.write(chunk)
          : String(chunk);
        if (output.length < ContainerExecutorService.MAX_OUTPUT_BYTES) {
          const remaining =
            ContainerExecutorService.MAX_OUTPUT_BYTES - output.length;
          output += text.slice(0, remaining);
          if (text.length > remaining) truncated = true;
        } else {
          truncated = true;
        }
        // Skip forwarding during reconnect replay to avoid duplicating
        // lines in the live console. The buffer still accumulates for the
        // final snapshot (which replaces it anyway).
        if (!suppressLive && options.onStdoutChunk) {
          try {
            void options.onStdoutChunk(text);
          } catch {
            /* ignore log callback failures */
          }
        }
        callback();
      },
    });
    const streamWithControls = Object.assign(stream, {
      suppressLiveForwarding: () => {
        suppressLive = true;
      },
      resumeLiveForwarding: () => {
        suppressLive = false;
      },
    });

    return {
      stream: streamWithControls,
      getOutput: () => ({ stdout: output, stdoutTruncated: truncated }),
      suppressLiveForwarding: streamWithControls.suppressLiveForwarding,
      resumeLiveForwarding: streamWithControls.resumeLiveForwarding,
    };
  }

  /**
   * Whether the log stream can attach to the execution container yet.
   *
   * The API server answers pod-log requests with 400 BadRequest until the
   * container's state is `running` or `terminated`, so attaching before that
   * point only burns reconnect attempts and logs a warning for an expected
   * startup window.
   *
   * - `started`: the container is running or terminated, so attach now.
   * - `pending`: the container has not started yet, so poll again.
   * - `ended`: the pod failed or succeeded without an execution container
   *   state (for example, evicted or rejected at admission). It will never
   *   start, so stop waiting and leave the logs to the final snapshot.
   *
   * A 404 also counts as `ended`, because the pod was deleted. Any other read
   * error returns `started`: an API or RBAC blip must
   * degrade to the previous attach-and-retry behaviour instead of never
   * streaming logs at all.
   */
  private async getExecutionContainerStartState(
    podName: string,
  ): Promise<'started' | 'pending' | 'ended'> {
    if (!this.coreApi) return 'started';
    try {
      const pod = await this.coreApi.readNamespacedPod({
        name: podName,
        namespace: this.executionNamespace,
      });
      const state = pod.status?.containerStatuses?.find(
        (container) => container.name === 'execution',
      )?.state;
      if (state?.running || state?.terminated) return 'started';
      const phase = pod.status?.phase;
      return phase === 'Failed' || phase === 'Succeeded' ? 'ended' : 'pending';
    } catch (error) {
      // A deleted pod (for example, cancelled) will never stream logs.
      const msg = error instanceof Error ? error.message : String(error);
      if (
        msg.includes('404') ||
        msg.includes('NotFound') ||
        msg.includes('not found')
      ) {
        return 'ended';
      }
      return 'started';
    }
  }

  /**
   * Start log streaming with automatic reconnect on network errors.
   *
   * K8s log follow streams can disconnect prematurely due to API server
   * timeouts, load-balancer idle timeouts, or transient network blips.
   * When the stream drops, we wait briefly and reconnect using
   * `sinceSeconds` so the API server resumes from roughly where we left
   * off (duplicates are harmless — the collector appends to the same
   * buffer and the final snapshot replaces it anyway).
   *
   * Completion is determined by Kubernetes container termination status,
   * not by the log stream lifecycle or tenant-writable files.
   *
   * On reconnect, `sinceSeconds: 5` replays the last few seconds to
   * avoid gaps. The collector's live-forwarding is suppressed during
   * the replay window so duplicate lines are not published to the
   * live console via `onStdoutChunk`.
   */
  private startLogStreamWithReconnect(
    podName: string,
    sink: Writable & {
      suppressLiveForwarding?: () => void;
      resumeLiveForwarding?: () => void;
    },
    jobName: string,
  ): AbortController {
    const controller = new AbortController();
    const reconnectDelayMs = 2_000;
    // Up to 60 attach/reconnect attempts (~2 min). The wait for the container
    // to start does not count, so this budget covers failed attaches and
    // mid-stream network blips only.
    const maxReconnects = 60;
    const sinceSecondsOnReconnect = 5;
    let connected = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    controller.signal.addEventListener(
      'abort',
      () => {
        if (reconnectTimer) clearTimeout(reconnectTimer);
      },
      { once: true },
    );

    const connect = async (attempt: number) => {
      if (controller.signal.aborted) return;

      // waitForExecutionPod returns as soon as the pod is visible, so the
      // first attach attempts would otherwise race the container start and be
      // rejected with 400 BadRequest. Waiting for the container phase keeps
      // that expected window out of the logs and preserves the reconnect
      // budget for real failures. The wait does not spend that budget: slow
      // image pulls can exceed it, and the caller aborts the controller when
      // the execution ends or times out.
      const startState = connected
        ? 'started'
        : await this.getExecutionContainerStartState(podName);
      if (startState !== 'started') {
        if (controller.signal.aborted) return;
        if (startState === 'ended') {
          this.logger.warn(
            `Execution pod for ${jobName} ended before its container started; final logs will be fetched via snapshot`,
          );
          return;
        }
        reconnectTimer = setTimeout(
          () => void connect(attempt),
          reconnectDelayMs,
        );
        return;
      }

      // On reconnect, suppress live forwarding for the replay window
      // to prevent duplicating lines in the user-visible streaming output.
      let replayTimer: ReturnType<typeof setTimeout> | null = null;
      if (connected && sink.suppressLiveForwarding) {
        sink.suppressLiveForwarding();
        // Resume after the replay window (sinceSeconds + reconnect delay buffer)
        replayTimer = setTimeout(
          () => {
            sink.resumeLiveForwarding?.();
            replayTimer = null;
          },
          (sinceSecondsOnReconnect + 1) * 1_000,
        );
      }

      // The SDK ends its destination and does not abort on response close.
      const responseStream = new PassThrough();
      responseStream.pipe(sink, { end: false });
      let request: AbortController | null = null;
      const onAbort = () => {
        request?.abort();
        responseStream.destroy();
      };
      const cleanup = () => {
        controller.signal.removeEventListener('abort', onAbort);
        responseStream.unpipe(sink);
        if (replayTimer) {
          clearTimeout(replayTimer);
          replayTimer = null;
          sink.resumeLiveForwarding?.();
        }
      };
      const onClose = () => {
        cleanup();
        request?.abort();
        if (!controller.signal.aborted && attempt < maxReconnects) {
          this.logger.warn(
            `Log stream for ${jobName} disconnected (attempt ${attempt + 1}/${maxReconnects}), reconnecting in ${reconnectDelayMs}ms`,
          );
          reconnectTimer = setTimeout(
            () => void connect(attempt + 1),
            reconnectDelayMs,
          );
        }
      };
      responseStream.once('close', onClose);
      responseStream.on('error', (error: Error) => {
        this.logger.debug(`Log stream response error: ${error.message}`);
      });
      responseStream.on('pipe', (source: Readable) => {
        source.once('error', (error: Error) => responseStream.destroy(error));
        source.once('close', () => responseStream.destroy());
      });
      controller.signal.addEventListener('abort', onAbort, { once: true });

      try {
        request = await this.logClient!.log(
          this.executionNamespace,
          podName,
          'execution',
          responseStream,
          {
            follow: true,
            timestamps: false,
            ...(connected ? { sinceSeconds: sinceSecondsOnReconnect } : {}),
          },
        );
        connected = true;
        request.signal.addEventListener(
          'abort',
          () => responseStream.destroy(),
          { once: true },
        );
        if (controller.signal.aborted || responseStream.destroyed) onAbort();
      } catch (error) {
        responseStream.removeListener('close', onClose);
        cleanup();
        responseStream.destroy();
        if (controller.signal.aborted) return;
        if (attempt < maxReconnects) {
          this.logger.warn(
            `Failed to start log stream for ${jobName} (attempt ${attempt + 1}/${maxReconnects}): ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
          reconnectTimer = setTimeout(
            () => void connect(attempt + 1),
            reconnectDelayMs,
          );
        } else {
          this.logger.warn(
            `Exhausted log stream reconnect attempts for ${jobName}; final logs will be fetched via snapshot`,
          );
        }
      }
    };

    void connect(0);
    return controller;
  }

  private async fetchPodLogsSnapshot(
    podName: string,
  ): Promise<CollectedOutput> {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let truncated = false;
    const sink = new Writable({
      write: (chunk, _encoding, callback) => {
        const buffer = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(String(chunk));
        const remaining = ContainerExecutorService.MAX_OUTPUT_BYTES - bytes;
        if (buffer.length > remaining) truncated = true;
        if (remaining > 0) {
          // Copy the retained bytes so a large incoming chunk is not kept alive.
          const retained = Buffer.from(buffer.subarray(0, remaining));
          chunks.push(retained);
          bytes += retained.length;
        }
        callback();
      },
    });

    const request = this.logClient!.log(
      this.executionNamespace,
      podName,
      'execution',
      sink,
      {
        follow: false,
        timestamps: false,
        // Kubernetes may return slightly fewer bytes than limitBytes, so ask for
        // headroom and treat anything beyond MAX_OUTPUT_BYTES as overflow.
        limitBytes:
          ContainerExecutorService.MAX_OUTPUT_BYTES +
          ContainerExecutorService.LOG_SNAPSHOT_HEADROOM_BYTES,
      },
    );
    try {
      // The client never ends the sink when the connection drops mid-stream.
      await this.bounded(
        request.then(() => finished(sink)),
        KUBERNETES_REQUEST_TIMEOUT_MS,
      );
    } catch (error) {
      void request.then(
        (controller) => controller.abort(),
        () => undefined,
      );
      throw error;
    }

    return {
      stdout: Buffer.concat(chunks, bytes).toString('utf8'),
      stdoutTruncated: truncated,
    };
  }

  private async waitForExecutionOutcome(
    podName: string,
    workspace: string,
    timeoutMs: number,
    startEvidence: ContainerStartEvidence,
    collectArtifacts: () => Promise<void>,
    startAllowanceMs = 0,
    jobEndsAt = Infinity,
  ): Promise<{
    exitCode: number;
    timedOut: boolean;
    /** The pod vanished or was evicted, so its exit code says nothing about the script. */
    podLost: boolean;
    /** Lost because its machine ran short of memory or disk, which the script can cause. */
    evicted?: boolean;
    message?: string;
    /** When termination was first observed, even if the pod disappears on recheck. */
    endedAtMs?: number;
    /** A missing pod is evidence of an interruption only before the Job deadline. */
    missingAtMs?: number;
  }> {
    const startedAt = Date.now();
    // Before the execution container starts, allow for the egress wait. Once it
    // starts, the script gets exactly timeoutMs from its own start.
    let timeoutAt = startedAt + timeoutMs + startAllowanceMs;
    let executionDeadlineSet = false;
    const latestTimeoutAt = timeoutAt + 90_000;
    const exitCodeFile = this.getWorkspaceExitCodeFile(workspace);
    let artifactsCollected = false;
    let exitSignalled = false;

    // One extra pass after the deadline: a script that finished just before it
    // waits for our exit signal, so only the marker check can see it completed.
    let finalPass = false;
    const readOutage = trackOutage(startEvidence);
    const signalOutage = trackOutage(startEvidence);
    let markerUnreadable = false;
    for (;;) {
      if (Date.now() >= timeoutAt) {
        if (finalPass) break;
        finalPass = true;
      }
      let pod: k8s.V1Pod;
      const readAt = Date.now();
      try {
        pod = await this.coreApi!.readNamespacedPod({
          name: podName,
          namespace: this.executionNamespace,
        });
        readOutage.over();
      } catch (podError) {
        // The code only: a pod name or another error's text can hold "404" too.
        if ((podError as { code?: unknown })?.code === 404) {
          // Deleted by the cancellation poller, by shutdown, or by the cluster (a failed or
          // drained node). The caller knows which.
          this.logger.warn(`Pod ${podName} no longer exists`);
          readOutage.over();
          // Charge only what actually ran; a pod deleted while still pending
          // has no start evidence and is billed zero.
          if (startEvidence.startedAtMs !== null) {
            startEvidence.finishedAtMs ??= Date.now();
          }
          return {
            exitCode: 137,
            timedOut: false,
            podLost: true,
            message: 'Pod deleted during execution',
          };
        }
        startEvidence.apiFailedAtMs = Date.now();
        // The script runs on without the API, and waits for our exit signal when done. Past the deadline too:
        // only a successful read tells a finished script from a timed-out one.
        const failingSince = readOutage.failed(readAt);
        if (failingSince === readAt)
          this.logger.warn(
            `Kubernetes API unavailable while pod ${podName} runs; still waiting: ${getErrorMessage(podError)}`,
          );
        if (Date.now() - failingSince >= POD_READ_OUTAGE_MS) throw podError;
        finalPass = false;
        await this.sleep(ContainerExecutorService.OUTCOME_POLL_MEDIUM_MS);
        continue;
      }

      const executionState = pod.status?.containerStatuses?.find(
        (container) => container.name === 'execution',
      )?.state;
      const guardFailure = pod.status?.initContainerStatuses?.find(
        (c) =>
          c.name === 'egress-wait' &&
          (c.state?.terminated?.exitCode ?? 0) !== 0,
      )?.state?.terminated;
      if (guardFailure) {
        return {
          exitCode: guardFailure.exitCode,
          timedOut: false,
          podLost: false,
          message:
            'Infrastructure error: execution network isolation not enforced; the run was not started',
        };
      }
      const terminated = executionState?.terminated;
      const startedAtRaw =
        executionState?.running?.startedAt ?? terminated?.startedAt;
      if (startedAtRaw && startEvidence.startedAtMs === null) {
        const parsed = new Date(startedAtRaw).getTime();
        if (Number.isFinite(parsed) && parsed >= MIN_PLAUSIBLE_START_MS) {
          startEvidence.startedAtMs = parsed;
        }
      }
      // Skip once artifacts are collected: their extension must hold even if
      // kubelet reports the start late.
      if (
        !executionDeadlineSet &&
        !artifactsCollected &&
        startEvidence.startedAtMs !== null
      ) {
        executionDeadlineSet = true;
        // The script gets its full timeout from its own start, even after a slow
        // image pull. Never earlier than our poll start (node clock skew), and
        // inside the Job's activeDeadlineSeconds (timeout + 120s from Job start).
        timeoutAt = Math.min(
          Math.max(startEvidence.startedAtMs, startedAt) + timeoutMs,
          latestTimeoutAt,
        );
      }
      if (terminated) {
        if (terminated.finishedAt) {
          const finished = new Date(terminated.finishedAt).getTime();
          if (Number.isFinite(finished)) startEvidence.finishedAtMs = finished;
        }
        const timedOut =
          terminated.reason === 'DeadlineExceeded' ||
          terminated.message?.includes('DeadlineExceeded') === true;
        const endedAtMs = Date.now();
        // Kubernetes gave no end time: the wait below is not the run's.
        startEvidence.finishedAtMs ??= endedAtMs;
        // The mark of a machine shutdown can come after the end of the container. A pod that we delete is not marked.
        if (
          !artifactsCollected &&
          !timedOut &&
          !isEvicted(pod) &&
          (terminated.exitCode === 137 || terminated.exitCode === 143) &&
          terminated.reason !== 'OOMKilled' &&
          !pod.metadata?.deletionTimestamp &&
          !hasCondition(pod, 'DisruptionTarget', 'True')
        ) {
          // Probe before the usual delay if it would hide a disappearance behind deadline cleanup.
          const crossesDeadline =
            endedAtMs < jobEndsAt &&
            endedAtMs + POD_STATE_DELAY_MS >= jobEndsAt;
          for (const delay of crossesDeadline
            ? [0, POD_STATE_DELAY_MS]
            : [POD_STATE_DELAY_MS]) {
            if (delay) await this.sleep(delay);
            try {
              pod = await this.bounded(
                this.coreApi!.readNamespacedPod({
                  name: podName,
                  namespace: this.executionNamespace,
                }),
              );
              if (
                hasCondition(pod, 'DisruptionTarget', 'True') ||
                isEvicted(pod)
              )
                break;
            } catch (error) {
              if ((error as { code?: unknown })?.code === 404)
                return {
                  endedAtMs,
                  missingAtMs: Date.now(),
                  exitCode: terminated.exitCode,
                  timedOut: false,
                  podLost: true,
                  message: 'Pod deleted during execution',
                };
            }
          }
        }
        return {
          endedAtMs,
          exitCode: terminated.exitCode ?? (timedOut ? 124 : 1),
          timedOut,
          // Eviction, preemption or a node shutdown killed it. A script that already finished keeps its
          // result, and SIGKILL alone can also mean OOM.
          podLost:
            !artifactsCollected &&
            terminated.exitCode !== 0 &&
            hasCondition(pod, 'DisruptionTarget', 'True'),
          evicted: isEvicted(pod),
          // A script that ran can write its own termination message, so only a container that did not run has one.
          message:
            terminated.reason === 'Error'
              ? undefined
              : terminated.reason === 'OOMKilled'
                ? terminated.reason
                : terminated.message || terminated.reason,
        };
      }

      // The tenant-writable marker only signals artifact readiness. Kubernetes
      // termination status above is the sole source of the execution exit code.
      const marker = artifactsCollected
        ? null
        : await this.readExecutionExitCode(podName, exitCodeFile);
      markerUnreadable = marker === undefined;
      if (marker != null) {
        artifactsCollected = true;
        const extractionStartedAt = Date.now();
        await collectArtifacts();
        // Artifact transfer has its own socket bound: do not charge it to script time.
        timeoutAt += Date.now() - extractionStartedAt;
      }
      // The pod waits for this signal, so repeat one that an API restart swallowed.
      if (artifactsCollected && !exitSignalled) {
        const signalledAt = Date.now();
        exitSignalled = await this.signalExecutionExit(podName, workspace).then(
          () => {
            signalOutage.over();
            return true;
          },
          async (error) => {
            if (await this.provesOutage(error, podName, startEvidence))
              signalOutage.failed(signalledAt);
            else signalOutage.over();
            this.logger.debug(
              `Failed to signal execution pod exit for ${podName}: ${getErrorMessage(error)}`,
            );
            return false;
          },
        );
        // Allow the signal to reach kubelet. Never extend past the Job's activeDeadlineSeconds
        // (timeout + 120s), or Kubernetes deletes the pod and the run is misreported as cancelled.
        timeoutAt = Math.min(
          Math.max(timeoutAt, Date.now() + 30_000),
          latestTimeoutAt,
        );
      }

      if (finalPass && Date.now() >= timeoutAt) break;
      await this.sleep(
        this.getExecutionOutcomePollIntervalMs(startedAt, timeoutAt),
      );
    }

    // The script may have finished and be waiting for us: no exec got through to see it, or to let its pod exit.
    if (
      startEvidence.startedAtMs !== null &&
      (artifactsCollected ? !exitSignalled : markerUnreadable)
    )
      throw new Error(CLUSTER_LOST_ERROR);

    return {
      exitCode: 124,
      timedOut: true,
      podLost: false,
      message: `Execution timed out after ${timeoutMs}ms`,
    };
  }

  private getExecutionOutcomePollIntervalMs(
    startedAt: number,
    timeoutAt: number,
  ): number {
    const elapsedMs = Date.now() - startedAt;
    let intervalMs = ContainerExecutorService.OUTCOME_POLL_SLOW_MS;

    if (elapsedMs < ContainerExecutorService.OUTCOME_POLL_FAST_UNTIL_MS) {
      intervalMs = ContainerExecutorService.OUTCOME_POLL_FAST_MS;
    } else if (
      elapsedMs < ContainerExecutorService.OUTCOME_POLL_MEDIUM_UNTIL_MS
    ) {
      intervalMs = ContainerExecutorService.OUTCOME_POLL_MEDIUM_MS;
    }

    const remainingMs = Math.max(250, timeoutAt - Date.now());
    return Math.min(intervalMs, remainingMs);
  }

  /** Null while the script runs; undefined when the exec itself failed, which says nothing about the script. */
  private async readExecutionExitCode(
    podName: string,
    exitCodeFile: string,
  ): Promise<number | null | undefined> {
    const command = [
      '/bin/sh',
      '-c',
      `if [ -f ${this.escapeShellArg(exitCodeFile)} ]; then head -c 16 ${this.escapeShellArg(exitCodeFile)}; fi`,
    ];
    const stdout = await this.execInPod(podName, command).catch((err) => {
      const msg = getErrorMessage(err);
      // Log exec failures at warn level on first occurrence so RBAC / connectivity
      // problems are immediately visible in production instead of being silently
      // swallowed at debug level for the entire timeout window.
      if (!this.execFailureLogged.has(podName)) {
        this.execFailureLogged.add(podName);
        this.logger.warn(
          `Exit code read via exec failed for ${podName} (will retry silently): ${msg}`,
        );
      } else {
        this.logger.debug(`Exit code read failed for ${podName}: ${msg}`);
      }
      return undefined;
    });
    if (stdout === undefined) return undefined;
    const trimmed = stdout.trim();
    if (!trimmed) {
      return null;
    }

    const exitCode = Number.parseInt(trimmed, 10);
    return Number.isFinite(exitCode) ? exitCode : null;
  }

  private async execInPod(podName: string, command: string[]): Promise<string> {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdout = this.execTextSink(stdoutChunks);
    const stderr = this.execTextSink(stderrChunks);

    let succeeded: boolean | undefined;
    const socket = await this.openExecSocket(
      podName,
      command,
      stdout,
      stderr,
      (ok) => (succeeded = ok),
    );

    await this.waitForExecSocket(socket, `exec in pod ${podName}`);
    if (succeeded === undefined)
      throw new ExecCutError(
        `Connection to pod ${podName} closed before its command ended`,
      );
    // It failed: no output then does not mean there is nothing to report.
    if (!succeeded) throw new Error(`Command in pod ${podName} failed`);

    const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
    if (stderrText) {
      this.logger.debug(`exec stderr from ${podName}: ${stderrText}`);
    }

    return Buffer.concat(stdoutChunks).toString('utf8');
  }

  /** Keeps the start of an exec's text output; the pod that sends it is not trusted. */
  private execTextSink(chunks: Buffer[]): Writable {
    let room = ContainerExecutorService.EXEC_TEXT_MAX_BYTES;
    return new Writable({
      write: (chunk, _encoding, callback) => {
        const kept = Buffer.from((chunk as Uint8Array).subarray(0, room));
        room -= kept.length;
        if (kept.length > 0) chunks.push(kept);
        callback();
      },
    });
  }

  private async openExecSocket(
    podName: string,
    command: string[],
    stdout: Writable,
    stderr: Writable,
    /** Called when the command itself ended, not just the connection. */
    onExit: (succeeded: boolean) => void,
  ): Promise<ExecSocket> {
    const opening = this.execClient!.exec(
      this.executionNamespace,
      podName,
      'execution',
      command,
      stdout,
      stderr,
      null,
      false,
      // Any other failure is the cluster's: the command may not have run, or not to its end.
      ({ status, reason }) => {
        if (status === 'Success' || reason === 'NonZeroExitCode')
          onExit(status === 'Success');
      },
    ) as unknown as Promise<ExecSocket>;
    try {
      return await this.bounded(
        opening,
        ContainerExecutorService.EXEC_SOCKET_TIMEOUT_MS,
      );
    } catch (error) {
      void opening.then(
        (socket) => socket.close(),
        () => undefined,
      );
      throw execError(error);
    }
  }

  private async signalExecutionExit(
    podName: string,
    workspace: string,
  ): Promise<void> {
    const exitSignalFile = this.getWorkspaceExitSignalFile(workspace);
    await this.execInPod(podName, [
      '/bin/sh',
      '-c',
      `touch ${this.escapeShellArg(exitSignalFile)}`,
    ]);
  }

  private async extractPodArtifacts(
    podName: string,
    sourcePath: string,
    destPath: string,
    workspaceRoot: string,
    evidence?: ContainerStartEvidence,
  ): Promise<void> {
    const cleanSource = sourcePath.replace(/\/\.$/g, '');
    if (!this.isPathWithinBase(cleanSource, workspaceRoot)) {
      throw new Error(
        `Refusing to extract artifacts outside workspace: ${cleanSource}`,
      );
    }

    const archive = await this.retryClusterCall(
      () => this.capturePodTarStream(podName, cleanSource),
      evidence && { podName, evidence },
    );
    if (archive.length === 0) {
      this.logger.debug(`No artifacts found at ${cleanSource} in ${podName}`);
      return;
    }

    // The pod runs `tar cf`, which never compresses; tar 8 would gunzip silently (up to 1000x).
    if (archive[0] === 0x1f && archive[1] === 0x8b) {
      throw new ExecutionOutputError(
        'Compressed artifact archives are not accepted',
      );
    }
    await fs.mkdir(destPath, { recursive: true });
    // Load-bearing: tar.x writes entries as it reads, so a bad entry late in the archive would
    // leave earlier ones on disk. This full pass rejects the archive before anything is written.
    try {
      await this.validateTarArchive(archive);
      await tar.x({
        input: archive,
        cwd: destPath,
        preservePaths: false,
        strict: true,
        onEntry: (entry) => this.validateTarEntry(entry.path, entry),
      });
    } catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      // Anything else, such as a full disk, is this worker's fault.
      if (!code || /^(TAR_|EEXIST|ENOTDIR|EISDIR|ENAMETOOLONG)/.test(code))
        throw new ExecutionOutputError(message);
      throw error;
    }
  }

  private async capturePodTarStream(
    podName: string,
    sourcePath: string,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let stop = (): void => undefined;
    const tooLarge = () =>
      totalBytes > ContainerExecutorService.MAX_ARTIFACT_ARCHIVE_BYTES;
    // Never fail the write: the Kubernetes client adds no error listener, so that would end the whole worker.
    const stdout = new Writable({
      write: (chunk, _encoding, callback) => {
        const buffer = Buffer.from(chunk as Uint8Array);
        totalBytes += buffer.length;
        if (tooLarge()) {
          chunks.length = 0;
          stop();
        } else {
          chunks.push(buffer);
        }
        callback();
      },
    });
    // The first messages give the reason; tar prints one for every file it cannot read.
    const stderrChunks: Buffer[] = [];
    const stderr = this.execTextSink(stderrChunks);

    const command = [
      '/bin/sh',
      '-c',
      `if [ -e ${this.escapeShellArg(sourcePath)} ]; then tar cf - -C ${this.escapeShellArg(sourcePath)} .; fi`,
    ];
    let succeeded: boolean | undefined;
    const socket = await this.openExecSocket(
      podName,
      command,
      stdout,
      stderr,
      (ok) => (succeeded = ok),
    );

    stop = () => socket.close();
    // Data can arrive before the socket is handed over.
    if (tooLarge()) stop();
    await this.waitForExecSocket(
      socket,
      `artifact extraction from pod ${podName}`,
      this.artifactSocketTimeoutMs,
    );
    if (tooLarge())
      throw new ExecutionOutputError(EXECUTION_OUTPUT_TOO_LARGE_ERROR);
    // Kubernetes reports the command's exit last; without it the archive may be cut short, or look empty.
    if (succeeded === undefined)
      throw new ExecCutError(
        `Connection to pod ${podName} closed before its artifacts were complete`,
      );

    const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim();
    if (stderrText) {
      throw new ExecutionOutputError(`tar extraction failed: ${stderrText}`);
    }
    // Shown to the user as the reason, so without the pod's name.
    if (!succeeded)
      throw new Error('The report files could not be copied from the runner');

    return Buffer.concat(chunks);
  }

  private async validateTarArchive(archive: Buffer): Promise<void> {
    await tar.t({
      input: archive,
      strict: true,
      onEntry: (entry) => this.validateTarEntry(entry.path, entry),
    });
  }

  private validateTarEntry(entryPath: string, entry: unknown): void {
    const normalized = entryPath.replace(/\\/g, '/');
    if (
      path.posix.isAbsolute(normalized) ||
      normalized.split('/').includes('..')
    ) {
      throw new ExecutionOutputError(
        `Unsafe path in artifact archive: ${entryPath}`,
      );
    }

    // Allowlist, so a type a future tar version adds is refused by the pre-pass.
    const allowedTypes = new Set(['File', 'OldFile', 'Directory']);
    const entryType =
      entry && typeof entry === 'object' && 'type' in entry
        ? (entry as { type?: string }).type
        : undefined;
    if (!entryType || !allowedTypes.has(entryType)) {
      throw new ExecutionOutputError(
        `Unsupported artifact entry type: ${entryType}`,
      );
    }
  }

  private getWorkspaceExitCodeFile(workspace: string): string {
    return `${workspace}/.supercheck-exit-code`;
  }

  private getWorkspaceExitSignalFile(workspace: string): string {
    return `${workspace}/.supercheck-exit-now`;
  }

  private rewriteTmpPath(value: string, workspace: string): string {
    if (value.startsWith('/tmp/')) {
      return this.resolveWorkspacePath(workspace, value);
    }
    if (value === '/tmp' || value === '/tmp/') {
      return workspace;
    }
    return value;
  }

  private escapeShellArg(value: string): string {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }

  /**
   * Runs this process was asked to stop (a lost reservation). Local to the process on purpose: the shared
   * cancellation key is per run id, so using it would also cancel a replacement attempt of the same run.
   * Entries are consumed by the poller within a second and expire so one can never hit a later attempt.
   */
  private readonly abortedRuns = new Map<
    string,
    { at: number; ourOutage: boolean }
  >();

  /** `ourOutage`: our own system is the reason, so the run is free. The first of two reasons counts. */
  abortRun(runId: string, ourOutage = false): void {
    const now = Date.now();
    for (const [id, { at }] of this.abortedRuns)
      if (now - at > 30_000) this.abortedRuns.delete(id);
    this.abortedRuns.set(runId, {
      at: now,
      ourOutage: this.abortedRuns.get(runId)?.ourOutage ?? ourOutage,
    });
  }

  /** The attempt has ended, so a stop that came too late must not hit the next one. */
  clearAbort(runId: string): void {
    this.abortedRuns.delete(runId);
  }

  private consumeAbort(runId: string): { ourOutage: boolean } | undefined {
    const abort = this.abortedRuns.get(runId);
    this.abortedRuns.delete(runId);
    return abort && Date.now() - abort.at <= 30_000 ? abort : undefined;
  }

  private startKubernetesCancellationPoller(
    runId: string,
    jobName: string,
    onCancelled: (ourOutage: boolean) => void,
  ): NodeJS.Timeout {
    let cancelled = false;
    let deleting = false;
    const interval = setInterval(() => {
      void (async () => {
        if (deleting) return;
        try {
          if (!cancelled) {
            const abort = this.consumeAbort(runId);
            const requested =
              !!abort || (await this.cancellationService.isCancelled(runId));
            // A later look may have answered first: never take back what it found.
            if (!requested || cancelled) return;
            cancelled = true;

            this.logger.warn(
              `[${runId}] Cancellation detected — deleting execution job ${jobName}`,
            );
            onCancelled(abort?.ourOutage === true);
          }
          deleting = true;
          // The cluster can be away for a moment: keep trying, or the cancelled run goes on.
          const deleted = await this.deleteExecutionJob(jobName);
          deleting = false;
          if (!deleted) return;
          clearInterval(interval);
          this.activeCancellationIntervals.delete(interval);
        } catch (error) {
          this.logger.error(
            `Cancellation check error: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })();
    }, 1000);

    this.activeCancellationIntervals.add(interval);
    return interval;
  }

  /** False when the Job may still exist. */
  private async deleteExecutionJob(jobName: string): Promise<boolean> {
    if (!jobName) {
      return true;
    }

    try {
      await this.ensureKubernetesClients();
      await this.batchApi!.deleteNamespacedJob({
        name: jobName,
        namespace: this.executionNamespace,
        gracePeriodSeconds: 0,
        propagationPolicy: 'Background',
      });
      return true;
    } catch (error) {
      if ((error as { code?: unknown })?.code === 404) return true;
      this.logger.warn(
        `Failed to delete execution job ${jobName}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  private async waitForExecSocket(
    socket: ExecSocket,
    operation: string,
    timeoutMs = ContainerExecutorService.EXEC_SOCKET_TIMEOUT_MS,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      const timeout = setTimeout(() => {
        // The code marks it as the cluster's fault: the text alone reads like the test's own timeout.
        finish(
          Object.assign(
            new Error(`${operation} timed out after ${timeoutMs}ms`),
            { code: 'ETIMEDOUT' },
          ),
        );
        try {
          socket.close();
        } catch {
          // Socket may already be closing.
        }
      }, timeoutMs);

      socket.on('close', () => finish());
      socket.on('error', (error: Error) => finish(error));

      // A very short exec (for example, reading the exit-code file) can close
      // between Exec.exec() resolving and this helper attaching listeners.
      // WebSocket CLOSED is 3; checking after listener registration closes both
      // sides of the race without relying on an event that has already fired.
      if (socket.readyState === 3) {
        finish();
      }
    });
  }

  /**
   * Stops waiting for a request after `ms`.
   * shortcut: an exec or log connection that never opens is not cancelled and stays until the peer closes it; give
   * the client a connect timeout if such sockets pile up.
   */
  private bounded<T>(
    request: Promise<T>,
    ms = ContainerExecutorService.POD_EVENT_CHECK_MS,
  ): Promise<T> {
    request.catch(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    return Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(REQUEST_TIMED_OUT)), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  }

  /**
   * Whether Kubernetes does not answer, lost the pod's machine or took the pod away before its Job ended. Unlike a
   * broken command, an eviction or the end of the Job, the run's own code does not cause these from inside its pod.
   */
  private async isPodLost(
    podName: string,
    jobEndsAt: number,
  ): Promise<boolean> {
    const read = () =>
      this.bounded(
        this.coreApi!.readNamespacedPod({
          name: podName,
          namespace: this.executionNamespace,
        }),
      );
    const isLost = async () => {
      const pod = await read().catch((error: unknown) => {
        // One slow answer is no outage.
        if (getErrorMessage(error) === REQUEST_TIMED_OUT) return read();
        throw error;
      });
      return (
        !isEvicted(pod) &&
        (lostItsMachine(pod) ||
          (!!pod.metadata?.deletionTimestamp && Date.now() < jobEndsAt))
      );
    };
    try {
      if (await isLost()) return true;
      await this.sleep(POD_STATE_DELAY_MS);
      return await isLost();
    } catch (error) {
      return (
        (error as { code?: unknown })?.code !== 404 || Date.now() < jobEndsAt
      );
    }
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private buildWorkspacePath(runId?: string): string {
    const rawToken = runId || crypto.randomUUID();
    const safeToken = crypto
      .createHash('sha256')
      .update(rawToken)
      .digest('hex')
      .slice(0, 24);
    return `${ContainerExecutorService.WORKSPACE_ROOT}/run-${safeToken}`;
  }

  private isPathWithinBase(candidatePath: string, basePath: string): boolean {
    const normalizedBase = path.posix.normalize(basePath).replace(/\/+$/, '');
    const normalizedCandidate = path.posix.normalize(candidatePath);
    return (
      normalizedCandidate === normalizedBase ||
      normalizedCandidate.startsWith(`${normalizedBase}/`)
    );
  }

  private normalizeRelativeWorkspacePath(
    value: string,
    label: string,
  ): { valid: boolean; normalized?: string; error?: string } {
    return this.normalizeWorkspaceScopedPath(value, label, {
      allowAbsoluteTmp: false,
      allowWorkspaceRoot: false,
    });
  }

  private normalizeWorkspaceScopedPath(
    value: string,
    label: string,
    options: { allowAbsoluteTmp?: boolean; allowWorkspaceRoot?: boolean } = {},
  ): { valid: boolean; normalized?: string; error?: string } {
    const { allowAbsoluteTmp = true, allowWorkspaceRoot = false } = options;

    if (!value || typeof value !== 'string') {
      return {
        valid: false,
        error: `${label} must be a non-empty string`,
      };
    }

    if (/[\0\r\n]/.test(value)) {
      return {
        valid: false,
        error: `${label} contains invalid control characters`,
      };
    }

    const normalizedInput = path.posix.normalize(value.replace(/\\/g, '/'));
    if (
      allowAbsoluteTmp &&
      (normalizedInput === '/tmp' || normalizedInput.startsWith('/tmp/'))
    ) {
      return {
        valid: true,
        normalized: normalizedInput,
      };
    }

    if (path.posix.isAbsolute(normalizedInput)) {
      return {
        valid: false,
        error: `${label} must stay within the execution workspace`,
      };
    }

    if (normalizedInput === '..' || normalizedInput.startsWith('../')) {
      return {
        valid: false,
        error: `${label} must not escape the execution workspace`,
      };
    }

    if (normalizedInput === '.') {
      return allowWorkspaceRoot
        ? { valid: true, normalized: normalizedInput }
        : {
            valid: false,
            error: `${label} must point to a child path inside the execution workspace`,
          };
    }

    if (!normalizedInput || normalizedInput === '/') {
      return {
        valid: false,
        error: `${label} must be a non-empty path`,
      };
    }

    return {
      valid: true,
      normalized: normalizedInput,
    };
  }

  private resolveWorkspacePath(
    workspace: string,
    containerPath: string,
  ): string {
    const normalizedPath = path.posix.normalize(
      containerPath.replace(/\\/g, '/'),
    );
    if (normalizedPath === '/tmp' || normalizedPath === '/tmp/') {
      return workspace;
    }
    if (normalizedPath.startsWith('/tmp/')) {
      return path.posix.join(workspace, normalizedPath.slice('/tmp/'.length));
    }
    if (normalizedPath === '.') {
      return workspace;
    }
    return path.posix.join(workspace, normalizedPath);
  }

  private parseExecutionNodeSelector(
    rawValue?: string,
    strict = false,
  ): Record<string, string> | undefined {
    const trimmed = rawValue?.trim();
    if (!trimmed) {
      return undefined;
    }
    const invalid = (message: string): undefined => {
      if (strict) {
        throw new Error(`Invalid EXECUTION_NODE_SELECTOR: ${message}`);
      }
      this.logger.warn(
        `Invalid EXECUTION_NODE_SELECTOR value; ignoring custom selector: ${message}`,
      );
      return undefined;
    };

    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed) as unknown;
        if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
          throw new Error('value must be a JSON object');
        }

        const entries = Object.entries(parsed);
        const selector = Object.fromEntries(
          entries.flatMap(([key, value]) => {
            if (!key.trim() || typeof value !== 'string' || !value.trim()) {
              return [];
            }
            return [[key.trim(), value.trim()]];
          }),
        );
        if (strict && Object.keys(selector).length !== entries.length) {
          throw new Error('entries must be non-empty string pairs');
        }

        return Object.keys(selector).length > 0 ? selector : undefined;
      } catch (error) {
        return invalid(error instanceof Error ? error.message : String(error));
      }
    }

    const selector: Record<string, string> = {};
    for (const rawPair of trimmed.split(',')) {
      const [rawKey, ...rawValueParts] = rawPair.split('=');
      const key = rawKey?.trim();
      const value = rawValueParts.join('=').trim();
      if (!key || !value) {
        return invalid('expected key=value pairs');
      }
      selector[key] = value;
    }

    return Object.keys(selector).length > 0 ? selector : undefined;
  }

  private parseExecutionTolerations(
    rawValue?: string,
    strict = false,
  ): k8s.V1Toleration[] | undefined {
    const trimmed = rawValue?.trim();
    if (!trimmed) {
      return undefined;
    }

    try {
      const parsed: unknown = JSON.parse(trimmed) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error('value must be a JSON array');
      }

      const tolerations = (parsed as unknown[]).filter(
        (item): item is k8s.V1Toleration =>
          !!item && typeof item === 'object' && !Array.isArray(item),
      );

      if (strict && tolerations.length !== parsed.length) {
        throw new Error('every toleration must be an object');
      }

      return tolerations.length > 0 ? tolerations : undefined;
    } catch (error) {
      if (strict) {
        throw new Error(
          `Invalid EXECUTION_TOLERATIONS_JSON: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      this.logger.warn(
        `Invalid EXECUTION_TOLERATIONS_JSON value; ignoring custom tolerations: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }

  /**
   * Parses EXECUTION_DNS_NAMESERVERS into a list of IP addresses.
   * Accepts a comma-separated string of nameserver IPs.
   * Example: "169.254.20.10,10.43.0.10"
   *
   * When set, execution pods use dnsPolicy: None with these explicit
   * nameservers. When not set, pods use the default ClusterFirst policy.
   */
  private parseExecutionDnsNameservers(
    rawValue?: string,
  ): string[] | undefined {
    const trimmed = rawValue?.trim();
    if (!trimmed) {
      return undefined;
    }

    const nameservers = Array.from(
      new Set(trimmed.split(',').map((ns) => ns.trim())),
    ).filter((ns) => {
      if (!ns) return false;
      if (!this.isValidIpv4Address(ns)) {
        this.logger.warn(
          `Invalid nameserver IP in EXECUTION_DNS_NAMESERVERS: "${ns}"; skipping`,
        );
        return false;
      }
      return true;
    });

    return nameservers.length > 0 ? nameservers : undefined;
  }

  private isValidIpv4Address(value: string): boolean {
    const octets = value.split('.');
    if (octets.length !== 4) {
      return false;
    }

    return octets.every((octet) => {
      if (!/^\d{1,3}$/.test(octet)) {
        return false;
      }
      const numericValue = Number.parseInt(octet, 10);
      return numericValue >= 0 && numericValue <= 255;
    });
  }

  // =====================================================================
  //  Shell script builder
  // =====================================================================

  /**
   * Builds the shell script that runs inside the execution environment.
   *
   * Base64-decodes inline scripts, creates directories, symlinks
   * node_modules, then executes the command.
   */
  buildShellScript(
    options: ContainerExecutionOptions & { _workspace?: string },
    command: string[],
  ): string {
    const shellCommands: string[] = [];

    // Per-run workspace: isolates each execution to prevent cross-tenant
    // file contamination (GVISOR-002). Production always uses a dedicated
    // hashed workspace under /tmp/supercheck.
    const ws = options._workspace || this.buildWorkspacePath(options.runId);
    shellCommands.push(`mkdir -p '${ws.replace(/'/g, "'\\''")}'`);

    // Ensure required directories exist before writing files
    if (options.ensureDirectories && options.ensureDirectories.length > 0) {
      const uniqueDirs = Array.from(new Set(options.ensureDirectories));
      for (const dir of uniqueDirs) {
        if (!dir || typeof dir !== 'string') {
          continue;
        }
        const resolvedDir = this.resolveWorkspacePath(ws, dir);
        const escapedDir = resolvedDir.replace(/'/g, "'\\''");
        shellCommands.push(`mkdir -p '${escapedDir}'`);
      }
    }

    // Symlink node_modules into workspace so specs can resolve dependencies.
    // Each run gets its own symlink — no shared /tmp/node_modules.
    const wsEscaped = ws.replace(/'/g, "'\\''");
    shellCommands.push(
      `[ -d "$PWD/node_modules" ] && [ ! -e '${wsEscaped}/node_modules' ] && ln -s "$PWD/node_modules" '${wsEscaped}/node_modules' || true`,
    );

    // Write main script file via base64 decode
    // Filename is pre-validated by SAFE_FILENAME_RE in executeInContainer.
    const scriptContent = Buffer.from(options.inlineScriptContent!).toString(
      'base64',
    );
    const scriptPath = `${ws}/${options.inlineScriptFileName}`;
    const escapedScriptPath = scriptPath.replace(/'/g, "'\\''");
    shellCommands.push(
      `printf '%s' "${scriptContent}" | base64 -d > '${escapedScriptPath}'`,
    );
    shellCommands.push(`chmod +x '${escapedScriptPath}'`);

    // Write additional files if provided
    // Paths are pre-validated (no absolute, no '..') in executeInContainer.
    if (options.additionalFiles) {
      for (const [filePath, content] of Object.entries(
        options.additionalFiles,
      )) {
        // Values prefixed with "base64:" are already base64-encoded (binary files
        // from S3 that must not be re-encoded through UTF-8).
        const encodedContent = content.startsWith('base64:')
          ? content.slice(7)
          : Buffer.from(content).toString('base64');
        const targetPath = path.posix.join(ws, filePath);
        const escapedTarget = targetPath.replace(/'/g, "'\\''");
        // Ensure parent directory exists for nested files
        const parentDir = path.posix.dirname(targetPath);
        if (parentDir && parentDir !== ws) {
          shellCommands.push(`mkdir -p '${parentDir.replace(/'/g, "'\\''")}'`);
        }
        shellCommands.push(
          `printf '%s' "${encodedContent}" | base64 -d > '${escapedTarget}'`,
        );
      }
    }

    // Build the execution command with proper quoting.
    // Replace both the bare filename and /tmp/<filename> references with the
    // workspace-scoped path so callers that pass /tmp/ paths still work.
    const adjustedCommand = command.map((arg) => {
      if (arg === options.inlineScriptFileName) return scriptPath;
      if (!options._workspace) return arg;
      // Rewrite /tmp/ prefixed paths to the per-run workspace
      if (arg.startsWith('/tmp/')) {
        return `${ws}/${arg.slice(5)}`;
      }
      if (arg === '/tmp/' || arg === '/tmp') {
        return `${ws}/`;
      }
      // Rewrite embedded /tmp/ paths in key=value style args (e.g. json=/tmp/k6-output/metrics.json)
      const eqIdx = arg.indexOf('=/tmp/');
      if (eqIdx !== -1) {
        return `${arg.slice(0, eqIdx + 1)}${ws}/${arg.slice(eqIdx + 6)}`;
      }
      return arg;
    });
    const quotedCommand = adjustedCommand
      .map((arg) => this.escapeShellArg(arg))
      .join(' ');
    shellCommands.push(quotedCommand);

    return shellCommands.join(' && ');
  }

  // =====================================================================
  //  Resource limit validation
  // =====================================================================

  /**
   * Validates resource limits to prevent invalid configurations.
   */
  validateResourceLimits(limits: {
    memoryLimitMb: number;
    cpuLimit: number;
    timeoutMs: number;
  }): ValidatedLimits {
    const MIN_MEMORY_MB = 128;
    const MAX_MEMORY_MB = Math.min(8192, this.maxExecutionMemoryLimitMb);
    const MIN_CPU = 0.1;
    const MAX_CPU = Math.min(4.0, this.maxExecutionCpuLimit);
    const MIN_TIMEOUT_MS = 5000;
    const MAX_TIMEOUT_MS = TIMEOUTS.EXECUTION_MAX_MS;

    const errors: string[] = [];

    if (!Number.isFinite(limits.memoryLimitMb)) {
      errors.push('memoryLimitMb must be a finite number');
    }
    if (!Number.isFinite(limits.cpuLimit)) {
      errors.push('cpuLimit must be a finite number');
    }
    if (!Number.isFinite(limits.timeoutMs)) {
      errors.push('timeoutMs must be a finite number');
    }

    if (limits.memoryLimitMb < MIN_MEMORY_MB) {
      errors.push(
        `memoryLimitMb (${limits.memoryLimitMb}) is below minimum ${MIN_MEMORY_MB}MB`,
      );
    }
    if (limits.memoryLimitMb > MAX_MEMORY_MB) {
      errors.push(
        `memoryLimitMb (${limits.memoryLimitMb}) exceeds maximum ${MAX_MEMORY_MB}MB`,
      );
    }

    if (limits.cpuLimit < MIN_CPU) {
      errors.push(`cpuLimit (${limits.cpuLimit}) is below minimum ${MIN_CPU}`);
    }
    if (limits.cpuLimit > MAX_CPU) {
      errors.push(`cpuLimit (${limits.cpuLimit}) exceeds maximum ${MAX_CPU}`);
    }

    if (limits.timeoutMs < MIN_TIMEOUT_MS) {
      errors.push(
        `timeoutMs (${limits.timeoutMs}) is below minimum ${MIN_TIMEOUT_MS}ms`,
      );
    }
    if (limits.timeoutMs > MAX_TIMEOUT_MS) {
      errors.push(
        `timeoutMs (${limits.timeoutMs}) exceeds maximum ${MAX_TIMEOUT_MS}ms`,
      );
    }

    if (errors.length > 0) {
      return {
        valid: false,
        error: `Invalid resource limits: ${errors.join('; ')}`,
        memoryLimitMb: limits.memoryLimitMb,
        cpuLimit: limits.cpuLimit,
        timeoutMs: limits.timeoutMs,
      };
    }

    return {
      valid: true,
      memoryLimitMb: limits.memoryLimitMb,
      cpuLimit: limits.cpuLimit,
      timeoutMs: limits.timeoutMs,
    };
  }
}
