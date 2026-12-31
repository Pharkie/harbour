-- The address an address-proving link was emailed to, so a press can check it
-- is still the one on the record. Nullable: an older app version does not
-- write it, and its links are judged by the audit log instead.
alter table password_reset_tokens add column sent_to text;
