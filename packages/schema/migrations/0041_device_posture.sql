-- Device posture (decision D9): the security facts the agent reports, when they last came,
-- and since when security updates have been pending. Three new nullable columns on devices,
-- nothing existing changes. See docs/agents.md, "Posture".
ALTER TABLE "devices" ADD COLUMN "posture" jsonb;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "posture_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "security_updates_pending_since" timestamp with time zone;