import type { Job as ApiJob } from "@/hooks/use-jobs";
import type { Job, Test } from "./schema";

// Helper function to map incoming types to the valid Test["type"]
export function mapToTestType(type: string | undefined): Test["type"] {
  switch (type) {
    case "browser":
    case "api":
    case "custom":
    case "database":
    case "agent":
    case "performance":
      return type; // Already valid
    default:
      return "browser"; // Default to api
  }
}

// Map an API job to the local Job schema.
export function toLocalJob(job: ApiJob): Job {
  // Map tests from API format to local Test schema
  const tests: Test[] = Array.isArray(job.tests)
    ? job.tests.map((test) => ({
      id: test.id,
      name: test.title || test.name || "",
      description: test.description || null,
      type: mapToTestType(test.type),
      status: undefined, // API doesn't return test status in job context
      lastRunAt: test.updatedAt || null,
      duration: null,
      tags: test.tags?.map(t => ({ ...t, color: t.color || null })),
    }))
    : [];

  // Map lastRun to match local schema
  const lastRun = job.lastRun ? {
    id: job.lastRun.id,
    status: job.lastRun.status,
    startedAt: job.lastRun.startedAt ?? null,
    completedAt: job.lastRun.completedAt ?? null,
    duration: null,
    errorDetails: job.lastRun.errorDetails ?? null,
  } : undefined;

  return {
    id: job.id,
    name: job.name,
    description: job.description || null,
    cronSchedule: job.cronSchedule || null,
    status: job.status as Job["status"],
    jobType: (job.jobType || "playwright") as Job["jobType"],
    lastRunAt: job.lastRunAt || null,
    nextRunAt: job.nextRunAt || null,
    createdAt: job.createdAt || undefined,
    updatedAt: job.updatedAt || undefined,
    tests,
    alertConfig: job.alertConfig as Job["alertConfig"],
    lastRun,
    createdByName: job.createdByName ?? null,
    createdByImage: job.createdByImage ?? null,
  };
}
