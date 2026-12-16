-- Retain uncertain historical submissions for individual review. This flag
-- confers no access to the proposal or authority to delete it with a record.
alter table event_proposals add column guest_review_required boolean not null default false;
--> statement-breakpoint
-- A previous application may still claim or link a proposal by setting
-- member_id alone. Its former guest association must never cascade later.
-- A held guest row cannot be captured by a subsequent change of address.
create function clear_guest_association() returns trigger language plpgsql as $$
begin
  if new.member_id is not null then
    new.guest_record_id := null;
    new.guest_review_required := false;
  elsif new.guest_review_required then
    new.guest_record_id := null;
  end if;
  return new;
end;
$$;
--> statement-breakpoint
create trigger event_proposals_clear_guest_association
before update of member_id, guest_record_id, guest_review_required on event_proposals
for each row execute function clear_guest_association();
--> statement-breakpoint
-- A merge note is never proof of ownership. Even a note from the exact
-- transaction which retired that record can only put a proposal on hold.
-- Also hold conflicting receipts and a match to a record which acquired
-- its current address after submission. Keep the byline and all answers.
update event_proposals p set guest_review_required = true
where p.member_id is null and p.guest_record_id is null and (
  exists (
    select 1 from member_notes n
    join members d on d.deleted_at = n.created_at and d.merged_into_id is not null
    where n.author = 'Merge' and n.body like 'Merged in duplicate record: %'
      and d.deleted_at >= p.created_at
      and strpos(lower(n.body), '<' || lower(trim(p.guest_email)) || '> (was id ' || d.id::text || ').') > 0
  )
  or exists (
    select 1 from event_proposal_claims c where c.proposal_id = p.id
    group by c.proposal_id having count(distinct c.member_id) > 1
  )
  or exists (
    select 1 from members m
    where m.deleted_at is null and lower(trim(m.email)) = lower(trim(p.guest_email))
      and (m.created_at > p.created_at or exists (
        select 1 from audit_log a
        where a.subject_id = m.id and a.action = 'member.email_changed' and a.created_at > p.created_at
      ))
  )
);
