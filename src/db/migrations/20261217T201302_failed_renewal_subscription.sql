-- A late invoice can pay for a period after the mandate has ended.
ALTER TABLE "memberships" ADD COLUMN "failed_renewal_subscription_id" text;
