import { Link } from "react-router-dom";

import { avatarColors, initialsFromName } from "../../lib/avatar";
import { CopyButton } from "../CopyButton";
import { usePersonHref } from "../me-context";

// A PERSON IS NEVER A TEXT FIELD (§109). A name in a box leads nowhere, and a
// floating copy button beside it does not say what it would put on the
// clipboard.
//
// 🛑 THIS IS A SYSTEM RULE, NOT AN EVENT RULE. Wherever Harbour states a person,
// it states them like this: photograph where there is one, initials where there
// is not, the NAME LINKING TO THEIR RECORD, and the copy control against the
// ADDRESS IT COPIES rather than beside the name. The attendee rows take the same
// treatment at 26px.
//
// 🛑 THE MONOGRAM COMES FROM `avatarColors`, NOT FROM `--action`. The artboard
// paints every set of initials flat marine; Harbour's answer is the per-person
// tint the directory, the people list and the member record all use, and §109's
// whole point is that a person looks the same everywhere. A marine circle here
// and a green one on their own record would be the inconsistency this component
// exists to remove. Where there is no record behind the name (a guest booking)
// there is no id to seed a tint, so it falls back to the recessed wash: no
// colour, because there is no person to be consistent with.

export function RecPerson({
  id,
  name,
  email,
  role,
  hasPhoto = false,
  size = 34,
}: {
  /** The member id. Absent for someone with no record — a guest booking. */
  id?: string | null;
  name: string;
  email?: string | null;
  /** A qualifier after the name — "Trustee". Never the email address. */
  role?: string | null;
  hasPhoto?: boolean;
  size?: number;
}) {
  // One name gives one initial; "Mary Anne Evans" gives ME, not MA — the last
  // word is the surname, which is what a reader scanning a list is matching on.
  // A leading title is not a name: "Dr Ada Nkemelu" is AN (lib/member-name.ts).
  const mono = initialsFromName(name) || "?";
  const tint = id ? avatarColors(id) : null;
  const href = usePersonHref()(id);
  return (
    <div className="flex min-w-0 items-center gap-3">
      {id && hasPhoto ? (
        <img
          src={`/api/members/${id}/photo`}
          alt=""
          className="shrink-0 rounded-full object-cover"
          style={{ width: size, height: size }}
        />
      ) : (
        <span
          aria-hidden="true"
          className="flex shrink-0 select-none items-center justify-center rounded-full font-serif font-semibold"
          style={{
            width: size,
            height: size,
            fontSize: Math.round(size * 0.4),
            background: tint?.bg ?? "var(--bg-recessed)",
            color: tint?.fg ?? "var(--text-muted)",
          }}
        >
          {mono}
        </span>
      )}
      <span className="min-w-0">
        <span className="flex flex-wrap items-baseline gap-x-1.5">
          {/* The name is the door. Without an id there is no record to open,
              and a role without People cannot open one (usePersonHref), so
              it is plain text rather than a link that goes nowhere. */}
          {href ? (
            <Link to={href} className="text-ui-sm text-primary no-underline hover:underline">
              {name}
            </Link>
          ) : (
            <span className="text-ui-sm">{name}</span>
          )}
          {role && <span className="text-ui-xs text-foreground-subtle">· {role}</span>}
        </span>
        {email && (
          <span className="mt-0.5 flex items-center gap-1.5">
            <span className="min-w-0 truncate text-ui-xs text-foreground-subtle">{email}</span>
            <CopyButton value={email} what="email address" />
          </span>
        )}
      </span>
    </div>
  );
}
