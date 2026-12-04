import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { holdsRole, type StaffRole } from "../lib/capabilities";

import { commonestJoinableTier, type Me } from "./data";
import { ListLayout } from "./ListLayout";
import { usePeopleRail } from "./SectionRails";
import { inputCls, lbl } from "./field-styles";
import { MembershipFields, type MembershipValue } from "./MembershipFields";
import { PrivateContactFields, type PrivateContactValue } from "./PrivateContactFields";
import { StaffRoleTicks } from "./record/StaffRoleTicks";
import { useTiers } from "./useTiers";

// Full-page "Add a person": name, email, and what they are to the Society.
//
// There is ONE members table; a member and anybody else differ by whether a
// membership row exists. So this screen asks exactly that, in one select:
// "Member of the Society" or "Not a member", with no paragraph explaining the
// two (the standfirst copy-style.md bans by name). The distinction lives in the
// option labels, which is where design puts it too: "the checkbox label is the
// whole explanation; nothing is written underneath it" (07 Design system
// §minority distinctions).
//
// 🛑 NO KIND OF NON-MEMBER IS ASKED FOR: what kind of person somebody is comes
// from their real records (People's Spoke at, Donated, On the committee and
// Newsletter subscriber facets). Anything else is a staff note on the record.
//
// 🛑 NO DIRECTORY LISTING. `NewMemberInput` has no `tradingName`, `website`,
// `languages` or institutions, so a control for one here would discard what
// was typed in silence. The member fills the listing in themselves at
// /welcome, and staff correct it on the record's own Find a therapist listing
// page (MemberListing.tsx renders the full ListingFields).
//
// What is left is what creation alone decides: who they are, what they are,
// and, for a member, what they pay for. Whether they are listed is theirs:
// only the member opts in to Find a therapist.

// The two the create cannot do without, and the same two `createMember`
// enforces server-side — checked per field in `submit` so the form can say
// WHICH one is missing, rather than as one combined boolean that could only
// disable the button. ONE name (§75): with a single box the test is that it is
// not empty.
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

// The select's two values. A non-member is simply a person with no membership.
const MEMBER_KIND = "member";
const NOT_MEMBER_KIND = "not_member";

type PersonDraft = { name: string; email: string; roles: StaffRole[] } & PrivateContactValue &
  MembershipValue;

export function NewPerson({ me }: { me: Me }) {
  const navigate = useNavigate();
  const rail = usePeopleRail();
  const kindId = useId();
  const formRef = useRef<HTMLElement>(null);
  const isSuper = holdsRole(me.roles, "superadmin");
  const [kind, setKind] = useState<string>(MEMBER_KIND);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The address block is a disclosure, not a section: most additions are a name
  // and an email, and the office adds the rest on the record when it arrives.
  const [contactOpen, setContactOpen] = useState(false);
  const [person, setPerson] = useState<PersonDraft>({
    // No access unless a superadmin ticks some: nothing ticked is a member.
    name: "", email: "", roles: [],
    town: "",
    phone: "", address: "", addressLine2: "", postcode: "", country: "", workEmail: "",
    ukcpRegistered: false,
    // 🛑 NO DEFAULT SLUG TYPED IN HERE: a literal assumes a tier exists, names
    // it, and goes stale the moment either fact changes. The default is filled
    // in below from the register instead.
    tierSlug: null, storedStatus: "active", renewalDate: "",
  });
  // Only for the default below — the Tier picker is inside `MembershipFields`,
  // which loads the same (module-cached) list and states its own failure.
  const { tiers } = useTiers();
  // THE COMMONEST TIER: the form opens on the tier with the most current
  // members, so the reason is what is written down and the tier is what falls
  // out. `commonestJoinableTier` reads the live member counts the tier list
  // carries (lib/membership-tiers.ts); nothing here knows any tier's name.
  //
  // Applied once and only while the field is untouched, so it can never
  // overwrite a choice the office has made — and left EMPTY when no joinable
  // tier has any current members, because on a register with nothing to count
  // there is no commonest tier to open on.
  const tierDefaulted = useRef(false);
  useEffect(() => {
    if (tierDefaulted.current || tiers.length === 0) return;
    tierDefaulted.current = true;
    const commonest = commonestJoinableTier(tiers);
    if (commonest) setPerson((p) => (p.tierSlug === null ? { ...p, tierSlug: commonest.slug } : p));
  }, [tiers]);

  const isMember = kind === MEMBER_KIND;

  /** Put the cursor in the field that is stopping the create, found by its
   *  accessible name — the same handling "Add an event" gives Title and Starts. */
  const focusField = (label: string) => {
    const el = formRef.current?.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    el?.focus();
  };

  const submit = async () => {
    if (busy) return;
    // 🛑 THE BUTTON IS LIVE AND THE FORM SAYS WHAT IS MISSING (§75, and the
    // create-page pattern "Add an event" uses). A disabled button cannot say
    // which of the two fields it is waiting for: pressing it and being told is
    // how someone finds out, and the mark on the field is how they know before
    // they press.
    if (!person.name.trim()) {
      setError("A person needs a name.");
      focusField("Name");
      return;
    }
    if (!EMAIL_RE.test(person.email.trim())) {
      setError("A valid email address is required.");
      focusField("Email");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // ONE request either way — a person is a person. The membership half is
      // simply absent for a non-member.
      const r = await fetch("/api/members", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: person.name,
          email: person.email,
          phone: person.phone,
          workEmail: person.workEmail,
          address: person.address,
          addressLine2: person.addressLine2,
          postcode: person.postcode,
          town: person.town,
          country: person.country,
          ...(isMember
            ? {
                tierSlug: person.tierSlug,
                status: person.storedStatus,
                renewalDate: person.renewalDate || undefined,
                ukcpRegistered: person.ukcpRegistered,
                roles: person.roles,
              }
            : {}),
        }),
      });
      const d: { id?: string; error?: string } = await r.json();
      if (!r.ok || !d.id) throw new Error(d.error ?? `HTTP ${r.status}`);
      navigate(`/people/${d.id}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t add this person.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <ListLayout tools={rail} toolsFromLg>
      <div className="flex-1">
        <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
          <span className="mono">
            People /{" "}
            <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/")}>← back</button>{" "}
            / <span className="text-foreground">Add a person</span>
          </span>
        </div>

        <section className="border-b border-border px-7 py-6">
          <h1 className="font-serif text-ui-page font-semibold leading-tight">Add a person</h1>
        </section>

        <section className="px-7 py-6" ref={formRef}>
          <div className="grid max-w-[760px] grid-cols-1 gap-4 sm:grid-cols-2">
            {/* ONE field (§75). Two boxes assume a shape of person: mononyms,
                family-name-first orders and multiple family names all fail it,
                and this is the screen that CREATES the record, so the wrong
                shape here is the wrong shape for ever. */}
            <label className="flex flex-col gap-1.5 sm:col-span-2">
              <span className={lbl}>Name<span className="tag tag-req ml-2" aria-hidden="true">Required</span></span>
              <input className={inputCls} aria-label="Name" aria-required value={person.name} onChange={(e) => setPerson((m) => ({ ...m, name: e.target.value }))} />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className={lbl}>Email<span className="tag tag-req ml-2" aria-hidden="true">Required</span></span>
              <input type="email" className={inputCls} aria-label="Email" aria-required value={person.email} onChange={(e) => setPerson((m) => ({ ...m, email: e.target.value }))} />
            </label>
            {/* The whole member/contact question, in one control. */}
            {/* 🛑 The label is BESIDE the select, not wrapped around it. A
                <select> inside its own <label> takes every option's text into its
                accessible name — "Tier — UK member International member Student
                member Life member" is what Tier is called to a screen reader, and
                why no spec can address one of these by its label. Explicit
                htmlFor/id, as the postcode field already does. */}
            <div className="flex flex-col gap-1.5">
              <label className={lbl} htmlFor={kindId}>They are</label>
              <select id={kindId} className={inputCls} value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value={MEMBER_KIND}>Member of the Society</option>
                <option value={NOT_MEMBER_KIND}>Not a member</option>
              </select>
            </div>

            {isMember && (
              <>
                {/* "Manual renewal" is the kicker, not a paragraph below the form:
                    it is the only part that changes what staff do. createMember
                    hard-codes renewalType: "manual", so staff send anyone wanting
                    Stripe auto-renewal to /join. */}
                <div className="sm:col-span-2 border-t border-border pt-4">
                  <span className="kicker">Membership · manual renewal</span>
                </div>
                <MembershipFields value={person} onChange={(p) => setPerson((m) => ({ ...m, ...p }))} />

                {/* Access: the roles, as the record's own Harbour access ticks
                    them, and nothing else. There is deliberately no password
                    field: the new member sets their own from a link, so the
                    office never holds one. */}
                {isSuper && (
                  <StaffRoleTicks
                    legend="Harbour access"
                    value={person.roles}
                    onChange={(roles) => setPerson((m) => ({ ...m, roles }))}
                    className="mb-4 sm:col-span-2"
                    listClassName="grid grid-cols-1 gap-x-4 gap-y-1.5 sm:grid-cols-3"
                  />
                )}
              </>
            )}
          </div>

          {/* Everything the office may not have yet. A supplier gets a phone
              number here as readily as a member gets an address. */}
          <details
            className="mt-6 max-w-[760px] border-t border-border pt-4"
            open={contactOpen}
            onToggle={(e) => setContactOpen(e.currentTarget.open)}
          >
            <summary className="kicker flex min-h-11 cursor-pointer list-none items-center gap-1 marker:content-none pointer-fine:block pointer-fine:min-h-0">
              {contactOpen ? "▾" : "▸"} Address and phone
            </summary>
            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <PrivateContactFields
                value={person}
                onChange={(p) => setPerson((m) => ({ ...m, ...p }))}
                /* A full postcode fills the town, exactly as it does everywhere else. */
                onPostcodeResolved={(town) => setPerson((m) => (m.town.trim() || !town ? m : { ...m, town }))}
              />
            </div>
          </details>

          {error && <div role="alert" className="mt-4 max-w-[760px] text-ui-sm text-danger">{error}</div>}

          <div className="mt-6 flex items-center gap-3">
            <button type="button" className="btn btn-primary px-4 py-2 text-ui-sm" onClick={submit} disabled={busy}>
              {busy ? "Adding…" : "Add person"}
            </button>
            <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => navigate("/")}>Cancel</button>
          </div>
        </section>
      </div>
    </ListLayout>
  );
}
