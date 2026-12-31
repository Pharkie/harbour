-- A former address a never-asked person's newsletter may move from once the new address is confirmed.
ALTER TABLE "mailchimp_former_addresses" ADD COLUMN "may_move" boolean DEFAULT false NOT NULL;
