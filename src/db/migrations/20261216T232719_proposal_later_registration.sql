-- When a once-vacant address is taken, leave earlier guest submissions for
-- a deliberate reviewer link. The next holder cannot inherit them through
-- a receipt retry, their own export/erase, or a further change of address.
alter table event_proposals add column guest_manual_only boolean not null default false;
--> statement-breakpoint
create function mark_earlier_guest_proposals() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and lower(trim(old.email)) = lower(trim(new.email)) then
    return new;
  end if;
  perform pg_advisory_xact_lock(hashtextextended('proposal:' || lower(trim(new.email)), 0));
  update event_proposals set guest_manual_only = true
  where member_id is null and guest_record_id is null and not guest_manual_only
    and lower(trim(guest_email)) = lower(trim(new.email));
  return new;
end;
$$;
--> statement-breakpoint
create trigger members_earlier_guest_proposals after insert or update of email on members
for each row when (new.deleted_at is null)
execute function mark_earlier_guest_proposals();
--> statement-breakpoint
create or replace function clear_guest_association() returns trigger language plpgsql as $$
begin
  if new.member_id is not null then
    new.guest_record_id := null;
    new.guest_review_required := false;
    new.guest_manual_only := false;
  elsif new.guest_review_required or new.guest_manual_only then
    new.guest_record_id := null;
  end if;
  return new;
end;
$$;
