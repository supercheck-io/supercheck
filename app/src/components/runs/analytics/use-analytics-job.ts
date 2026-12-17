"use client";

import { useCallback } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

/** The analytics job lives in the URL (`?view=k6&job=<id>`), so links and the browser Back button work. */
export function useAnalyticsJob() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const jobParam = searchParams.get("job");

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
