import type { ReactNode } from "react";

/**
 * THE REMOVABLE CHIP (ds/components.html): a value chosen outside the rail, a
 * person in a pill box, a period, a type-ahead's pick. The look is `.chip` in
 * src/styles/global.css; this keeps the × the same everywhere. Leave out
 * `onRemove` for a chip that only states the value.
 */
export function Chip({
  children,
  onRemove,
  removeLabel,
  className = "",
}: {
  children: ReactNode;
  onRemove?: () => void;
  /** The ×'s accessible name, and its tooltip. */
  removeLabel?: string;
  className?: string;
}) {
  return (
    <span className={`chip ${className}`}>
      {children}
      {onRemove && (
        <button type="button" className="chip-x" onClick={onRemove} aria-label={removeLabel} title={removeLabel}>
          ×
        </button>
      )}
    </span>
  );
}
