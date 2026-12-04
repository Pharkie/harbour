import type { ReactNode } from "react";

// A polite live region for transient action feedback ("Saved.", "Uploading…",
// DOI status), so a screen reader announces it. Renders nothing when empty, so
// it adds no layout gap.
export function Status({ message, className = "" }: { message: ReactNode; className?: string }) {
  if (!message) return null;
  return (
    <span role="status" aria-live="polite" className={className}>
      {message}
    </span>
  );
}
