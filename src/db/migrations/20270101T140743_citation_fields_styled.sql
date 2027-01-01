-- A title as the reference list shows it: `value` with only capitals changed (docs/journal-references.md §9).
-- Nullable and additive: the previous version never reads it and shows the raw text's own capitals.
ALTER TABLE "citation_fields" ADD COLUMN "styled" text;
