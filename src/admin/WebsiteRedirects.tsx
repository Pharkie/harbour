import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { Dialog } from "./Dialog";
import { Status } from "./Status";
import { ListLayout } from "./ListLayout";
import { WebsiteSidebar } from "./WebsiteNav";
import { api } from "./apiFetch";
import { inputCls, lbl } from "./field-styles";
import { REDIRECTS } from "../lib/redirects";
import { shortDate } from "../lib/format";

// Website → Redirects.
//
// 🛑 "Redirects", NOT a plainer synonym: inventing a synonym for a standard
// term makes knowledge non-transferable. Whoever edits this site has run a
// WordPress one, and everything they will ever read — a plugin, a how-to, a
// developer they hire — says "redirect". A screen called something else means
// none of that advice appears to apply.
//
// The per-page list, under a page's address field, answers "what was this page
// called before". This screen answers the question somebody actually has, which
// is the other way round: they are holding a link — in an email, a back issue, a
// printed leaflet — and want to know whether it still works. That question does
// not start from a page.
//
// 🛑 BOTH SOURCES, or this screen lies by omission. Redirects come from two
// places that have nothing to do with each other: a page move writes one, and
// the legacy WordPress map is a hardcoded table a developer edits. Showing only
// the first would tell the office that /sea-membership is not handled, which would
// be wrong, and they would go and make a page to "fix" it.

type Redirect = { id: string; fromSlug: string; pageId: string; heading: string; toSlug: string; live: boolean; createdAt: string };

const when = (iso: string): string => shortDate(new Date(iso));

/** The legacy map is a plain object in a client-safe lib, so it needs no API. */
const LEGACY = Object.entries(REDIRECTS).sort(([a], [b]) => a.localeCompare(b));

/** One shape for both tables: old address, where it goes, and the two columns
 *  only a page move has. */
const Columns = () => (
  <colgroup>
    <col className="w-[34%]" />
    <col />
    <col className="w-24" />
    <col className="w-28" />
  </colgroup>
);

export function WebsiteRedirects() {
  const [rows, setRows] = useState<Redirect[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [confirming, setConfirming] = useState<Redirect | null>(null);

  const load = () =>
    api<{ redirects: Redirect[] }>("GET", "/api/website/redirects")
      .then((d) => setRows(d.redirects))
      .catch((e: Error) => setError(e.message));

  useEffect(() => {
    void load();
    // Once: nothing on this screen changes the list except its own button.
  }, []);

  // Filtered on every render rather than memoised: both lists are a few dozen
  // short strings, and a memo whose helper is redeclared each render is a
  // dependency-array argument with the linter for no gain.
  const needle = q.trim().toLowerCase();
  const match = (...parts: string[]) => !needle || parts.some((p) => p.toLowerCase().includes(needle));
  const moved = (rows ?? []).filter((r) => match(r.fromSlug, r.toSlug, r.heading));
  const legacy = LEGACY.filter(([from, to]) => match(from, to));

  // 🛑 CONFIRMED, because this one cannot be undone from in here. Nothing in
  // Harbour ADDS a redirect — they are only ever written as a side effect of
  // moving a page — so stopping one by mistake means an address that worked
  // this morning now 404s, and the only way back is to move the page to the old
  // address and then move it back. An explicit button is not decision enough
  // for an act that cannot be reversed.
  const stop = async () => {
    const r = confirming;
    setConfirming(null);
    if (!r) return;
    try {
      await api("DELETE", "/api/website/redirects", { pageId: r.pageId, redirectId: r.id });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    // Website's side menu, as Footer and Files draw it, with Redirects current.
    // No back link: Pages is the menu's first entry. This list is not Pages'
    // furniture anyway: half of it is the legacy WordPress map, which
    // redirects to /events and /find-a-therapist.
    <ListLayout tools={<WebsiteSidebar />}>
      <div className="border-b border-border px-7 py-5">
        <h1 className="font-serif text-ui-page font-semibold">Redirects</h1>
      </div>
      <div className="px-7 py-6">
        <div className="max-w-3xl">
          <Status message={error} className="text-ui-sm text-bad" />

          <label className="mb-6 flex max-w-sm flex-col gap-1">
            <span className={lbl}>Search</span>
            <input className={inputCls} value={q} onChange={(e) => setQ(e.target.value)} placeholder="/members-directory" />
          </label>

          <h2 className="mb-2 font-serif text-ui-lg font-semibold">From pages that moved</h2>
          {rows === null && <p className="text-ui-sm text-foreground-subtle">Loading…</p>}
          {rows?.length === 0 && <p className="text-ui-sm text-foreground-subtle">No page has been given a new address yet.</p>}
          {!!rows?.length && moved.length === 0 && <p className="text-ui-sm text-foreground-subtle">Nothing matches.</p>}
          {moved.length > 0 && (
            <table className="w-full table-fixed border-collapse text-ui-sm">
              <Columns />
              <tbody>
                {moved.map((r) => (
                  <tr key={r.id} className="border-b border-border">
                    <td className="py-2.5 pr-3 align-top">
                      <span className="mono text-ui-xs text-foreground-subtle">/{r.fromSlug}</span>
                    </td>
                    <td className="py-2.5 pr-3 align-top">
                      <span className="mono text-ui-xs text-foreground-subtle">/{r.toSlug}</span>
                      {/* The page's name on its own line. Inline, it would run into the
                          path and read as one long string. */}
                      <Link to={`/website/pages/${r.pageId}`} className="flex min-h-11 items-center no-underline hover:underline pointer-fine:block pointer-fine:min-h-0">
                        {r.heading}
                      </Link>
                      {/* redirectTargetFor refuses to forward to an unpublished
                          page, so this address is a dead link until it is on the
                          site. Saying "still working" here would be false. */}
                      {!r.live && <span className="text-ui-xs text-bad">draft, so this doesn&rsquo;t forward</span>}
                    </td>
                    <td className="py-2.5 pr-3 align-top text-ui-xs text-foreground-subtle">{when(r.createdAt)}</td>
                    <td className="py-2.5 align-top text-right">
                      <button type="button" className="inline-flex min-h-11 items-center text-ui-xs text-foreground-subtle hover:text-bad pointer-fine:min-h-0" onClick={() => setConfirming(r)}>
                        Stop forwarding
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          <h2 className="mb-1 mt-8 font-serif text-ui-lg font-semibold">From the old WordPress site</h2>
          {/* The one thing a reader can't work out for themselves: why these have
              no button. docs/website-editing.md — in Harbour, the office can change
              it; not in Harbour, it's a developer job. */}
          <p className="mb-2 text-ui-sm text-foreground-subtle">A developer keeps these.</p>
          {legacy.length === 0 && <p className="text-ui-sm text-foreground-subtle">Nothing matches.</p>}
          {legacy.length > 0 && (
            // Same colgroup as the table above, so the two lists share a spine
            // and the eye can run down one column of old addresses. The last two
            // cells are empty because there is nothing to do to these here.
            <table className="w-full table-fixed border-collapse text-ui-sm">
              <Columns />
              <tbody>
                {legacy.map(([from, to]) => (
                  <tr key={from} className="border-b border-border">
                    <td className="py-2.5 pr-3">
                      <span className="mono text-ui-xs text-foreground-subtle">{from}</span>
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className="mono text-ui-xs text-foreground-subtle">{to}</span>
                    </td>
                    <td />
                    <td />
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <Dialog
        open={!!confirming}
        onClose={() => setConfirming(null)}
        title={confirming ? `Stop forwarding /${confirming.fromSlug}?` : ""}
        consequence={
          confirming
            ? `Anything still pointing at /${confirming.fromSlug} — an email, a back issue, a printed leaflet — will get "page not found" instead of ${confirming.heading}. Harbour cannot put it back.`
            : ""
        }
        actions={
          <>
            <button type="button" className="btn btn-destructive-solid" onClick={stop}>
              Stop forwarding
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirming(null)}>
              Keep forwarding
            </button>
          </>
        }
      >
        {null}
      </Dialog>
    </ListLayout>
  );
}
