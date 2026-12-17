-- Forward-only data fix. A pending webhook subscription created before secrets stopped reaching browsers holds a
-- secret the subscribing browser saw. Clearing it makes the next challenge mint a server-only secret.
-- Verified, quarantined and unsubscribed rows keep theirs.
UPDATE "status_page_subscribers" SET "webhook_secret_encrypted" = NULL WHERE "mode" = 'webhook' AND "verified_at" IS NULL AND "purge_at" IS NULL AND "quarantined_at" IS NULL AND "webhook_secret_encrypted" IS NOT NULL;
