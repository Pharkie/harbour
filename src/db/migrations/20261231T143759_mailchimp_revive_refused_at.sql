-- When Mailchimp last refused to take an archived contact back.
ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "revive_refused_at" timestamp with time zone;
