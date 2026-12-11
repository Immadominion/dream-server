CREATE TABLE "intel_index_state" (
	"id" text PRIMARY KEY NOT NULL,
	"sampled_order_txs" bigint DEFAULT 0 NOT NULL,
	"cursors" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"rotation" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "intel_traders" (
	"address" text PRIMARY KEY NOT NULL,
	"source" text NOT NULL,
	"label" text,
	"activity" jsonb,
	"profile" jsonb,
	"kind" text DEFAULT 'unknown' NOT NULL,
	"kind_reasons" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"not_trader" boolean DEFAULT false NOT NULL,
	"enriched_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "intel_traders_kind_idx" ON "intel_traders" USING btree ("kind");