-- A guest remains a guest. Remember which record held the address when
-- it was retired, without claiming the proposal or changing its byline.
alter table event_proposals add column guest_record_id uuid references members(id) on delete cascade;
--> statement-breakpoint
create index event_proposals_guest_record_idx on event_proposals (guest_record_id);
--> statement-breakpoint
-- Every writer, including imports, changes the address here. A merge sets
-- merged_into_id in the same update. Existing references follow later merges
-- via the member links registry.
create function preserve_guest_proposals() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('proposal:' || lower(trim(old.email)), 0));
  update event_proposals
  set guest_record_id = coalesce(new.merged_into_id, old.id)
  where member_id is null and guest_record_id is null
    and lower(trim(guest_email)) = lower(trim(old.email));
  return new;
end;
$$;
--> statement-breakpoint
create trigger members_preserve_guest_proposals before update of email on members
for each row when (old.deleted_at is null and lower(trim(old.email)) <> lower(trim(new.email)))
execute function preserve_guest_proposals();
--> statement-breakpoint
-- Before this trigger, an unspent receipt (even expired) recorded the
-- matched member id. That id already follows merges. Never infer a former
-- address from free text or use the current holder of a recycled address.
update event_proposals p
set guest_record_id = m.id
from event_proposal_claims c join members m on m.id = c.member_id
where p.id = c.proposal_id and p.member_id is null and p.guest_record_id is null
  and m.deleted_at is null and c.used_at is null
  and lower(trim(p.guest_email)) <> lower(trim(m.email))
  and not exists (
    select 1 from event_proposal_claims other
    where other.proposal_id = p.id and other.member_id <> m.id
  );
