CREATE SEQUENCE "public"."leader_snapshot_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
ALTER TABLE "leader_snapshots" ADD COLUMN "seq" bigint DEFAULT nextval('leader_snapshot_seq') NOT NULL;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "status" text DEFAULT 'done' NOT NULL;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "change_id" text;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "subscription_id" integer;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "position_key" text;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "leader_side" text;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "follower_pda_index" integer;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "follower_subaccount_index" integer;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mirror_executions" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "mirror_exec_idempotency_uq" ON "mirror_executions" USING btree ("follower_wallet","leader_wallet","market","change_id");--> statement-breakpoint
CREATE INDEX "mirror_exec_follower_leader_status_idx" ON "mirror_executions" USING btree ("follower_wallet","leader_wallet","status");--> statement-breakpoint
UPDATE "mirror_executions" SET "status" = 'failed' WHERE "success" = false;