import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { apikey, deviceAuthorizations, jobs, oauthAccessToken, oauthConsent, oauthRefreshToken, projects } from "@/db/schema";
import { lockProjectForKeyIssuance, type DbTransaction } from "@/lib/auth/cli-key-service";

/**
 * Ends a user's keys for one organization when they lose membership: CLI tokens and connected AI apps are deleted, so a
 * new invitation does not bring them back, and job trigger keys are disabled. Recorder keys are kept: they belong to
 * the person and also serve their other organizations.
 */
export async function revokeMemberKeys(tx: DbTransaction, userId: string, organizationId: string) {
  const inOrganization = eq(projects.organizationId, organizationId);
  const projectIds = tx.select({ id: projects.id }).from(projects).where(inOrganization);
  const cliTokens = and(eq(apikey.referenceId, userId), isNull(apikey.jobId), inArray(apikey.projectId, projectIds));
  // An approved `supercheck login` that has not fetched its token yet. The exchange holds this row while it creates the
  // token, so after this delete the token either exists, and is found below, or can no longer be created.
  await tx.delete(deviceAuthorizations).where(and(
    eq(deviceAuthorizations.approvedUserId, userId),
    eq(deviceAuthorizations.status, "approved"),
    inArray(deviceAuthorizations.approvedProjectId, projectIds),
  ));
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
  // Consents first, the order that disconnecting an app locks in; access tokens reference their refresh token. The
  // project id is stored as text here.
  const projectReferences = tx.select({ id: sql<string>`${projects.id}::text` }).from(projects).where(inOrganization);
  for (const table of [oauthConsent, oauthAccessToken, oauthRefreshToken]) {
    await tx.delete(table).where(and(eq(table.userId, userId), inArray(table.referenceId, projectReferences)));
  }
}
