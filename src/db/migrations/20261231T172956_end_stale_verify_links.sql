-- A free-year confirmation link proves only the address it was sent to. An
-- address change now ends it; this ends the ones already out whose address has
-- changed since they were sent.
delete from password_reset_tokens t
where t.purpose = 'verify'
  and t.used_at is null
  and exists (
    select 1 from audit_log a
    where a.subject_id = t.member_id and a.action = 'member.email_changed' and a.created_at > t.created_at
  );
