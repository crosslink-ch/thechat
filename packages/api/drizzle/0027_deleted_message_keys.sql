CREATE TABLE "deleted_message_keys" (
	"sender_id" uuid NOT NULL,
	"client_message_id" varchar(255) NOT NULL,
	CONSTRAINT "deleted_message_keys_sender_id_client_message_id_pk" PRIMARY KEY("sender_id","client_message_id")
);
--> statement-breakpoint
ALTER TABLE "deleted_message_keys" ADD CONSTRAINT "deleted_message_keys_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
