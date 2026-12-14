-- website_bin_versions_and_access
-- Two columns on the Files screen's bin, both additive: whether a binned file
-- was members only when it was deleted (a restore must not open it to
-- everyone), and, for the bytes a replace took off a file, which file they
-- were an earlier version of. The previous version never reads the bin.
ALTER TABLE "site_files_bin" ADD COLUMN "members_only" boolean DEFAULT false NOT NULL;
ALTER TABLE "site_files_bin" ADD COLUMN "file_id" uuid;
