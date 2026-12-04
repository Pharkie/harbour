import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "./apiFetch";

import { roleCan } from "../lib/capabilities";
import type { PersonHit } from "../lib/people-lookup";

import type { Me } from "./data";
import { inputCls, lbl } from "./field-styles";
import { ListLayout } from "./ListLayout";
import { PersonPicker } from "./PersonPicker";
import { usePeopleRail } from "./SectionRails";
import { useConfirm } from "./useConfirm";

// Committee — manage the Society's committee: positions (grouped Executive /
// Subcommittees) and their holders (appointments). A holder is a person record,
// which brings their photo + directory profile onto the public page, with an
// optional display name that overrides theirs. Writes are People at
// Edit (people write); read-only viewers still see the full list. Mutations re-fetch
// GET /api/committee (simple + always correct).
//
// 🛑 ONE PRIMARY AT A TIME ON THIS SCREEN. The rule, which the rest of the
// admin can copy:
//
//   · The SUBMIT of an open editor is the primary while that editor is open. A
//     row in edit mode is the transient task the eye is on, and its Save is the
//     thing to do next.
//   · The STANDING TRIGGER yields to it. "+ Add position" is a region's entry
//     point — the same object as the member record's "Edit…", "Record a
//     payment…", "Archive…", which is the case `.btn-secondary` is defined for
//     in global.css. So it is secondary, always, rather than competing with
//     whatever editor is open below it.
//   · A panel whose trigger REPLACED ITSELF keeps the primary either way:
//     `AddPosition` returns the trigger OR the panel, never both, so exactly
//     one of them is on screen. `IssueDetail` is the same shape.
//
// 🛑 NOT THE OPPOSITE ARRANGEMENT. A washed `.btn-secondary` "Save" next to a
// bordered `.btn-ghost` "Cancel" on the recessed beige panel reads as DISABLED
// and weaker than the dismissal beside it. Secondary is for a region's entry
// point, which is what global.css's own examples are — not for the submit of a
// form that is already open.

type AdminCommitteeAppointment = {
  id: string;
  memberId: string | null;
  displayName: string | null;
  memberName: string | null;
  memberEmail: string | null;
  termStart: string | null;
  termEnd: string | null;
  position: number;
};

// "2023–2026" / "Since 2023" / "Until 2026" / "" from the stored YYYY-MM-DD bounds.
function termLabel(start: string | null, end: string | null): string {
  const sy = start ? start.slice(0, 4) : "";
  const ey = end ? end.slice(0, 4) : "";
  if (sy && ey) return `${sy}–${ey}`;
  if (sy) return `Since ${sy}`;
  if (ey) return `Until ${ey}`;
  return "";
}
type Grouping = "exec" | "subcommittee";
type AdminCommitteePosition = {
  id: string;
  title: string;
  grouping: string; // "exec" | "subcommittee"
  mailbox: string | null;
  position: number;
  active: boolean;
  appointments: AdminCommitteeAppointment[];
};


const GROUP_LABEL: Record<Grouping, string> = {
  exec: "Executive Committee",
  subcommittee: "Subcommittees & volunteer roles",
};
const GROUP_ORDER: Grouping[] = ["exec", "subcommittee"];

// The holder picker: the one PersonPicker every screen uses, searching
// /api/people/lookup as you type, so it reaches people the People list does not
// hold (a staff login with no membership) and never sends the register to the
// browser to pick one name. ↓/↑ to move, Enter to choose, Esc to close. Used
// both to add a holder and to (re)link one.
function HolderPicker({
  onPick,
  onCancel,
  ariaLabel,
  placeholder,
}: {
  onPick: (p: PersonHit) => void;
  onCancel: () => void;
  ariaLabel: string;
  placeholder: string;
}) {
  return (
    // Esc closes the panel: the picker is the whole of what the button opened, so
    // there is no menu to dismiss first. A panel holding a field, not a field:
    // recessed with a hairline, and the picker inside it is the `.field`.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- listens for Esc bubbling from the input inside; not itself a control
    <div
      className="mt-2 flex flex-wrap items-center gap-2 rounded border border-border bg-recessed p-2"
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel();
      }}
    >
      <div className="min-w-0 flex-1">
        <PersonPicker onPick={onPick} clearOnPick focusOnMount ariaLabel={ariaLabel} placeholder={placeholder} inputClassName={`${inputCls} w-full`} />
      </div>
      <button type="button" onClick={onCancel} className="btn btn-ghost px-2.5 py-1 text-ui-xs">
        Cancel
      </button>
    </div>
  );
}

// One appointment (holder) row: shows the linked member ("Name · email" + a
// linked indicator) or the plain unlinked displayName. Controls: link/relink to
// a member, and remove.
function AppointmentRow({
  appt,
  canWrite,
  onChange,
}: {
  appt: AdminCommitteeAppointment;
  canWrite: boolean;
  onChange: () => Promise<void>;
}) {
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState(false);
  const [override, setOverride] = useState(appt.displayName ?? "");
  const [termStart, setTermStart] = useState(appt.termStart ?? "");
  const [termEnd, setTermEnd] = useState(appt.termEnd ?? "");

  const link = async (m: PersonHit) => {
    setPicking(false);
    await api(`PATCH`, `/api/committee/appointments/${appt.id}`, { memberId: m.id, displayName: null });
    await onChange();
  };
  const remove = async () => {
    await api(`DELETE`, `/api/committee/appointments/${appt.id}`);
    await onChange();
  };

  const linked = appt.memberId !== null;

  const startEdit = () => {
    setOverride(appt.displayName ?? "");
    setTermStart(appt.termStart ?? "");
    setTermEnd(appt.termEnd ?? "");
    setEditing(true);
  };
  const saveEdit = async () => {
    setEditing(false);
    await api(`PATCH`, `/api/committee/appointments/${appt.id}`, {
      displayName: override.trim() === "" ? null : override.trim(),
      termStart: termStart || null,
      termEnd: termEnd || null,
    });
    await onChange();
  };

  const term = termLabel(appt.termStart, appt.termEnd);

  return (
    <li className="border-t border-border first:border-t-0">
      <div className="flex items-center justify-between gap-3 px-3 py-2">
        <div className="min-w-0">
          {linked ? (
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-ui text-foreground">
                <span aria-hidden className="mr-1.5 text-ui-xs text-good">
                  ●
                </span>
                <Link to={`/people/${appt.memberId ?? ""}`} className="text-foreground underline-offset-2 hover:text-primary hover:underline">
                  {appt.displayName ?? appt.memberName ?? "Linked member"}
                </Link>
              </span>
              <span className="mono ml-[18px] truncate text-ui-xs text-foreground-subtle">
                {/* No "open record →" here: the NAME above is already a link to
                    the same page, so this would be a second link to one
                    destination in one row. Two ways to click the same thing is a choice the
                    reader has to make and cannot get right. */}
                {appt.displayName ? `Record: ${appt.memberName ?? ""}` : (appt.memberEmail ?? "")}{term ? ` · ${term}` : ""}
              </span>
            </span>
          ) : (
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-ui text-foreground">{appt.displayName ?? "—"}</span>
              <span className="mono truncate text-ui-xs text-foreground-subtle">No member record{term ? ` · ${term}` : ""}</span>
            </span>
          )}
        </div>
        {canWrite && (
          <div className="flex shrink-0 items-center gap-1.5">
            <button type="button" onClick={() => (editing ? setEditing(false) : startEdit())} className="btn btn-ghost px-2.5 py-1 text-ui-xs">
              {editing ? "Close" : "Edit"}
            </button>
            <button type="button" onClick={() => setPicking((p) => !p)} className="btn btn-ghost px-2.5 py-1 text-ui-xs">
              {linked ? "Relink" : "Link member"}
            </button>
            <button type="button" onClick={remove} className="btn btn-ghost px-2.5 py-1 text-ui-xs" aria-label="Remove holder">
              Remove
            </button>
          </div>
        )}
      </div>
      {canWrite && editing && (
        <div className="grid grid-cols-1 gap-3 px-3 pb-3 sm:grid-cols-3">
          <label className="flex flex-col gap-1.5 sm:col-span-3">
            <span className={lbl}>{linked ? "Shown as (override the record name)" : "Name"}</span>
            <input className={inputCls} value={override} onChange={(e) => setOverride(e.target.value)} placeholder={linked ? (appt.memberName ?? "") : "Holder's name…"} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Term start</span>
            <input type="date" className={inputCls} value={termStart} onChange={(e) => setTermStart(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Term end</span>
            <input type="date" className={inputCls} value={termEnd} onChange={(e) => setTermEnd(e.target.value)} />
          </label>
          <div className="flex items-end gap-2">
            {/* Primary — see the rule at the head of this file. An open editor's
                submit is the screen's primary while it is open; the standing
                "+ Add position" trigger is what yields. */}
            <button type="button" onClick={saveEdit} disabled={!linked && override.trim() === ""} className="btn btn-primary px-3 py-1.5 text-ui-xs">
              Save
            </button>
            <button type="button" onClick={() => setEditing(false)} className="btn btn-ghost px-3 py-1.5 text-ui-xs">
              Cancel
            </button>
          </div>
        </div>
      )}
      {picking && (
        <div className="px-3 pb-2">
          <HolderPicker onPick={link} onCancel={() => setPicking(false)} ariaLabel="Link a person" placeholder="Link a person: search by name…" />
        </div>
      )}
    </li>
  );
}

// Add-appointment control under a position: pick a person.
function AddAppointment({
  positionId,
  onAdded,
}: {
  positionId: string;
  onAdded: () => Promise<void>;
}) {
  // ONE way to add a holder: pick a person record. A bare typed name would be
  // somebody the system could not email, tag, find or ever link to anything, the
  // opposite of the rule the whole data model is built on (docs/people-model.md:
  // Harbour tracks people, full stop). `addAppointment` refuses one too.
  //
  // A committee member who is not a member of the organisation is not the exception it looks
  // like: a person record with no membership is a first-class citizen here, and
  // is exactly how attendees and contacts are held. Create the person in People
  // first, then appoint them.
  const [picking, setPicking] = useState(false);

  const addMember = async (m: PersonHit) => {
    setPicking(false);
    await api(`POST`, `/api/committee/positions/${positionId}/appointments`, { memberId: m.id });
    await onAdded();
  };

  if (!picking) {
    return (
      <div className="flex items-center gap-1.5 px-3 py-2">
        {/* "Appoint", not "Add person": People's menu beside it already has
            an Add person, which makes a new record. This puts somebody the
            Society holds into the role. */}
        <button type="button" onClick={() => setPicking(true)} className="btn btn-ghost px-2.5 py-1 text-ui-xs">
          + Appoint someone
        </button>
      </div>
    );
  }

  return (
    <div className="px-3 py-2">
      <HolderPicker onPick={addMember} onCancel={() => setPicking(false)} ariaLabel="Appoint someone" placeholder="Appoint someone: search by name…" />
    </div>
  );
}


// One position card: holders list + add control; for writers, an inline editor
// for title / mailbox / group / active and a delete.
function PositionCard({
  pos,
  canWrite,
  refresh,
}: {
  pos: AdminCommitteePosition;
  canWrite: boolean;
  refresh: () => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(pos.title);
  const [mailbox, setMailbox] = useState(pos.mailbox ?? "");
  const [grouping, setGrouping] = useState<Grouping>(pos.grouping === "exec" ? "exec" : "subcommittee");
  const { confirm, confirmDialog } = useConfirm();

  const startEdit = () => {
    setTitle(pos.title);
    setMailbox(pos.mailbox ?? "");
    setGrouping(pos.grouping === "exec" ? "exec" : "subcommittee");
    setEditing(true);
  };

  const saveEdit = async () => {
    setEditing(false);
    await api(`PATCH`, `/api/committee/positions/${pos.id}`, {
      title: title.trim(),
      mailbox: mailbox.trim() === "" ? null : mailbox.trim(),
      grouping,
    });
    await refresh();
  };

  const toggleActive = async () => {
    await api(`PATCH`, `/api/committee/positions/${pos.id}`, { active: !pos.active });
    await refresh();
  };

  const remove = async () => {
    const holders = pos.appointments.length;
    if (
      !(await confirm({
        title: `Delete the committee position “${pos.title}”`,
        facts: [
          // The same fallback chain the rows render by, so the dialog names the
          // holders the way the card above it just did.
          holders > 0 &&
            `${holders === 1 ? "1 holder goes" : `${holders} holders go`} with it: ${pos.appointments.map((a) => a.displayName ?? a.memberName ?? "Linked member").join(", ")}.`,
          "Nothing restores it.",
        ],
        confirmLabel: "Delete the position",
        cancelLabel: "Keep it",
      }))
    )
      return;
    await api(`DELETE`, `/api/committee/positions/${pos.id}`);
    await refresh();
  };

  const appointments = [...pos.appointments].sort((a, b) => a.position - b.position);

  return (
    <div className="overflow-hidden rounded border border-border">
      <div className="flex items-start justify-between gap-3 border-b border-border bg-recessed px-3 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="font-serif text-ui-section font-semibold text-foreground">{pos.title}</span>
            <span
              className={`kicker ${pos.active ? "text-good" : ""}`}
              title={pos.active ? "Active" : "Inactive"}
            >
              {pos.active ? "● active" : "○ inactive"}
            </span>
          </div>
          <span className="mono break-all text-ui-xs text-foreground-subtle">{pos.mailbox ?? "no mailbox"}</span>
        </div>
        {canWrite && !editing && (
          <button type="button" onClick={startEdit} className="btn btn-ghost shrink-0 px-2.5 py-1 text-ui-xs">
            Edit
          </button>
        )}
      </div>

      {canWrite && editing && (
        <div className="grid grid-cols-1 gap-4 border-b border-border px-3 py-4 sm:grid-cols-3">
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Title</span>
            <input className={inputCls} value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Mailbox</span>
            <input className={inputCls} value={mailbox} onChange={(e) => setMailbox(e.target.value)} placeholder="chair@…" />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className={lbl}>Group</span>
            <select className={inputCls} value={grouping} onChange={(e) => setGrouping(e.target.value === "exec" ? "exec" : "subcommittee")}>
              <option value="exec">Executive Committee</option>
              <option value="subcommittee">Subcommittee / volunteer</option>
            </select>
          </label>
          <div className="flex flex-wrap items-center gap-2 sm:col-span-3">
            {/* Primary, same reason as the appointment row above. */}
            <button type="button" onClick={saveEdit} disabled={title.trim() === ""} className="btn btn-primary px-3 py-1.5 text-ui-xs">
              Save position
            </button>
            <button type="button" onClick={() => setEditing(false)} className="btn btn-ghost px-3 py-1.5 text-ui-xs">
              Cancel
            </button>
            <button type="button" onClick={toggleActive} className="btn btn-ghost px-3 py-1.5 text-ui-xs">
              {pos.active ? "Mark inactive" : "Mark active"}
            </button>
            <button type="button" onClick={remove} className="btn btn-ghost ml-auto px-3 py-1.5 text-ui-xs text-primary">
              Delete position
            </button>
          </div>
        </div>
      )}

      <ul className="m-0 list-none p-0">
        {appointments.length === 0 && (
          <li className="px-3 py-2.5 text-ui-xs text-foreground-subtle">No holders yet.</li>
        )}
        {appointments.map((a) => (
          <AppointmentRow key={a.id} appt={a} canWrite={canWrite} onChange={refresh} />
        ))}
      </ul>

      {canWrite && (
        <div className="border-t border-border bg-recessed/40">
          <AddAppointment positionId={pos.id} onAdded={refresh} />
        </div>
      )}
      {confirmDialog}
    </div>
  );
}

// Add-position form (writers only): title required, group select, optional mailbox.
function AddPosition({ onAdded }: { onAdded: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [grouping, setGrouping] = useState<Grouping>("exec");
  const [mailbox, setMailbox] = useState("");
  const titleRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) titleRef.current?.focus();
  }, [open]);

  const submit = async () => {
    const t = title.trim();
    if (t === "") return;
    setOpen(false);
    setTitle("");
    setMailbox("");
    setGrouping("exec");
    await api(`POST`, `/api/committee`, { title: t, grouping, mailbox: mailbox.trim() === "" ? null : mailbox.trim() });
    await onAdded();
  };

  if (!open) {
    return (
      // A region's ENTRY POINT, which is exactly what `.btn-secondary` is
      // defined for in global.css ("Edit…", "Record a payment…", "Archive…").
      // In marine at the foot of the page it would compete with whatever row
      // editor is open above it.
      <button type="button" onClick={() => setOpen(true)} className="btn btn-secondary">
        + Add position
      </button>
    );
  }

  return (
    <div className="rounded border border-border bg-recessed px-4 py-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Title</span>
          <input
            ref={titleRef}
            className={inputCls}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
              else if (e.key === "Escape") setOpen(false);
            }}
            placeholder="e.g. Chair"
          />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Group</span>
          <select className={inputCls} value={grouping} onChange={(e) => setGrouping(e.target.value === "exec" ? "exec" : "subcommittee")}>
            <option value="exec">Executive Committee</option>
            <option value="subcommittee">Subcommittee / volunteer</option>
          </select>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className={lbl}>Mailbox (optional)</span>
          <input className={inputCls} value={mailbox} onChange={(e) => setMailbox(e.target.value)} placeholder="chair@…" />
        </label>
      </div>
      <div className="mt-4 flex items-center gap-2">
        <button type="button" onClick={submit} disabled={title.trim() === ""} className="btn btn-primary">
          Add position
        </button>
        <button type="button" onClick={() => setOpen(false)} className="btn btn-ghost">
          Cancel
        </button>
      </div>
    </div>
  );
}

export function CommitteeManager({ me }: { me: Me }) {
  const canWrite = roleCan(me.roles, "people", "write");
  const rail = usePeopleRail();
  const [positions, setPositions] = useState<AdminCommitteePosition[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    try {
      const d = await api<{ positions: AdminCommitteePosition[] }>("GET", "/api/committee");
      setPositions(d.positions);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load the committee.");
    }
  };

  // Re-fetch after any mutation: surfaces server errors as the transient banner.
  const refresh = async () => {
    try {
      const d = await api<{ positions: AdminCommitteePosition[] }>("GET", "/api/committee");
      setPositions(d.positions);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
    }
  };

  useEffect(() => {
    load();
  }, []);

  const byGroup = useMemo(() => {
    const list = positions ?? [];
    const out: Record<Grouping, AdminCommitteePosition[]> = { exec: [], subcommittee: [] };
    for (const p of list) {
      const g: Grouping = p.grouping === "exec" ? "exec" : "subcommittee";
      out[g].push(p);
    }
    for (const g of GROUP_ORDER) out[g].sort((a, b) => a.position - b.position);
    return out;
  }, [positions]);

  return (
    // A `<div>`: `Shell` already wraps every route in `<main id="admin-main">`,
    // so a `<main>` here is a second landmark inside the first (SectionNav.tsx).
    <ListLayout tools={rail} toolsFromLg>
      <div className="flex flex-1 flex-col">
        <div className="border-b border-border px-7 py-5">
          {/* Reached from the People rail, and it is a People route, so the
              kicker names People and is the way back. Matches Duplicates, its
              sibling on that rail. */}
          <Link to="/" className="kicker inline-flex min-h-11 items-center text-foreground-subtle no-underline hover:text-primary pointer-fine:min-h-0 print:hidden">← People</Link>
          <h1 className="mt-1 font-serif text-ui-page font-semibold">Committee</h1>
        </div>

        {error && (
          <div className="mx-7 mt-4 flex items-center justify-between gap-3 rounded border border-border bg-accent px-[18px] py-2.5 text-ui-sm text-foreground">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)} className="text-primary underline-offset-2 hover:underline">
              dismiss
            </button>
          </div>
        )}

        {positions === null ? (
          <div className="p-10 text-ui text-foreground-subtle">Loading committee…</div>
        ) : (
          <div className="flex flex-col gap-8 px-7 py-6">
            {GROUP_ORDER.map((g) => (
              <section key={g}>
                <h2 className="mb-4 font-serif text-ui-section font-semibold">{GROUP_LABEL[g]}</h2>
                <div className="flex flex-col gap-4">
                  {byGroup[g].length === 0 ? (
                    <p className="text-ui-sm text-foreground-subtle">No positions in this group yet.</p>
                  ) : (
                    byGroup[g].map((pos) => (
                      <PositionCard key={pos.id} pos={pos} canWrite={canWrite} refresh={refresh} />
                    ))
                  )}
                </div>
              </section>
            ))}

            {canWrite && (
              <div>
                <AddPosition onAdded={refresh} />
              </div>
            )}
          </div>
        )}
      </div>
    </ListLayout>
  );
}
