-- supercheck:no-transaction
-- The delivery worker deletes status_page_subscribers WHERE purge_at < now() on every 10-second tick. The only other
-- purge_at index is partial on IS NULL, so that delete scanned the whole table. Rows waiting to be purged are few, so
-- this partial index stays tiny. Built CONCURRENTLY so subscriber writes are not blocked; the runner executes this file
-- outside its migration transaction and drops an INVALID leftover before retrying.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "status_page_subscribers_purge_at_idx" ON "status_page_subscribers" USING btree ("purge_at") WHERE purge_at IS NOT NULL;
