import { useEffect, useState } from "react";

import { LANGUAGES, STAFF_LISTING_FIELD_LABELS, CLIENT_TYPE_OPTIONS, WORK_TYPE_OPTIONS } from "./data";
import { CappedChecks } from "./CappedChecks";
import { RegistersFields } from "./RegistersFields";
import type { MembershipEntry, RegisteredEntry } from "../lib/member-options";
import { PracticeModeField } from "../components/PracticeModeField";
import { inputCls, lbl } from "./field-styles";
import { LoadError, useLoad } from "./useLoad";
import { websiteList } from "../lib/membertext";
import { websiteCheckLineFor, type WebsiteCheckView } from "../lib/website-check";

// What the PUBLIC sees. Everything here appears on the member's directory
// listing, and nothing here is private: contact details and membership are
// components of their own, so a listing page never asks for a phone number.

export type ListingValue = {
  registeredWith: RegisteredEntry[];
  memberOf: MembershipEntry[];
  /** Read only here: UKCP through the organisation, set on the record. */
  ukcpRegistered: boolean;
  /** Town/city of the home address — for a UK member it comes from the postcode. */
  town: string;
  settings: string[];
  clientTypes: string[];
  workTypes: string[];
  bio: string;
  tradingName: string;
  website: string;
  languages: string;
  trainedInstitutionIds: string[];
  currentInstitutionIds: string[];
};

type Institution = { id: string; name: string };

/**
 * What the monthly link-check found, under the field it is about.
 *
 * One line per address, and the URL is named only when there is more than one —
 * with a single website (which is nearly everybody) the line has nothing to
 * disambiguate and "Checked 14 Jul 2026 · OK" is the whole fact.
 *
 * A failure is red because it is the one state anybody needs to act on; an OK
 * is subtle, because a working link is not news. Nothing renders at all before
 * the first run has reached this member — an empty state here would be a line
 * saying we have not looked yet, which is not a fact about the member.
 */
function WebsiteCheckLines({ checks, website }: { checks: WebsiteCheckView[]; website: string }) {
  // 🛑 IN THE ORDER THE FIELD LISTS THEM, not the order they were stored. The
  // rows come back sorted by URL, so a red line for the second address could
  // otherwise print FIRST, above a box listing them the other way round.
  // Ordering by the field is the whole job of these lines.
  const order = websiteList(website);
  const shown = order.map((url) => checks.find((c) => c.url === url)).filter((c): c is WebsiteCheckView => c != null);
  if (shown.length === 0) return null;
  return (
    <div className="mt-1.5 flex flex-col gap-0.5">
      {shown.map((c) => (
        <span key={c.url} className={`text-ui-xs ${c.outcome === "broken" ? "text-danger" : "text-foreground-subtle"}`}>
          {shown.length > 1 && <span className="text-foreground-subtle">{c.url} — </span>}
          {websiteCheckLineFor(c)}
        </span>
      ))}
    </div>
  );
}

export function ListingFields({ value, onChange, checks = [] }: { value: ListingValue; onChange: (patch: Partial<ListingValue>) => void; checks?: WebsiteCheckView[] }) {
  const toggle = (key: "settings" | "clientTypes" | "workTypes", s: string) =>
    onChange({ [key]: value[key].includes(s) ? value[key].filter((x) => x !== s) : [...value[key], s] });

  // Institution pickers (Trained at / Currently at) — options from the managed
  // list, plus any already-linked-but-now-inactive institution so it still shows.
  // 🛑 EMPTY HAS ITS OWN SENTENCE HERE — "No institutions yet. Add them under
  // People → Institutions." — so a failed load must not read as empty: `useLoad` tells the
  // two apart. `?all=1`: staff see inactive too, so linked-but-retired stays
  // visible.
  const { data, error } = useLoad<{ institutions?: Institution[] }>("the institutions", "/api/institutions?all=1");
  const institutions = data?.institutions ?? [];
  const toggleId = (ids: string[], id: string) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]);

  // Languages: the stored string is a comma list. Split into ticked canonical
  // options + an "other" free-text tail; the "other" lives in local state so
  // typing isn't fought by the controlled value.
  const langTokens = value.languages.split(",").map((s) => s.trim()).filter(Boolean);
  const tickedLangs = LANGUAGES.filter((l) => langTokens.includes(l));
  const derivedOther = langTokens.filter((l) => !LANGUAGES.includes(l));
  const [otherLang, setOtherLang] = useState(derivedOther.join(", "));
  useEffect(() => {
    // Resync only when the stored "other" tokens change externally (member switch),
    // not on our own keystrokes (which would jump the cursor).
    const cur = otherLang.split(",").map((s) => s.trim()).filter(Boolean).join("|");
    if (cur !== derivedOther.join("|")) setOtherLang(derivedOther.join(", "));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.languages]);
  const writeLanguages = (ticked: string[], other: string) =>
    onChange({ languages: [...ticked, ...other.split(",").map((s) => s.trim()).filter(Boolean)].join(", ") });
  const toggleLang = (l: string) =>
    writeLanguages(tickedLangs.includes(l) ? tickedLangs.filter((x) => x !== l) : [...tickedLangs, l], otherLang);

  return (
    <>
      <RegistersFields registeredWith={value.registeredWith} memberOf={value.memberOf} ukcpRegistered={value.ukcpRegistered} onChange={onChange} />
      {/* 🛑 THE SAME COMPONENT AS THE WIZARD'S LISTING STEP AND THE ACCOUNT
          PAGE'S, not a third rendering of the same rule (the shapes it has
          had are listed above `PRACTICE_MODES` in lib/member-options.ts). One
          required answer, so nobody is saved seeing nobody in person and
          nobody online, invisible to every filter on Find a therapist.
          `controlled`, because it holds the record in memory and saves it as
          one object. */}
      <div className="sm:col-span-2">
        <span className={lbl}>Where they see clients</span>
        <div className="mt-1.5">
          <PracticeModeField settings={value.settings} voice="staff" save={{ kind: "controlled", onChange: (settings) => onChange({ settings }) }} />
        </div>
      </div>
      {(
        [
          [STAFF_LISTING_FIELD_LABELS.clientTypes, "clientTypes", CLIENT_TYPE_OPTIONS],
          [STAFF_LISTING_FIELD_LABELS.services, "workTypes", WORK_TYPE_OPTIONS],
        ] as const
      ).map(([label, key, opts]) => (
        <div key={key} className="sm:col-span-2">
          <span className={lbl}>{label}</span>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0 pointer-fine:gap-y-3">
            {opts.map((s) => (
              <label key={s} className="flex min-h-11 items-center gap-1.5 text-ui-sm pointer-fine:min-h-0">
                <input type="checkbox" checked={value[key].includes(s)} onChange={() => toggle(key, s)} /> {s}
              </label>
            ))}
          </div>
        </div>
      ))}
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>Practice name</span>
        <input className={inputCls} value={value.tradingName} onChange={(e) => onChange({ tradingName: e.target.value })} />
      </label>
      <div className="sm:col-span-2">
        <span className={lbl}>Languages</span>
        <CappedChecks options={LANGUAGES} isChecked={(l) => tickedLangs.includes(l)} onToggle={toggleLang} />
        <input
          className={`${inputCls} mt-2 w-full`}
          placeholder="Other languages (e.g. Galician, BSL)"
          value={otherLang}
          onChange={(e) => { setOtherLang(e.target.value); writeLanguages(tickedLangs, e.target.value); }}
        />
      </div>
      <div className="grid grid-cols-1 gap-4 sm:col-span-2 sm:grid-cols-2">
        <div>
          <span className={lbl}>Trained at</span>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0 pointer-fine:gap-y-1.5">
            {institutions.map((i) => (
              <label key={i.id} className="flex min-h-11 items-center gap-1.5 text-ui-sm pointer-fine:min-h-0">
                <input type="checkbox" checked={value.trainedInstitutionIds.includes(i.id)} onChange={() => onChange({ trainedInstitutionIds: toggleId(value.trainedInstitutionIds, i.id) })} /> {i.name}
              </label>
            ))}
            {error ? <LoadError message={error} /> : institutions.length === 0 && <span className="text-ui-xs text-foreground-subtle">No institutions yet. Add them under People → Institutions.</span>}
          </div>
        </div>
        <div>
          <span className={lbl}>Currently at</span>
          <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0 pointer-fine:gap-y-1.5">
            {institutions.map((i) => (
              <label key={i.id} className="flex min-h-11 items-center gap-1.5 text-ui-sm pointer-fine:min-h-0">
                <input type="checkbox" checked={value.currentInstitutionIds.includes(i.id)} onChange={() => onChange({ currentInstitutionIds: toggleId(value.currentInstitutionIds, i.id) })} /> {i.name}
              </label>
            ))}
          </div>
        </div>
      </div>
      <div className="sm:col-span-2">
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Websites (one per line, up to 3)</span>
          <textarea className={`${inputCls} min-h-[64px]`} value={value.website} onChange={(e) => onChange({ website: e.target.value })} />
        </label>
        <WebsiteCheckLines checks={checks} website={value.website} />
      </div>
      <label className="flex flex-col gap-1.5 sm:col-span-2">
        <span className={lbl}>{STAFF_LISTING_FIELD_LABELS.about}</span>
        <textarea className={`${inputCls} min-h-[80px]`} value={value.bio} onChange={(e) => onChange({ bio: e.target.value })} />
      </label>
    </>
  );
}
