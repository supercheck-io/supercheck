import { and, eq, inArray, isNull } from "drizzle-orm";
import { apikey, jobs, projects } from "@/db/schema";
import { lockProjectForKeyIssuance, type DbTransaction } from "@/lib/auth/cli-key-service";

/**
 * Ends a user's keys for one organization when they lose membership: CLI tokens are deleted, so a new invitation does
 * not bring them back, and job trigger keys are disabled. Recorder keys are kept: they belong to the person and also
 * serve their other organizations.
 */
export async function revokeMemberKeys(tx: DbTransaction, userId: string, organizationId: string) {
  const cliTokens = and(
    eq(apikey.referenceId, userId),
    isNull(apikey.jobId),
    inArray(apikey.projectId, tx.select({ id: projects.id }).from(projects).where(eq(projects.organizationId, organizationId))),
  );
  // A token can create other keys. Take the lock that creating and revoking tokens take, so the delete sees one that
  // was being created; the delete then waits for a trigger key that was, so those are disabled last.
  const held = await tx.select({ projectId: apikey.projectId }).from(apikey).where(cliTokens);
  for (const projectId of [...new Set(held.map((key) => key.projectId))].sort()) {
    if (projectId) await lockProjectForKeyIssuance(tx, projectId);
  }
  await tx.delete(apikey).where(cliTokens);
  await tx
    .update(apikey)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(
      eq(apikey.referenceId, userId),
      inArray(apikey.jobId, tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.organizationId, organizationId))),
    ));
}
