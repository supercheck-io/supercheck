/** Best-effort removal of a status page's uploaded images; a storage hiccup never fails the delete or reset that called it. */
export async function deleteStatusPageAssetsQuietly(statusPageId: string): Promise<void> {
  let s3: { destroy(): void } | undefined;
  try {
    // Loaded on use: the AWS SDK stays out of every module that only imports the status-page delete helper.
    const { createS3CleanupService } = await import("@/lib/s3-cleanup");
    const service = createS3CleanupService();
    s3 = service;
    await service.deletePrefix(service.bucket("statusBucketName"), `status-pages/${statusPageId}/`);
  } catch (error) {
    // The id goes in as an argument, not into the format string: it comes from the request.
    console.error("[STATUS_PAGE] Could not delete assets of status page %s:", statusPageId, error instanceof Error ? error.message : error);
  } finally {
    s3?.destroy();
  }
}

/**
 * Best-effort removal of specific stored images (`bucket/key` references) of one status page. Only keys under the
 * page's own prefix go, so a concurrent upload's new image is never touched and a bad reference cannot hit another page.
 */
export async function deleteStatusPageImagesQuietly(statusPageId: string, references: Array<string | null | undefined>): Promise<void> {
  let s3: { destroy(): void } | undefined;
  try {
    const { createS3CleanupService } = await import("@/lib/s3-cleanup");
    const service = createS3CleanupService();
    s3 = service;
    const bucket = service.bucket("statusBucketName");
    const keys = references
      .filter((ref): ref is string => !!ref && ref.startsWith(`${bucket}/`))
      .map((ref) => ref.slice(bucket.length + 1))
      .filter((key) => key.startsWith(`status-pages/${statusPageId}/`));
    if (keys.length) await service.deleteObjectsBatch(bucket, keys);
  } catch (error) {
    console.error("[STATUS_PAGE] Could not delete images of status page %s:", statusPageId, error instanceof Error ? error.message : error);
  } finally {
    s3?.destroy();
  }
}
