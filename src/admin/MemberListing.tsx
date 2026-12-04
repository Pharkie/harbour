import { useCallback, useEffect, useState } from "react";
import { Link, Navigate, useParams } from "react-router-dom";

import { STAFF_LISTING_FIELD_LABELS, type AdminMemberFull, type Me } from "./data";
import { ListingFields, type ListingValue } from "./ListingFields";
import { MemberWorkLocations } from "./MemberWorkLocations";
import { RecRegion } from "./record/parts";
import { SaveButton, useSaveFlash } from "./SaveButton";
import { avatarColors, initialsFromName } from "../lib/avatar";
import { can } from "../lib/capabilities";
import { asFullRecord, memberFieldVisible, type AdminMemberRecord } from "../lib/member-admin";
import { seesInPerson } from "../lib/member-options";
import { profileCompleteness } from "../lib/profile-completeness";

// The member's DIRECTORY LISTING, on its own page: it is what the public sees,
// so it gets a distinct page rather than a form unfolding inside the record.
//
// LISTED-OR-NOT IS DECIDED ON THE RECORD, not here. Listing someone is REFUSED
// until they have a published address (the directory invariant in
// services/work-locations.ts; the API returns 400), and the place you add one
// is "Where they see clients in person" on this page, so a switch here that hid the page
// when off would hide the way to satisfy its own condition. This page is where
// you BUILD the listing, whether or not it's switched on yet; the tag under the
// name says which, and nothing here changes it.

export function MemberListing({ me }: { me: Me }) {
  const { id } = useParams();
  const [full, setFull] = useState<AdminMemberFull | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { saved, flash } = useSaveFlash();
  // The listing's own row of the access matrix, for the page and for the
  // addresses on it, which the service gates the same way.
  const editsListing = can(me.roles, "person.listing", "edit");

  // 🛑 A FAILED LOAD SAYS SO. The whole page is behind the `!full` guard below,
  // so a load with no error branch would leave the screen reading "Loading…"
  // for ever on a 404, a 500 or a dropped connection.
  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/members/${id}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setFull(asFullRecord(((await r.json()) as { member: AdminMemberRecord }).member));
      setError(null);
    } catch (e) {
      setError(`Couldn’t load this member’s listing: ${e instanceof Error ? e.message : "no response"}`);
    }
  }, [id]);

  useEffect(() => {
    void load();
  }, [load]);

  const setField = (patch: Partial<ListingValue>) => setFull((f) => (f ? { ...f, ...patch } : f));

  /** One PATCH, one group. See MemberDetail: a save that sends everything the
   *  screen happens to hold will overwrite an edit made on another screen. */
  const patch = async (body: Record<string, unknown>) => {
    const r = await fetch(`/api/members/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${r.status}`);
    await load();
  };

  const save = async () => {
    if (!full) return;
    setSaving(true);
    setError(null);
    try {
      await patch({
        registeredWith: full.registeredWith,
        memberOf: full.memberOf,
        // No town here. It is part of the home address and is saved with Contact
        // details on the record; sending it from this screen too would be one column
        // written by two forms, which is what one-PATCH-one-group forbids.
        bio: full.bio,
        settings: full.settings,
        clientTypes: full.clientTypes,
        workTypes: full.workTypes,
        tradingName: full.tradingName,
        website: full.website,
        languages: full.languages,
        trainedInstitutionIds: full.trainedInstitutionIds,
        currentInstitutionIds: full.currentInstitutionIds,
      });
      flash();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save.");
    } finally {
      setSaving(false);
    }
  };

  // The listing is `person.listing`; a role that may not read it (the Events
  // and Emails admins) is sent back to the record rather than shown a listing
  // of blanks.
  if (!memberFieldVisible(me.roles, "bio")) return <Navigate to={`/people/${id}`} replace />;

  if (!full) {
    return (
      <section className="px-7 py-7">
        {error ? (
          <p role="alert" className="text-ui-sm text-danger">
            {error}
          </p>
        ) : (
          <div className="text-ui-sm text-foreground-subtle">Loading…</div>
        )}
      </section>
    );
  }

  const completeness = profileCompleteness({
    hasPhoto: full.hasPhoto,
    bio: full.bio,
    accreditation: full.accreditation,
    town: full.town,
    tradingName: full.tradingName,
    website: full.website,
    languages: full.languages,
    clientTypes: full.clientTypes,
  });
  // The scorer names its items to the member; this page speaks about them.
  const staffLabels: Record<string, string> = { bio: STAFF_LISTING_FIELD_LABELS.about, clientTypes: STAFF_LISTING_FIELD_LABELS.clientTypes };

  return (
    <>
      {/* 🛑 WHOSE LISTING THIS IS, IN THE RECORD'S OWN IDENTITY TREATMENT:
          avatar, then name as h1, then the sections, exactly as the record
          next door is built, so arriving here reads as going deeper into one
          person's record rather than landing on a form. The screen names
          itself in the region head below.

          The avatar is NOT a control here — the photo is added and replaced on
          the record, beside the fields it feeds, and a second upload point is a
          second thing to keep in step. */}
      <section className="border-b border-border px-7 py-5">
        <Link to={`/people/${id}`} className="text-ui-sm text-foreground-subtle no-underline hover:text-primary">
          ← Back to the record
        </Link>
        <div className="mt-3 flex items-center gap-4">
          {full.hasPhoto ? (
            <img
              src={`/api/members/${id}/photo`}
              alt=""
              className="h-16 w-16 shrink-0 rounded-full object-cover"
            />
          ) : (
            <div
              aria-hidden="true"
              className="flex h-16 w-16 shrink-0 select-none items-center justify-center rounded-full font-serif text-ui-page font-semibold"
              style={{ background: avatarColors(full.id).bg, color: avatarColors(full.id).fg }}
            >
              {initialsFromName(full.name)}
            </div>
          )}
          <div className="min-w-0">
            <h1 className="font-serif text-ui-page font-semibold">{full.name}</h1>
            {/* The listed state, in the SAME tag the record's Find a therapist
                tab shows it in — one fact, drawn one way, on both screens.
                Whether they are listed is decided on the record and not here;
                this says which it is, because it decides whether anything on
                this page is public. */}
            <div className="mt-1.5 flex flex-wrap items-center gap-2.5 text-ui-xs">
              <span className={`tag ${full.directoryOptIn ? "tag-good" : ""}`}>
                {full.directoryOptIn ? "Listed" : "Not listed"}
              </span>
              {/* 🛑 THE PUBLIC PAGE IS THE PREVIEW, AND ONLY WHEN THERE IS ONE: an
                  unlisted member has nothing to preview. The link renders on the
                  same condition the public route serves under —
                  `getDirectoryProfile` 404s on an unknown slug or an opted-out
                  member — rather than on a control that leads to a 404. */}
              {full.directoryOptIn && full.slug && (
                <a
                  href={`/find-a-therapist/${full.slug}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-primary no-underline hover:underline"
                >
                  View public listing ↗
                </a>
              )}
              {/* Names the SWITCH, because that is the fact the reader cannot see
                  from this page: everything typed here is invisible until someone
                  lists them, and listing is decided back on the record. */}
              {!full.directoryOptIn && (
                <span className="text-foreground-subtle">Nothing here is public until they are listed.</span>
              )}
            </div>
          </div>
        </div>
        {error && (
          <p role="alert" className="mt-2 text-ui-xs text-danger">
            {error}
          </p>
        )}
      </section>

      <section className="px-7 py-6">
        {/* The screen's own name, now that the person has the h1. The
            completeness score rides here rather than beside the name: it scores
            the LISTING, and next to a person it reads as scoring the person. */}
        <RecRegion
          title="Find a therapist listing"
          action={
            full.directoryOptIn ? (
              <span
                className={`tag ${completeness.score === 100 ? "tag-good" : completeness.score < 60 ? "tag-warn" : ""}`}
                title={completeness.missing.length ? `Missing: ${completeness.missing.map((m) => staffLabels[m.key] ?? m.label).join(", ")}` : "All listing fields complete"}
              >
                {completeness.score}% complete
              </span>
            ) : undefined
          }
        />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <ListingFields value={full} onChange={setField} checks={full.websiteChecks} />
        </div>
      </section>

      {/* Above the save, not below it: a section under a "Save listing" button
          reads as something that button forgot to cover. It is also where an
          address gets added, which is what listing someone requires. */}
      {can(me.roles, "person.listing", "read") && id && (
        <MemberWorkLocations memberId={id} canWrite={editsListing} asksAccess={seesInPerson(full.settings)} />
      )}

      {editsListing && (
        <section className="flex items-center gap-3 px-7 py-6">
          <SaveButton saving={saving} saved={saved} onClick={save}>
            Save listing
          </SaveButton>
          <Link to={`/people/${id}`} className="btn btn-ghost px-4 py-2 text-ui-sm no-underline">
            Done
          </Link>
        </section>
      )}
    </>
  );
}
