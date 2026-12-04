// Shared field primitives for the settings pages (central Settings + the
// section-owned settings sub-pages). Keeps every settings form visually identical.

// 🛑 THE FIELD CLASS IS NOT DEFINED HERE: there is one, in field-styles.ts, so
// "the settings field" and "the admin field" cannot drift apart. This
// re-export keeps the settings pages that import from here working.
import { inputCls, lbl } from "./field-styles";
export { inputCls };
export { penniesToPounds, poundsToPennies } from "../lib/format";
import { PoundsInput } from "./PoundsInput";

/**
 * 🛑 THE ONLY LINES ALLOWED UNDER A SETTINGS FIELD. Under a control, nothing
 * (docs/copy-style.md), except an invisible consequence the office cannot see
 * from this screen, as one bare fact. A union of the exact sentences, not
 * `string`, so a new line under a field is a change to this list, which is a
 * copy decision, never a prop value.
 */
export type SettingsConsequence =
  | "Blank: no declaration is collected."
  | "The erase dialog states this number to members as fact.";

function Consequence({ text }: { text?: SettingsConsequence }) {
  return text ? <span className="text-ui-xs leading-[1.45] text-foreground-subtle">{text}</span> : null;
}

export function SettingsField({ label, value, onChange, hint }: { label: string; value: string; onChange: (v: string) => void; hint?: SettingsConsequence }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className={lbl}>{label}</span>
      <input className={inputCls} value={value} onChange={(e) => onChange(e.target.value)} />
      <Consequence text={hint} />
    </label>
  );
}

/**
 * A whole-number field with its unit shown beside it (months, years).
 *
 * Deliberately NOT nullable, unlike PriceField: these back NOT NULL columns that
 * something asserts as fact — the erase dialog interpolates the retention years
 * into a sentence it tells a member. Clearing the box keeps the stored value
 * rather than writing a blank, because there is no honest "not configured"
 * state for a number a dialog states out loud.
 */
export function CountField({ label, value, unit, min = 1, onChange, hint }: { label: string; value: number; unit: string; min?: number; onChange: (n: number) => void; hint?: SettingsConsequence }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className={lbl}>{label}</span>
      <span className="flex items-center gap-2">
        <input
          className={`${inputCls} max-w-[7rem]`}
          inputMode="numeric"
          value={String(value)}
          onChange={(e) => {
            const n = parseInt(e.target.value.replace(/[^0-9]/g, ""), 10);
            if (Number.isFinite(n)) onChange(Math.max(min, n));
          }}
        />
        <span className="text-ui-sm text-foreground-subtle">{unit}</span>
      </span>
      <Consequence text={hint} />
    </label>
  );
}

/**
 * A short closed list, as radios rather than a `<select>`.
 *
 * 🛑 RADIOS BECAUSE THE OPTIONS ARE THE EXPLANATION. A select hides three of
 * four answers behind a click, so the reader has to open it to find out what
 * kind of choice they are being offered — and then the field needs a sentence
 * telling them, which is the sentence docs/copy-style.md exists to delete. Four
 * short options on one line say the whole thing at a glance. A `<select>` is
 * still right for a longer list (the committee ticket scope, Event settings),
 * where four visible radios would become fifteen. If a choice here needs
 * explaining, the option labels are wrong.
 *
 * One native radio group (shared `name`), so arrow keys move between the
 * options and Tab leaves the group — keyboard-first, for free, which a div of
 * buttons would have to reimplement.
 */
export function ChoiceField<T extends string | number>({
  label,
  name,
  value,
  options,
  onChange,
}: {
  label: string;
  /** The radio group's `name`. Unique on the page: it is what makes the four
   *  inputs one group rather than four independent checkboxes. */
  name: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-1.5">
      {/* A `legend`, not a `span`: the group's accessible name has to come from
          the fieldset, or a screen reader announces four radios labelled "Off",
          "10 seconds"… with nothing saying what is being set. */}
      <legend className={lbl}>{label}</legend>
      <span className="flex flex-wrap items-center gap-x-5 gap-y-2">
        {options.map((o) => (
          <label key={String(o.value)} className="flex items-center gap-2 text-ui-sm">
            <input type="radio" name={name} value={String(o.value)} checked={o.value === value} onChange={() => onChange(o.value)} />
            {o.label}
          </label>
        ))}
      </span>
    </fieldset>
  );
}

// A £-denominated price field stored in pence; blank → null ("not configured").
export function PriceField({ label, pennies, onChange, required = false }: { label: string; pennies: number | null; onChange: (pennies: number | null) => void; required?: boolean }) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className={lbl}>
        {label}
        {required && <span className="tag tag-req ml-2" aria-hidden="true">Required</span>}
      </span>
      <PoundsInput className={inputCls} pennies={pennies} placeholder="Not set" aria-required={required || undefined} onPennies={onChange} />
    </label>
  );
}
