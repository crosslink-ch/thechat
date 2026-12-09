ALTER TABLE "message_unreads" ADD COLUMN "manual_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "message_unreads" ADD COLUMN "manual_anchor" boolean DEFAULT false NOT NULL;