CREATE TABLE "mailchimp_former_addresses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"member_id" uuid NOT NULL REFERENCES "members"("id") ON DELETE cascade,
	"audience_id" text NOT NULL,
	"email" text NOT NULL,
	"note_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mailchimp_former_addresses_audience_email" UNIQUE("audience_id","email")
);
