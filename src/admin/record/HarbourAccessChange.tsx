import { useRef, useState } from "react";

import type { StaffRole } from "../../lib/capabilities";
import { Dialog } from "../Dialog";
import { StaffRoleTicks } from "./StaffRoleTicks";

/**
 * The act beside the Harbour access FIELD (§137, §142).
 *
 * A person may hold several staff roles, and their access is the sum of them
 * (docs/staff-permissions.md, decision 6), so this is a set of ticks, one per
 * role, in STAFF_ROLES order (`StaffRoleTicks`, which Add a person draws too).
 *
 * 🛑 "MEMBER" IS NOT AN ACCESS LEVEL, so it is not offered. Harbour is the
 * admin backend; a member editing their own record does that on the public
 * site. Taking access away is its own act ("Remove access…"), not unticking
 * everything, and granting it pre-ticks nothing: the dialog asks "which
 * access?" and does not answer it.
 *
 * It is the shared Dialog, which also brings focus-return (#227).
 *
 * 🛑 THIS GRANTS STAFF ACCESS, so the CALLER must keep it behind the superadmin
 * gate. There is no gate in here: a component that looks self-contained is
 * exactly how one gets dropped somewhere unguarded.
 */
export function HarbourAccessChange({
  roles,
  busy,
  onChange,
}: {
  roles: readonly StaffRole[];
  busy: boolean;
  onChange: (roles: StaffRole[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [next, setNext] = useState<StaffRole[]>([]);
  const openerRef = useRef<HTMLButtonElement>(null);
  const hasAccess = roles.length > 0;
  const unchanged = next.length === roles.length && next.every((r) => roles.includes(r));

  const close = () => setOpen(false);

  return (
    <>
      <button
        type="button"
        ref={openerRef}
        className="btn btn-ghost btn-sm"
        onClick={() => {
          setNext([...roles]);
          setOpen(true);
        }}
      >
        {hasAccess ? "Change…" : "Give access…"}
      </button>
      <Dialog
        open={open}
        onClose={close}
        size="confirm"
        title="Harbour access"
        returnFocusRef={openerRef}
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || next.length === 0 || unchanged}
              onClick={() => {
                onChange(next);
                close();
              }}
            >
              {busy ? "Saving…" : hasAccess ? "Change access" : "Give access"}
            </button>
            {hasAccess && (
              <button
                type="button"
                className="btn btn-ghost text-danger"
                disabled={busy}
                onClick={() => {
                  onChange([]);
                  close();
                }}
              >
                Remove access…
              </button>
            )}
            <button type="button" className="btn btn-ghost" onClick={close}>
              {hasAccess ? "Leave it as it is" : "Don’t give access"}
            </button>
          </>
        }
      >
        <StaffRoleTicks legend="Roles" value={next} onChange={setNext} disabled={busy} />
      </Dialog>
    </>
  );
}
