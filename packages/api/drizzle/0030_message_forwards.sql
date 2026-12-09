ALTER TABLE "messages" ADD COLUMN "forwarded" jsonb;--> statement-breakpoint
CREATE INDEX "messages_forwarded_text_trgm_idx" ON "messages" USING gin (("forwarded" ->> 'text') gin_trgm_ops) WHERE "messages"."forwarded" IS NOT NULL;
