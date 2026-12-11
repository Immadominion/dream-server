ALTER TABLE "intel_traders" ADD COLUMN "seeker" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "intel_traders" ADD COLUMN "seeker_checked_at" timestamp with time zone;