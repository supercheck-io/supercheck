"use server";

import * as service from "@/lib/server-actions/update-job";
export type { UpdateJobData } from "@/lib/server-actions/update-job";
import type { UpdateJobData } from "@/lib/server-actions/update-job";

export async function updateJob(data: UpdateJobData, expectedProjectId?: string) {
  // Never forward a client value as the trusted context; only a string is an expected project.
  return service.updateJob(data, undefined, typeof expectedProjectId === "string" ? expectedProjectId : undefined);
}
