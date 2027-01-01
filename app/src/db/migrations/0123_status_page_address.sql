CREATE TABLE "status_page_released_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"address" varchar(40) NOT NULL,
	"status_page_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"released_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "status_page_released_addresses_address_unique" UNIQUE("address")
);
--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "address" varchar(40);--> statement-breakpoint
ALTER TABLE "status_pages" ADD CONSTRAINT "status_pages_address_check" CHECK (address ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$' AND address !~ '^([a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$');--> statement-breakpoint
CREATE INDEX "status_page_released_addresses_released_at_idx" ON "status_page_released_addresses" USING btree ("released_at");--> statement-breakpoint
CREATE UNIQUE INDEX "status_pages_address_idx" ON "status_pages" USING btree ("address") WHERE address IS NOT NULL;--> statement-breakpoint
-- Every way a page loses its address goes through here, also a purge of its project or organization.
CREATE OR REPLACE FUNCTION hold_released_status_page_address() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO status_page_released_addresses (address, status_page_id, organization_id, released_at)
  VALUES (OLD.address, OLD.id, OLD.organization_id, now())
  ON CONFLICT (address) DO UPDATE
  SET status_page_id = EXCLUDED.status_page_id, organization_id = EXCLUDED.organization_id, released_at = EXCLUDED.released_at;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS hold_changed_status_page_address ON status_pages;
--> statement-breakpoint
CREATE TRIGGER hold_changed_status_page_address AFTER UPDATE OF address ON status_pages
FOR EACH ROW WHEN (OLD.address IS NOT NULL AND OLD.address IS DISTINCT FROM NEW.address)
EXECUTE FUNCTION hold_released_status_page_address();
--> statement-breakpoint
DROP TRIGGER IF EXISTS hold_deleted_status_page_address ON status_pages;
--> statement-breakpoint
CREATE TRIGGER hold_deleted_status_page_address AFTER DELETE ON status_pages
FOR EACH ROW WHEN (OLD.address IS NOT NULL)
EXECUTE FUNCTION hold_released_status_page_address();
