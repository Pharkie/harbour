import { useState } from "react";
import { OFFERED_STAFF_ROLES, STAFF_ROLES, type StaffRole } from "../../lib/capabilities";
import { ROLE_LABEL } from "../data";
import { lbl } from "../field-styles";

/**
 * One tick per staff role, in STAFF_ROLES order: a person's access is the sum
 * of the roles they hold (docs/staff-permissions.md, decision 6). The record's
 * "Harbour access" dialog and "Add a person" draw the same set.
 *
 * "Member" is not a tick: it is no access at all, which is nothing ticked.
 *
 * 🛑 THESE GRANT STAFF ACCESS, so the CALLER keeps them behind the superadmin
 * gate, and the service refuses a grant from anybody else
 * (`setMemberRoles`, `createMember`).
 */
export function StaffRoleTicks({
  legend,
  value,
  onChange,
  disabled = false,
  className = "",
  listClassName = "flex flex-col gap-1.5",
}: {
  legend: string;
  value: readonly StaffRole[];
  onChange: (next: StaffRole[]) => void;
  disabled?: boolean;
  className?: string;
  /** How the ticks lay out: one column in a dialog, more on a wide form. */
  listClassName?: string;
}) {
  // A role not offered here (lib/modules.ts) that the person held when the
  // ticks opened stays drawn, so unticking it can be undone before the save.
  const [held] = useState(value);
  const toggle = (r: StaffRole) => onChange(value.includes(r) ? value.filter((x) => x !== r) : STAFF_ROLES.filter((x) => x === r || value.includes(x)));
  return (
    <fieldset className={`border-0 p-0 ${className}`}>
      <legend className={`${lbl} mb-1.5`}>{legend}</legend>
      <div className={listClassName}>
        {STAFF_ROLES.filter((r) => OFFERED_STAFF_ROLES.includes(r) || held.includes(r) || value.includes(r)).map((r) => (
          <label key={r} className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={value.includes(r)} disabled={disabled} onChange={() => toggle(r)} />
            {ROLE_LABEL[r]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
