ALTER TABLE "messages" ADD COLUMN "edited_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "original_body_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "original_mention_ids" uuid[];