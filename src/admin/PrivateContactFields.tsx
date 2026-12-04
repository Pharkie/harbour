import { useId } from "react";

import { COUNTRIES } from "../lib/countries";
// 🛑 THE SHARED PLACEHOLDER, NOT A COPY: the office and the member are prompted
// for the same column in the same words.
import { ACCESS_NEEDS_PLACEHOLDER } from "../lib/member-options";
import { PostcodeInput } from "./PostcodeInput";
import { inputCls, lbl } from "./field-styles";

// The member's own contact details. NOT the directory listing — none of this is
// published, with one qualified exception the postcode field states for itself.
//
// The postcode sits here because it is part of the home address, alongside the
// street and the town. What the directory publishes from it is the DISTRICT, and
// only when the member has published their home address as a practice location.
// Calling the whole field "private" would contradict that; calling it public
// would be worse.

export type PrivateContactValue = {
  /** ONE field (§75). Never split for display — see lib/member-name.ts.
   *  Optional because "Add a person" renders its own Name beside the email,
   *  where identity belongs on a create form; it passes `identity={false}`. */
  name?: string;
  /** Only where a form requires it: Gift Aid, HMRC, UKCP. "" is normal. */
  legalName?: string;
  /** 🛑 STAFF CAN CORRECT IT, BUT THE MEMBER IS THE SOURCE (§67). It is asked
   *  for on their account; this is the same correction any contact field gets,
   *  not the office deciding it on their behalf. Nothing here ever guesses. */
  pronouns?: string;
  /** Private free text the office acts on when writing (§82). */
  accessNeeds?: string;
  phone: string;
  workEmail: string;
  address: string;
  addressLine2: string;
  postcode: string;
  town: string;
  country: string;
};

export function PrivateContactFields({
  value,
  onChange,
  onPostcodeResolved,
  identity = false,
}: {
  value: PrivateContactValue;
  onChange: (patch: Partial<PrivateContactValue>) => void;
  /** Render the identity fields — name, legal name, pronouns, access needs.
   *  The member RECORD wants them (staff correct them like any contact field);
   *  "Add a person" does not, because it asks for the name beside the email and
   *  the rest are things the member supplies on their own account (§67). */
  identity?: boolean;
  /** Fires when a full postcode resolves, so the caller can offer the town. */
  onPostcodeResolved?: (town: string | null) => void;
}) {
  const postcodeId = useId();
  const countryListId = useId();
  return (
    <>
      {/* Name is ONE field. First name / Last name assumed a shape of person:
          it fails mononyms, family-name-first orders, multiple family names, and
          anyone whose everyday name is not their legal one (§75). */}
      {identity && (
        <>
          <label className="flex flex-col gap-1.5 sm:col-span-2">
            <span className={lbl}>Name</span>
            <input className={inputCls} value={value.name ?? ""} onChange={(e) => onChange({ name: e.target.value })} />
          </label>
          {/* Always editable even though the record only DISPLAYS it when it
              differs: staff correcting a Gift Aid name need to be able to SET
              one, and a field that appears only once it has a value cannot be
              filled in the first place. */}
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Legal name</span>
            <input className={inputCls} value={value.legalName ?? ""} onChange={(e) => onChange({ legalName: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Pronouns</span>
            <input className={inputCls} value={value.pronouns ?? ""} onChange={(e) => onChange({ pronouns: e.target.value })} />
          </label>
          <label className="flex flex-col gap-1.5 sm:col-span-2">
            <span className={lbl}>Access and communication needs</span>
            <textarea
              className={`${inputCls} min-h-16`}
              value={value.accessNeeds ?? ""}
              onChange={(e) => onChange({ accessNeeds: e.target.value })}
              placeholder={ACCESS_NEEDS_PLACEHOLDER}
            />
          </label>
        </>
      )}
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>Phone</span>
        <input className={inputCls} value={value.phone} onChange={(e) => onChange({ phone: e.target.value })} />
      </label>
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>Practice email</span>
        <input className={inputCls} value={value.workEmail} onChange={(e) => onChange({ workEmail: e.target.value })} />
      </label>
      {/* Postcode, then town, then street — the same order as a practice location,
          because it is the same job: say where, most identifying part first, and
          let the postcode fill the town in. */}
      <label className="flex flex-col gap-1.5" htmlFor={postcodeId}>
        <span className={lbl}>Postcode</span>
        <PostcodeInput
          id={postcodeId}
          className={inputCls}
          value={value.postcode}
          onChange={(postcode) => onChange({ postcode })}
          onResolved={onPostcodeResolved ? (d) => onPostcodeResolved(d.town) : undefined}
        />
        {/* No note under the field, and no "(UK)" in the label, as on the
            member's own pages. Find a therapist publishes the district only, and only
            when the member is listed AND placed by this address; that rule
            lives in services/directory.ts, not on this box. */}
      </label>
      {/* Town is part of the home address, so it is edited here and not on the
          directory listing: editing one column from two screens is what the
          one-PATCH-one-group rule exists to prevent. */}
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>Town or city</span>
        <input className={inputCls} value={value.town} onChange={(e) => onChange({ town: e.target.value })} />
      </label>
      <label className="flex flex-col gap-1.5 sm:col-span-2">
        <span className={lbl}>Street address</span>
        <input className={inputCls} value={value.address} onChange={(e) => onChange({ address: e.target.value })} />
      </label>
      {/* Line two, unlabelled: the same field continued. */}
      <label className="flex flex-col gap-1.5 sm:col-span-2">
        <span className="sr-only">Address line 2</span>
        <input
          className={inputCls}
          placeholder="Flat, suite, building"
          value={value.addressLine2}
          onChange={(e) => onChange({ addressLine2: e.target.value })}
        />
      </label>
      {/* Country is part of the address, not decoration. With no UK postcode it
          is what places the member at all: the town is geocoded as
          "<town>, <country>", and "Athens" alone lands in the wrong one. */}
      <label className="flex flex-col gap-1.5">
        <span className={lbl}>Country</span>
        <input className={inputCls} list={countryListId} value={value.country} onChange={(e) => onChange({ country: e.target.value })} />
        <datalist id={countryListId}>
          {COUNTRIES.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </label>
    </>
  );
}
