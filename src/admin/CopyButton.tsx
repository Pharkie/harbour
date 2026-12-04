import { useEffect, useRef, useState } from "react";

import { Check, Copy } from "./icons";

// Harbour's copy control, the one standard (ds/components.html, "Copy"): a
// ghost button with the copy icon and a label that starts "Copy". Pressed, the
// icon becomes a tick and the label reads "Copied" for two seconds; a polite
// live region says so too, because the clipboard is invisible and a click that
// missed would otherwise look like one that worked. A failure says so in the
// same place: navigator.clipboard is undefined outside a secure context, and
// the write can be refused.
//
// `value` is the text, or a function that fetches it at the moment of copying
// (a password reset link is made on request, never rendered).

export function CopyButton({
  value,
  what,
  label = "Copy",
  className = "",
}: {
  value: string | (() => Promise<string>);
  /** What is copied, for the accessible name: "email address" gives "Copy email address". */
  what: string;
  /** The visible label. "Copy" beside the value it copies; "Copy key" or
   *  "Copy citation" where the value is not beside it. */
  label?: string;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const copy = async () => {
    setError(null);
    try {
      const text = typeof value === "function" ? await value() : value;
      // In an insecure context the whole `clipboard` object is absent, so this
      // has to be optional-chained, not called and caught.
      if (!navigator.clipboard?.writeText) throw new Error("Couldn’t copy. Select it and copy it yourself.");
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch (e) {
      setState("failed");
      setError(e instanceof Error && typeof value === "function" ? e.message : "Couldn’t copy. Select it and copy it yourself.");
    }
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2000);
  };

  const copied = state === "copied";
  return (
    <span className={`inline-flex max-w-full flex-wrap items-center gap-2 ${className}`}>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={copied ? "Copied" : `Copy ${what}`}
        data-copy-button
        className="btn btn-ghost btn-sm inline-flex max-w-full items-center gap-1.5 text-left"
      >
        <span className="shrink-0">{copied ? <Check /> : <Copy />}</span>
        <span>{copied ? "Copied" : label}</span>
      </button>
      {/* Live region, always mounted: an element that appears at the same moment
          its text does is announced unreliably. */}
      <span aria-live="polite" className="text-ui-xs text-foreground-subtle">
        {copied ? <span className="sr-only">Copied</span> : state === "failed" ? error : ""}
      </span>
    </span>
  );
}
