import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createDataHook, type PaginatedResponse, type SingleQueryOptions } from "./lib/create-data-hook";
import { RUNS_QUERY_KEY } from "./use-runs";
import { DASHBOARD_QUERY_KEY } from "./use-dashboard";

export interface JobTest {
  id: string;
  title?: string;
  name?: string;
  description?: string | null;
  type?: string;
  priority?: string;
  script?: string;
  tags?: Array<{ id: string; name: string; color: string | null }>;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface JobLastRun {
  id: string;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  durationMs?: number | null;
  errorDetails?: string | null;
}

export interface JobAlertConfig {
  enabled: boolean;
  notificationProviders?: string[];
  alertOnFailure?: boolean;
  alertOnSuccess?: boolean;
  alertOnTimeout?: boolean;
  failureThreshold?: number;
  recoveryThreshold?: number;
  customMessage?: string;
  incidentEnabled?: boolean;
  incidentSeverity?: "sev1" | "sev2" | "sev3" | "sev4";
  autoResolveIncident?: boolean;
  runbookUrl?: string;
}

export interface Job {
  id: string;
  name: string;
  description?: string | null;
  cronSchedule?: string | null;
  status: "pending" | "running" | "passed" | "failed" | "error";
  jobType?: "playwright" | "k6";
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  projectId?: string;
  organizationId?: string;
  createdByUserId?: string;
  createdByName?: string | null;
  createdByImage?: string | null;
  tests?: JobTest[];
  alertConfig?: JobAlertConfig | null;
  lastRun?: JobLastRun | null;
  tags?: Array<{ id: string; name: string; color: string }>;
  _count?: {
    runs: number;
  };
}

export interface JobsResponse extends PaginatedResponse<Job> {}

interface CreateJobData {
  name: string;
  testId: string;
  schedule?: string;
  description?: string;
}

interface UpdateJobData {
  id: string;
  name?: string;
  schedule?: string;
  description?: string;
  status?: string;
}

export const JOBS_QUERY_KEY = ["jobs"] as const;
export const JOB_QUERY_KEY = ["job"] as const;

/** Job writes also change dashboard stats and recent runs; call sites that save through server actions use this. */
export function invalidateJobCaches(queryClient: QueryClient, deletedJobId?: string) {
  // A deleted job's detail entry would otherwise be served from cache on a deep link.
  if (deletedJobId) queryClient.removeQueries({ queryKey: [...JOB_QUERY_KEY, deletedJobId] });
  queryClient.invalidateQueries({ queryKey: JOBS_QUERY_KEY, refetchType: 'all' });
  queryClient.invalidateQueries({ queryKey: DASHBOARD_QUERY_KEY, refetchType: 'all' });
}

export function getJobsListQueryKey(projectId: string | null) {
  return [...JOBS_QUERY_KEY, projectId, "{}"] as const;
}

const jobsHook = createDataHook<Job, CreateJobData, UpdateJobData>({
  queryKey: JOBS_QUERY_KEY,
  endpoint: "/api/jobs",
  staleTime: 30 * 1000,  // 30 seconds - job status changes frequently with runs
  refetchOnWindowFocus: false,
  refetchOnMount: 'always',  // Always refetch on page visit - job status changes when runs complete
  singleItemField: "job",
  relatedQueryKeys: [DASHBOARD_QUERY_KEY],
});

export interface UseJobsOptions {
  page?: number;
  pageSize?: number;
  status?: string;
  search?: string;
  enabled?: boolean;
}

export function useJobs(options: UseJobsOptions = {}) {
  const result = jobsHook.useList(options as UseJobsOptions & { [key: string]: unknown });

  return {
    ...result,
    jobs: result.items,
  };
}

export function useJob(jobId: string | null, options?: SingleQueryOptions) {
  return jobsHook.useSingle(jobId, options);
}

export function useJobMutations() {
  const queryClient = useQueryClient();
  const baseMutations = jobsHook.useMutations();

  // Custom trigger mutation (not in factory)
  const triggerJob = useMutation({
    mutationFn: async (jobId: string) => {
      const response = await fetch(`/api/jobs/${jobId}/run`, {
        method: "POST",
      });
      if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || "Failed to trigger job");
      }
      return response.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: JOBS_QUERY_KEY, refetchType: 'all' });
      // Also invalidate runs cache so new run appears immediately
      queryClient.invalidateQueries({ queryKey: RUNS_QUERY_KEY, refetchType: 'all' });
      // Invalidate dashboard cache to update stats and recent runs
      queryClient.invalidateQueries({ queryKey: DASHBOARD_QUERY_KEY, refetchType: 'all' });
    },
  });

  return {
    createJob: baseMutations.create,
    updateJob: baseMutations.update,
    deleteJob: baseMutations.remove,
    triggerJob,
  };
}
