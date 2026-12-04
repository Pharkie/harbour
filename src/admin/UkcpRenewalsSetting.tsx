import { useEffect, useState } from "react";

import type { PersonHit } from "../lib/people-lookup";
import { UKCP_RENEWALS_MODE_LABEL, UKCP_RENEWALS_MODES, type UkcpRenewalsMode } from "../lib/ukcp-renewals";
import { Chip } from "./Chip";
import { lbl, pillBoxCls } from "./field-styles";
import { PersonPicker, peopleByIds } from "./PersonPicker";
import { ChoiceField } from "./settingsFields";
import { LoadError, loadMessage } from "./useLoad";

// The UKCP renewals switch on Settings (lib/ukcp-renewals.ts): On, Testers
// only or Off, and with Testers only, who the testers are, picked with the one
// person picker. Saved with the rest of the screen.

export function UkcpRenewalsSetting({
  mode,
  testers,
  onChange,
}: {
  mode: UkcpRenewalsMode;
  testers: string[];
  onChange: (next: { mode: UkcpRenewalsMode; testers: string[] }) => void;
}) {
  // The testers' names and addresses, for the pills: looked up once by id,
  // then added to as people are picked.
  const [people, setPeople] = useState<Record<string, PersonHit>>({});
  const [error, setError] = useState<string | null>(null);
  const missing = testers.filter((id) => !people[id]);
  const missingKey = missing.join(",");

  useEffect(() => {
    if (!missingKey) return;
    let live = true;
    peopleByIds(missingKey.split(","))
      .then((found) => live && setPeople((prev) => ({ ...prev, ...Object.fromEntries(found.map((p) => [p.id, p])) })))
      .catch((e: unknown) => live && setError(loadMessage(e)));
    return () => {
      live = false;
    };
  }, [missingKey]);

  return (
    <div className="flex flex-col gap-5">
      <ChoiceField
        label="Status"
        name="ukcp-renewals"
        value={mode}
        options={UKCP_RENEWALS_MODES.map((m) => ({ value: m, label: UKCP_RENEWALS_MODE_LABEL[m] }))}
        onChange={(m) => onChange({ mode: m, testers })}
      />
      {mode === "testers" && (
        <div>
          <span className={lbl}>Testers</span>
          <div className={`${pillBoxCls} mt-1.5`}>
            {testers.map((id) => (
              <Chip key={id} onRemove={() => onChange({ mode, testers: testers.filter((t) => t !== id) })} removeLabel={`Remove ${people[id]?.name ?? "this tester"}`}>
                {people[id]?.name ?? "…"}
              </Chip>
            ))}
            <PersonPicker
              exclude={(p) => testers.includes(p.id)}
              onPick={(p) => {
                setPeople((prev) => ({ ...prev, [p.id]: p }));
                onChange({ mode, testers: testers.includes(p.id) ? testers : [...testers, p.id] });
              }}
              clearOnPick
              ariaLabel="Add a tester"
              placeholder="+ Add a tester…"
              inputClassName="w-full bg-transparent px-1 py-1 text-ui-xs text-foreground placeholder:text-foreground-subtle focus:outline-none min-h-11 pointer-fine:min-h-auto"
            />
          </div>
          <LoadError message={error} className="mt-1 text-ui-xs text-danger" />
        </div>
      )}
    </div>
  );
}
