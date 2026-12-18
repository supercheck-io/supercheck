"use client";

import { useCallback, useEffect } from "react";
import { isUuid } from "@/lib/uuid";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

/** The analytics job lives in the URL (`?view=k6&job=<id>`), so links and the browser Back button work. */
export function useAnalyticsJob() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const rawJob = searchParams.get("job");
  // A hand-edited, non-UUID job would make the analytics API answer 400 and leave no job list to fall back on.
  // Lower-cased so an upper-case id still matches the listed job.
  const jobParam = rawJob && isUuid(rawJob) ? rawJob.toLowerCase() : null;

  const setJob = useCallback(
    (jobId: string) => {
      const params = new URLSearchParams(searchParams.toString());
      params.set("job", jobId);
      router.replace(`${pathname}?${params.toString()}`, { scroll: false });
    },
    [router, pathname, searchParams],
  );

  return { jobParam, setJob };
}

/** The `job` param if it names a listed job (or the list has not loaded yet); otherwise the first job. */
export function resolveAnalyticsJob(jobParam: string | null, jobs: Array<{ id: string }>): string | null {
  if (jobParam && (jobs.length === 0 || jobs.some((j) => j.id === jobParam))) return jobParam;
  return jobs[0]?.id ?? null;
}

/** Once the job list is loaded, put the job actually shown into the URL (a missing, stale or other-type `job` falls back to the first). */
export function useReconcileAnalyticsJob(
  selectedJob: string | null,
  jobParam: string | null,
  jobsLoaded: boolean,
  setJob: (jobId: string) => void,
) {
  useEffect(() => {
    if (jobsLoaded && selectedJob && selectedJob !== jobParam) setJob(selectedJob);
  }, [jobsLoaded, selectedJob, jobParam, setJob]);
}
