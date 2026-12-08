CREATE TABLE "message_quotes" (
	"message_id" uuid PRIMARY KEY NOT NULL,
	"source_id" uuid NOT NULL,
	"selection" varchar(4000),
	"source_edited_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "quote_source_id" uuid;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "quote_selection_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "message_quotes" ADD CONSTRAINT "message_quotes_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_quotes" ADD CONSTRAINT "message_quotes_source_id_messages_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "message_quotes_source_idx" ON "message_quotes" USING btree ("source_id");