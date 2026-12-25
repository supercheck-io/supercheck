// Interfaces migrated from the original project and processor definitions
import {
  JobTrigger,
  TestRunStatus,
  ReportType,
  MonitorType,
  MonitoringLocation,
  JobType,
} from '../db/schema';
import type { AgentTestSummary } from './services/agent-summary';

// Result of a single test execution
export interface TestResult {
  /** When the run ended, before its reservation was settled. */
  finishedAtMs?: number;
  success: boolean;
  error: string | null;
  reportUrl: string | null; // This might become an S3 URL/key
  testId: string;
  stdout: string;
  stderr: string;
  executionTimeMs?: number; // Actual test execution time in milliseconds (for synthetic monitors)
  billableMs?: number; // Container run time evidenced by Kubernetes; 0 when no container started
  agent?: AgentTestSummary[]; // Agent test numbers parsed from the report (single tests)
  runnerFault?: 'cluster' | 'output'; // See ContainerExecutionResult: the failure is no verdict on the test
}

// Represents a test script to be executed as part of a job
export interface TestScript {
  id: string;
  script: string;
  name?: string;
  type?: string; // 'agent' names the spec `NNN-<id>.agent.spec.ts`
}

// Result of executing multiple tests (a job)
export interface TestExecutionResult {
  /** When the run ended, before its reservation was settled. */
  finishedAtMs?: number;
  jobId: string;
  success: boolean;
  error?: string | null;
  reportUrl: string | null; // This might become an S3 URL/key
  results: Array<{
    testId: string;
    success: boolean;
    error: string | null;
    // Individual report URLs might not be relevant if there's one job report
    reportUrl?: string | null; // Use job report URL
  }>;
  timestamp: string;
  duration?: string;
  billableMs?: number; // Container run time evidenced by Kubernetes; 0 when no container started
  interrupted?: boolean; // Ended by a worker restart: neither a user cancellation nor a failure to alert on
  timedOut?: boolean; // Stopped at an execution limit: alerted as a timeout, not a failure
  stdout?: string;
  stderr?: string;
  // Additional properties for notifications
  totalTests?: number;
  passedTests?: number;
  failedTests?: number;
}

export interface FileVariableInfo {
  storagePath: string;
  fileName: string;
  mimeType: string;
  fileSize: number | null;
}

// Task data for the test execution queue
export interface TestExecutionTask {
  testId: string;
  testName?: string;
  // Consider passing the code directly instead of a path
  // as the worker service doesn't share the filesystem
  code: string;
  variables?: Record<string, string>; // Resolved variables for execution runtime
  secrets?: Record<string, string>; // Resolved secrets for execution runtime
  files?: Record<string, FileVariableInfo>; // File variable metadata for execution runtime
  // testPath: string; // Original field - needs adaptation
  runId?: string | null;
  organizationId?: string;
  projectId?: string;
  location?: string | null;
  metadata?: Record<string, unknown>;
  /** 'agent' names the spec `<id>.agent.spec.ts`, which runs in the no-retry agent project. Absent = as before. */
  testType?: string;
}

// Task data for the job execution queue
export interface JobExecutionTask {
  jobId: string;
  jobName?: string;
  testScripts: TestScript[];
  runId: string; // Required run ID to distinguish parallel executions of the same job
  originalJobId?: string; // The original job ID from the 'jobs' table that should be updated
  trigger: JobTrigger; // Add trigger property
  organizationId: string; // Required for RBAC filtering
  projectId: string; // Required for RBAC filtering
  variables?: Record<string, string>; // Resolved variables for job execution
  secrets?: Record<string, string>; // Resolved secrets for job execution
  files?: Record<string, FileVariableInfo>; // File variable metadata for job execution
  jobType?: JobType;
}

// Optional: Interface for database report metadata storage
export interface ReportMetadata {
  entityId: string;
  aliasEntityId?: string;
  entityType: ReportType;
  reportPath: string; // This might be the S3 key/path
  status: TestRunStatus;
  s3Url?: string; // Explicitly store the final S3 URL
  createdAt?: Date;
  updatedAt?: Date;
}

// Playwright report types for type-safe report parsing
export interface PlaywrightTestResult {
  status?: string;
  [key: string]: unknown;
}

export interface PlaywrightTestEntry {
  title?: string;
  name?: string;
  status?: string;
  results?: PlaywrightTestResult[];
  [key: string]: unknown;
}

export interface PlaywrightReportSummary {
  failed?: number;
  passed?: number;
  [key: string]: unknown;
}

export interface PlaywrightReport {
  summary?: PlaywrightReportSummary;
  status?: string;
  tests?: unknown[];
  suites?: unknown[];
  projects?: unknown[];
  specs?: unknown[];
  errors?: Array<{ message?: string }>; // Run-level errors, outside any test
  [key: string]: unknown;
}

// Interface for Monitor Job Data (mirroring DTO in runner)
export interface MonitorJobData {
  monitorId: string;
  type: MonitorType;
  target: string;
  config?: any;
  frequencyMinutes?: number;
  jobData?: any;
  retryLimit?: number;
  executionLocation?: MonitoringLocation;
  expectedLocations?: MonitoringLocation[];
  executionGroupId?: string;
}
