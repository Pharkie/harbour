import { useEffect, useState } from "react";

import { LOOKUP_MAX_IDS, LOOKUP_MIN_CHARS, type LookupResult, type PersonHit } from "../lib/people-lookup";
import { TypeAhead, type TypeAheadItem } from "./TypeAhead";
import { LoadError, loadJson, loadMessage } from "./useLoad";

// 🛑 THE ONE PERSON PICKER. Every control that picks a person searches
// /api/people/lookup through this: an event's speakers and organiser, an
// issue's editors, a campaign's individual recipients, the test addresses, a
// committee position's holders. It never loads `/api/members`, the whole
// People list, so a role needs no People access to pick a name.
//
// It asks the server as you type and shows what comes back: name, email, and
// a Member or Non-member tag. Nothing else about the person reaches the
// browser, which is the point: the Conference organiser and the Journal admin
// may pick a person without being able to read one.

/**
 * The same four facts for people a screen already holds the ids of (a saved
 * draft's recipients), so it can name them without the People list. Rejects
 * with the line to show, as `loadJson` does.
 */
export async function peopleByIds(ids: readonly string[]): Promise<PersonHit[]> {
  const out: PersonHit[] = [];
  for (let i = 0; i < ids.length; i += LOOKUP_MAX_IDS) {
    const chunk = ids.slice(i, i + LOOKUP_MAX_IDS);
    const d = await loadJson<{ people?: PersonHit[] }>("the people", `/api/people/lookup?ids=${chunk.map(encodeURIComponent).join(",")}`);
    out.push(...(d.people ?? []));
  }
  return out;
}

/** How long typing has to pause before the search goes. */
const DEBOUNCE_MS = 150;

type Answer = { term: string } & LookupResult;

export function PersonPicker({
  onPick,
  exclude,
  value,
  clearOnPick = false,
  onCreate,
  createLabel,
  onClear,
  ariaLabel,
  placeholder,
  inputClassName,
  focusOnMount,
  itemFor = (p) => ({ id: p.id, label: p.name, sub: p.email }),
}: {
  onPick: (person: PersonHit) => void;
  /** People not to offer: those already chosen. */
  exclude?: (person: PersonHit) => boolean;
  /** Single-value mode: who is chosen now, drawn as the pill. */
  value?: PersonHit | null;
  clearOnPick?: boolean;
  /** A typed name or address that matches nobody (see TypeAhead). */
  onCreate?: (text: string) => Promise<void> | void;
  createLabel?: (text: string) => string;
  onClear?: () => void;
  ariaLabel: string;
  placeholder: string;
  inputClassName?: string;
  /** For a picker that opens in answer to a button (the committee's). */
  focusOnMount?: boolean;
  /** How a person is drawn in the list. The test-address picker keys by email. */
  itemFor?: (person: PersonHit) => Omit<TypeAheadItem, "tag">;
}) {
  const [term, setTerm] = useState("");
  const [answer, setAnswer] = useState<Answer>({ term: "", people: [], total: 0 });
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (term.length < LOOKUP_MIN_CHARS) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      loadJson<LookupResult>("the people", `/api/people/lookup?q=${encodeURIComponent(term)}`, { signal: ctrl.signal })
        .then((d) => {
          setAnswer({ term, people: d.people ?? [], total: d.total ?? 0 });
          setError(null);
        })
        .catch((e: unknown) => {
          if (!ctrl.signal.aborted) setError(loadMessage(e));
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [term]);

  const byId = new Map<string, PersonHit>();
  // The chosen person first, so the pill can show their email before any
  // search has run.
  if (value) byId.set(value.id, value);
  for (const p of answer.people) byId.set(p.id, p);
  const people = [...byId.values()].filter((p) => !exclude?.(p));
  const items: TypeAheadItem[] = people.map((p) => ({ ...itemFor(p), tag: p.member ? "Member" : "Non-member" }));
  const current = answer.term === term;

  return (
    <>
      <TypeAhead
        items={items}
        onPick={(it) => {
          const hit = people.find((p) => itemFor(p).id === it.id);
          if (hit) onPick(hit);
        }}
        onQueryChange={setTerm}
        // The server's count is for its own query; an answer to an earlier
        // query is only a head start, filtered here.
        total={current ? answer.total - answer.people.filter((p) => exclude?.(p)).length : undefined}
        pending={!current && term.length >= LOOKUP_MIN_CHARS && !error}
        initialValue={value?.name ?? ""}
        clearOnPick={clearOnPick}
        onCreate={onCreate}
        createLabel={createLabel}
        onClear={onClear}
        ariaLabel={ariaLabel}
        placeholder={placeholder}
        inputClassName={inputClassName}
        focusOnMount={focusOnMount}
        minChars={LOOKUP_MIN_CHARS}
      />
      <LoadError message={error} className="basis-full text-ui-xs text-danger" />
    </>
  );
}
