-- Scan now: a person asks a cloud device to run its vulnerability scan outside the org schedule.
-- Three new nullable columns on devices, nothing existing changes. See
-- docs/vulnerability-scanning.md, "Scan now".
ALTER TABLE "devices" ADD COLUMN "scan_request_id" text;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "scan_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "scan_requested_by" uuid;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_scan_requested_by_people_id_fk" FOREIGN KEY ("scan_requested_by") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;