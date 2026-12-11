ALTER TABLE "agent_positions" ADD COLUMN "trader_account" text;--> statement-breakpoint
ALTER TABLE "agent_positions" ADD COLUMN "close_sent_at" timestamp with time zone;