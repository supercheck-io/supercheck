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

/** Old logos stay because sent emails link to them, so keep only the newest few; older ones go on the next upload. */
export const LOGO_KEEP = 3;
/** A logo removed this soon after upload has rarely reached a subscriber email, so it is deleted at once (accepted tradeoff). */
export const LOGO_RECENT_MS = 15 * 60 * 1000;

/** An upload still between its S3 write and its database write is not yet referenced; trimming never touches logos this young. */
export const LOGO_INFLIGHT_MS = 5 * 60 * 1000;

/**
 * Best-effort logo retention. `current` is the logo just uploaded (never deleted): older logos beyond the newest
 * LOGO_KEEP go. `removed` is the logo a reset just unreferenced: it goes only if it was uploaded within LOGO_RECENT_MS.
 * Only keys under the page's own logo prefix are ever touched.
 */
export async function pruneStatusPageLogosQuietly(statusPageId: string, { current, removed }: { current?: string | null; removed?: string | null }): Promise<void> {
  let s3: { destroy(): void } | undefined;
  try {
    const { createS3CleanupService } = await import("@/lib/s3-cleanup");
    const service = createS3CleanupService();
    s3 = service;
    const bucket = service.bucket("statusBucketName");
    const prefix = `status-pages/${statusPageId}/logo/`;
    const strip = (ref?: string | null) => (ref?.startsWith(`${bucket}/${prefix}`) ? ref.slice(bucket.length + 1) : undefined);
    const objects = await service.listObjectsNewestFirst(bucket, prefix);
    const currentKey = strip(current);
    const removedKey = strip(removed);
    const doomed = new Set<string>();
    if (currentKey) objects.slice(LOGO_KEEP).forEach((o) => o.key !== currentKey && Date.now() - o.lastModified.getTime() >= LOGO_INFLIGHT_MS && doomed.add(o.key));
    const gone = objects.find((o) => o.key === removedKey);
    if (gone && Date.now() - gone.lastModified.getTime() < LOGO_RECENT_MS) doomed.add(gone.key);
    // Re-read right before deleting: a racing upload may have made an older or "removed" key the live logo.
    const { db } = await import("@/utils/db");
    const { statusPages } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    const live = await db.query.statusPages.findFirst({ where: eq(statusPages.id, statusPageId), columns: { transactionalLogo: true } });
    doomed.delete(strip(live?.transactionalLogo) ?? "");
    if (doomed.size) await service.deleteObjectsBatch(bucket, [...doomed]);
  } catch (error) {
    console.error("[STATUS_PAGE] Could not prune logos of status page %s:", statusPageId, error instanceof Error ? error.message : error);
  } finally {
    s3?.destroy();
  }
}
