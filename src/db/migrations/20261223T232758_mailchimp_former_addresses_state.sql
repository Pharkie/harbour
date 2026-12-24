ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "archived_from" text;--> statement-breakpoint
ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "first_failed_at" timestamp with time zone;
