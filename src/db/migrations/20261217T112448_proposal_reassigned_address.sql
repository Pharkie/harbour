-- A reviewer may still have the first match open when that person
-- gives up the address. Hold the proposal before another match can appear.
create or replace function preserve_guest_proposals() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('proposal:' || lower(trim(old.email)), 0));
  update event_proposals
  set guest_review_required = guest_review_required or guest_manual_only,
      guest_record_id = case when not guest_manual_only and not guest_review_required
                             then coalesce(new.merged_into_id, old.id) end
  where member_id is null and guest_record_id is null
    and lower(trim(guest_email)) = lower(trim(old.email));
  return new;
end;
$$;
--> statement-breakpoint
-- Erasure frees the address without updating the member. The earlier
-- guest submission does not belong to the erased record.
create function hold_guest_proposals_on_erasure() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('proposal:' || lower(trim(old.email)), 0));
  update event_proposals set guest_review_required = true
  where member_id is null and guest_manual_only and not guest_review_required
    and lower(trim(guest_email)) = lower(trim(old.email));
  return old;
end;
$$;
--> statement-breakpoint
create trigger members_hold_guest_proposals before delete on members
for each row when (old.deleted_at is null)
execute function hold_guest_proposals_on_erasure();
