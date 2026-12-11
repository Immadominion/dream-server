CREATE TABLE "agent_events" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"type" text NOT NULL,
	"text" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_positions" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text NOT NULL,
	"mode" text NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"size_usd" double precision NOT NULL,
	"quantity" double precision NOT NULL,
	"collateral_usd" double precision NOT NULL,
	"leverage" double precision NOT NULL,
	"entry_price" double precision NOT NULL,
	"stop_price" double precision NOT NULL,
	"take_profit_price" double precision NOT NULL,
	"hold_until" timestamp with time zone NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_mark" double precision,
	"last_mark_at" timestamp with time zone,
	"low_seen" double precision,
	"high_seen" double precision,
	"day_start_pnl_usd" double precision,
	"day_start_at" timestamp with time zone,
	"fees_usd" double precision DEFAULT 0 NOT NULL,
	"funding_usd" double precision DEFAULT 0 NOT NULL,
	"last_funding_at" timestamp with time zone,
	"exit_price" double precision,
	"closed_at" timestamp with time zone,
	"close_reason" text,
	"pnl_usd" double precision,
	"open_tx" text,
	"close_tx" text
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_wallet" text NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"paused_reason" text,
	"risk" integer NOT NULL,
	"budget_usd" double precision NOT NULL,
	"run_for" text NOT NULL,
	"ends_at" timestamp with time zone,
	"confirm_trades" boolean DEFAULT false NOT NULL,
	"is_house" boolean DEFAULT false NOT NULL,
	"eval_state" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"paused_until" timestamp with time zone,
	"last_summary_day" text,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_events" ADD CONSTRAINT "agent_events_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_positions" ADD CONSTRAINT "agent_positions_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_events_agent_created_idx" ON "agent_events" USING btree ("agent_id","created_at");--> statement-breakpoint
CREATE INDEX "agent_positions_agent_status_idx" ON "agent_positions" USING btree ("agent_id","status");--> statement-breakpoint
CREATE INDEX "agent_positions_agent_opened_idx" ON "agent_positions" USING btree ("agent_id","opened_at");--> statement-breakpoint
CREATE INDEX "agents_owner_idx" ON "agents" USING btree ("owner_wallet","created_at");--> statement-breakpoint
CREATE INDEX "agents_status_idx" ON "agents" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "agents_house_kind_uq" ON "agents" USING btree ("kind") WHERE "agents"."is_house";