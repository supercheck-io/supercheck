-- A chosen address is a second name for a status page. The generated subdomain stays and keeps working.
-- Existing pages get no address, so nothing about them changes.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE TABLE "status_page_address_holds" (
	"address" varchar(40) PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"released_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "status_pages" ADD COLUMN "address" varchar(40);--> statement-breakpoint
ALTER TABLE "status_pages" ADD CONSTRAINT "status_pages_address_unique" UNIQUE("address");--> statement-breakpoint
ALTER TABLE "status_pages" ADD CONSTRAINT "status_pages_address_form_check" CHECK (address ~ '^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$');--> statement-breakpoint
-- A name that is given up stays with its organization for a while. A trigger, because a page also goes with its project or organization.
CREATE OR REPLACE FUNCTION status_pages_hold_address() RETURNS trigger AS $$
BEGIN
  INSERT INTO public.status_page_address_holds (address, organization_id) VALUES (OLD.address, OLD.organization_id)
  ON CONFLICT (address) DO UPDATE SET organization_id = EXCLUDED.organization_id, released_at = now();
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER status_pages_hold_address_on_delete AFTER DELETE ON status_pages FOR EACH ROW WHEN (OLD.address IS NOT NULL) EXECUTE FUNCTION status_pages_hold_address();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER status_pages_hold_address_on_change AFTER UPDATE OF address ON status_pages FOR EACH ROW WHEN (OLD.address IS NOT NULL AND OLD.address IS DISTINCT FROM NEW.address) EXECUTE FUNCTION status_pages_hold_address();
--> statement-breakpoint
RESET lock_timeout;
