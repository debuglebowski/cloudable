-- Split a device into what every kind shares and what only one kind has.
-- `devices` keeps the shared part and gains `kind`. Facts only a cloud VM has move to
-- `cloud_devices`. `physical_devices` is new and empty: it is for laptops, which nothing
-- creates yet. Every existing device is a cloud VM, so each one becomes `kind = 'cloud'`
-- and gets one `cloud_devices` row holding its old values. No data is lost.
-- Runs inside the migrator's single transaction.
CREATE TABLE "cloud_devices" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"region" text,
	"size_sku" text NOT NULL,
	"image" text NOT NULL,
	"external_resource_id" text,
	"last_error" text,
	"volume_usage" jsonb
);
--> statement-breakpoint
CREATE TABLE "physical_devices" (
	"device_id" uuid PRIMARY KEY NOT NULL,
	"serial_number" text NOT NULL,
	"model" text,
	"os_version" text,
	"enrolled_by_person_id" uuid,
	"lost_at" timestamp with time zone
);
--> statement-breakpoint
-- Added with a default so existing rows get a value, then the default is dropped:
-- new rows must say which kind they are.
ALTER TABLE "devices" ADD COLUMN "kind" text DEFAULT 'cloud' NOT NULL;--> statement-breakpoint
ALTER TABLE "devices" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
INSERT INTO "cloud_devices" ("device_id", "provider", "region", "size_sku", "image", "external_resource_id", "last_error", "volume_usage")
SELECT "id", "provider", "region", "size_sku", "image", "external_resource_id", "last_error", "volume_usage" FROM "devices";--> statement-breakpoint
ALTER TABLE "cloud_devices" ADD CONSTRAINT "cloud_devices_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "physical_devices" ADD CONSTRAINT "physical_devices_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "physical_devices" ADD CONSTRAINT "physical_devices_enrolled_by_person_id_people_id_fk" FOREIGN KEY ("enrolled_by_person_id") REFERENCES "public"."people"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "provider";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "region";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "size_sku";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "image";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "last_error";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "external_resource_id";--> statement-breakpoint
ALTER TABLE "devices" DROP COLUMN "volume_usage";
