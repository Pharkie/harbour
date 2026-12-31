-- Article pages read an article's references, renditions and its first author's
-- other articles; none of the three had an index, so each scanned its table.
--
-- A plain CREATE INDEX (migrations run in a transaction, so CONCURRENTLY cannot
-- be used): reads carry on, writes wait for the build, which takes well under a
-- second at the journal's size. Additive, so the previous version is unaffected.
CREATE INDEX IF NOT EXISTS "citations_article_idx" ON "citations" ("article_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_galleys_article_idx" ON "article_galleys" ("article_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "article_authors_author_idx" ON "article_authors" ("author_id");
