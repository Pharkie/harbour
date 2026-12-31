ALTER TABLE "members" ADD COLUMN "newsletter_opt_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "harbour_archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "left_off_note_id" uuid;
