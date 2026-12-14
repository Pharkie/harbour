-- website_file_bin_and_agent_links
-- The Files screen's bin: a deleted website file's row, kept 30 days so it can
-- be restored with the same id. Its stored object stays where it was.
-- And a key's short-lived links: an upload link an agent sends a file's bytes
-- to, and a read-only preview link to a page. Both new tables: additive, and
-- the previous version never reads them.
CREATE TABLE "site_files_bin" (
  "id" uuid PRIMARY KEY NOT NULL,
  "row" jsonb NOT NULL,
  "title" text NOT NULL,
  "folder_name" text,
  "storage_key" text NOT NULL,
  "deleted_at" timestamp with time zone DEFAULT now() NOT NULL,
  "deleted_by" uuid REFERENCES "members"("id") ON DELETE SET NULL
);
CREATE INDEX "site_files_bin_deleted_at_idx" ON "site_files_bin" ("deleted_at");

CREATE TABLE "agent_links" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "purpose" text NOT NULL,
  "token_hash" text NOT NULL,
  "key_id" uuid NOT NULL REFERENCES "api_keys"("id") ON DELETE CASCADE,
  "page_id" uuid,
  "draft" boolean,
  "storage_key" text,
  "content_type" text,
  "size_bytes" integer,
  "received_at" timestamp with time zone,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX "agent_links_token_idx" ON "agent_links" ("token_hash");
CREATE INDEX "agent_links_expires_idx" ON "agent_links" ("expires_at");
