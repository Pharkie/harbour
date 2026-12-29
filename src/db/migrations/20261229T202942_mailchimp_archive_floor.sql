ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "harbour_archived_subscribed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "complained" boolean DEFAULT false NOT NULL;
