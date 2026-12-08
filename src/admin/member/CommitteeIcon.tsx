import type { ReactNode } from "react";

// Outline icons drawn inline (24 grid, 2px stroke, after Tabler's MIT icons):
// Harbour has no icon library. One per part of the committee, chosen by the
// post's grouping, so changing an icon is changing one entry here.
const ICONS: Record<"exec" | "subcommittee", ReactNode> = {
  exec: (
    <>
      <path d="M3 21h18" />
      <path d="M3 10h18" />
      <path d="M5 6l7-3 7 3" />
      <path d="M4 10v11" />
      <path d="M20 10v11" />
      <path d="M8 14v3" />
      <path d="M12 14v3" />
      <path d="M16 14v3" />
    </>
  ),
  subcommittee: (
    <>
      <path d="M3 9a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
      <path d="M3 13a20 20 0 0 0 18 0" />
    </>
  ),
};

/** The small outline icon at the start of a committee badge. */
export function CommitteeIcon({ grouping }: { grouping: string }) {
  const kind = grouping === "exec" ? "exec" : "subcommittee";
  return (
    <svg
      data-committee-icon={kind}
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="mr-1 shrink-0"
    >
      {ICONS[kind]}
    </svg>
  );
}
