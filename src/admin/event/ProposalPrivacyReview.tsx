import { useRef, useState } from "react";

import type { PersonHit } from "../../lib/people-lookup";
import { PRIVACY_CASE_PATTERN } from "../../lib/proposal-review";
import { Chip } from "../Chip";
import { inputCls, lbl } from "../field-styles";
import { PersonPicker } from "../PersonPicker";
import { RecRegion } from "../record/parts";

type PrivacyResolution = {
  memberId: string;
  name: string;
  email: string;
  reference: string;
  verified: true;
};

export function ProposalPrivacyReview({
  busy,
  onResolve,
}: {
  busy: boolean;
  onResolve: (body: PrivacyResolution) => Promise<void>;
}) {
  const [person, setPerson] = useState<PersonHit | null>(null);
  const [focusPicker, setFocusPicker] = useState(false);
  const [reference, setReference] = useState("");
  const [verified, setVerified] = useState(false);
  const referenceRef = useRef<HTMLInputElement>(null);

  return (
    <section className="mt-6">
      <RecRegion title="Resolve privacy hold" />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!person || !verified || busy) return;
          void onResolve({ memberId: person.id, name: person.name, email: person.email, reference, verified: true });
        }}
      >
        <fieldset disabled={busy} className="flex max-w-xl flex-col items-start gap-3">
          <p className="text-ui-sm text-foreground-muted">
            Link this guest proposal to a record for personal data export and erasure only. A current email match is insufficient.
          </p>
          <div className="w-full">
            <span className={lbl}>Person record</span>
            <div className="mt-1.5">
              {person ? (
                <Chip
                  className="max-w-full"
                  onRemove={() => {
                    setFocusPicker(true);
                    setPerson(null);
                    setVerified(false);
                  }}
                  removeLabel="Clear person record"
                >
                  <span className="min-w-0 break-words">
                    <span className="font-medium">{person.name}</span>
                    <span className="ml-1.5 text-ui-xs text-foreground-muted">{person.email}</span>
                  </span>
                </Chip>
              ) : (
                <PersonPicker
                  onPick={(picked) => {
                    setPerson(picked);
                    referenceRef.current?.focus();
                  }}
                  focusOnMount={focusPicker}
                  ariaLabel="Person record"
                  placeholder="Name or email"
                  inputClassName={`${inputCls} w-full`}
                />
              )}
            </div>
          </div>
          <label className={lbl}>
            Office case reference · 1 to 12 digits
            <input
              ref={referenceRef}
              className={`${inputCls} mt-1.5 block w-full`}
              inputMode="numeric"
              autoComplete="off"
              pattern={PRIVACY_CASE_PATTERN}
              title="Enter the case reference, starting with a digit from 1 to 9."
              required
              value={reference}
              onChange={(event) => setReference(event.target.value)}
            />
          </label>
          <label className="flex min-h-11 items-start gap-2 text-ui-sm pointer-fine:min-h-0">
            <input type="checkbox" className="mt-0.5" required disabled={!person} checked={verified} onChange={(event) => setVerified(event.target.checked)} />
            I verified who submitted this proposal using independent evidence from the time it was sent.
          </label>
          <button type="submit" className="btn btn-primary" disabled={!person || busy}>
            {busy ? "Resolving…" : "Resolve privacy hold"}
          </button>
        </fieldset>
      </form>
    </section>
  );
}
