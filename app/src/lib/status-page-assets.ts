/** Best-effort removal of a status page's uploaded images; a storage hiccup never fails the delete or reset that called it. */
export async function deleteStatusPageAssetsQuietly(statusPageId: string): Promise<void> {
  // Loaded on use: the AWS SDK stays out of every module that only imports the status-page delete helper.
  const { createS3CleanupService } = await import("@/lib/s3-cleanup");
  const s3 = createS3CleanupService();
  try {
    await s3.deletePrefix(s3.bucket("statusBucketName"), `status-pages/${statusPageId}/`);
  } catch (error) {
    console.error(`[STATUS_PAGE] Could not delete assets of status page ${statusPageId}:`, error instanceof Error ? error.message : error);
  } finally {
    s3.destroy();
  }
}
