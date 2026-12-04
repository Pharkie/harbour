import { useEffect, useRef, useState, type ReactNode } from "react";

// Consistent save affordance across the admin: the primary button briefly turns
// green and reads "Saved ✓" after a successful save, then reverts — unmissable
// feedback at the point of action (pairs with the <Status> live region for
// screen-reader announcement + error text). Use the hook to drive `saved`:
//
//   const { saved, flash } = useSaveFlash();
//   const save = async () => { …; if (ok) { setMsg("Saved."); flash(); } };
//   <SaveButton saving={saving} saved={saved} onClick={save}>Save event</SaveButton>

export function useSaveFlash(ms = 2500): { saved: boolean; flash: () => void } {
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const flash = () => {
    setSaved(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaved(false), ms);
  };
  return { saved, flash };
}

export function SaveButton({
  saving,
  saved,
  onClick,
  disabled = false,
  className = "px-4 py-2 text-ui-sm",
  savingLabel = "Saving…",
  variant = "primary",
  children,
}: {
  saving: boolean;
  saved: boolean;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  savingLabel?: string;
  /** "ghost" on a screen where something ELSE is the primary action — a page
   *  editor's Publish, say. One primary button per screen, or neither of them
   *  says which one changes anything. Defaults to primary, so every existing
   *  caller is unaffected. */
  variant?: "primary" | "ghost";
  children: ReactNode; // the idle label, e.g. "Save event"
}) {
  return (
    <button
      type="button"
      disabled={saving || disabled}
      onClick={onClick}
      className={`btn transition-colors ${saved ? "bg-good text-onfill" : variant === "ghost" ? "btn-ghost" : "btn-primary"} ${className}`}
    >
      {saving ? savingLabel : saved ? "Saved ✓" : children}
    </button>
  );
}
