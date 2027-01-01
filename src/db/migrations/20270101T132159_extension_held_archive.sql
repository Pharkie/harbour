-- The contacts a Mailchimp sync stopped short of archiving, until a superadmin
-- confirms them in Settings, Add-ons (services/mailchimp-sync.ts). Additive: the
-- previous version never reads it.
ALTER TABLE "extension_settings" ADD COLUMN "held_archive" jsonb;
