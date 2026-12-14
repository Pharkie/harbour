-- event_tickets_source_ref
-- Where a seat came from: the WordPress payments import makes a seat for each
-- ticket WordPress sold for an event after the freeze, keyed
-- `wp:item:<line item id>:<place number>` so a re-run never doubles one. Null on
-- every seat Harbour made. Additive and nullable: the previous version never
-- reads it.
ALTER TABLE "event_tickets" ADD COLUMN "source_ref" text;
CREATE UNIQUE INDEX "event_tickets_source_ref_idx" ON "event_tickets" ("source_ref") WHERE "source_ref" IS NOT NULL;
