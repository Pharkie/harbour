-- agent_link_upload_for
--
-- What an API key's upload link is for, and the record it is for
-- (services/agent-links.ts UPLOAD_KINDS). Both nullable: a link the previous
-- version makes has neither and reads as the library's, and the previous
-- version ignores both.
ALTER TABLE "agent_links" ADD COLUMN "upload_for" text;
--> statement-breakpoint
ALTER TABLE "agent_links" ADD COLUMN "record_id" uuid;
