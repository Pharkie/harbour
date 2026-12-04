import { useCallback, useEffect, useState } from "react";

import { PlaceList, type PlaceDraft } from "../components/PlaceList";
import { AddressMapLinks } from "./record/AddressMap";

/**
 * Where a member sees people, on their admin record — the SAME list
 * (`components/PlaceList.tsx`) the member gets in their own account and in the
 * welcome/renewal wizard, so a staff member on the phone reads the interface
 * being described to them.
 *
 * ── WHAT IS ADMIN-ONLY ─────────────────────────────────────────────────────
 *  · **It is a fetch island, not a form.** Every write is its own request to
 *    /api/members/:id/work-locations and reloads afterwards, because the
 *    invariant means one change can alter what the OTHER controls are allowed to
 *    do and a locally-patched state would drift. That is why `save` is the
 *    `async` arm of the union rather than the `form` one.
 *  · **A failed LOAD says so**, in the placeholder — the panel's error line only
 *    renders once `data` exists, so a load that never lands has to report itself.
 *  · **`canWrite`.** Staff who read the listing and may not change it see the
 *    list read-only.
 *  · **The listed-with-nowhere-to-be warning.** A legacy record can already be in
 *    the state the service refuses; better said here than found by a visitor
 *    searching the directory.
 *
 * ── ACCESS ──────────────────────────────────────────────────────────────────
 * Asked here as the member is asked: per address, only of somebody who sees
 * clients in person. `asksAccess` comes from the listing's Setting as it
 * stands on screen, so ticking In person there brings the questions here.
 * A home address's ticks save as they are pressed; a work address's save with
 * its card.
 */

// 🛑 `postcode` IS NULLABLE. An address placed by its TOWN — an overseas
// practice, the case the address rule exists for — stores null there, and a
// type saying `string` would let `postcode.trim()` through to crash the
// shared card.
type Location = {
  id: string;
  label: string | null;
  addressLine: string | null;
  town: string | null;
  postcode: string | null;
  latitude: number | null;
  longitude: number | null;
  /** The pin Find a therapist shows for it (`withPublicPins`); null when unplaced. */
  publicPoint: { lat: number; lng: number } | null;
  accessFeatures: string[];
};
type Payload = {
  locations: Location[];
  useHome: boolean;
  hasHomeLocation: boolean;
  homeLine: string | null;
  homeAccessFeatures: string[];
  optedIn: boolean;
  blockReason: string | null;
};

/** A work address as one line, as the card states it. */
const workAddress = (l: Location): string => [l.addressLine, l.town, l.postcode].filter((s) => s && s.trim()).join(", ");

/** A work address's map: the public listing's pin, and no Google link
 *. Nothing for a card with no address yet. */
export function WorkAddressMapLink({ location: l }: { location: Location }) {
  if (!workAddress(l)) return null;
  return (
    <AddressMapLinks
      address={workAddress(l)}
      point={l.publicPoint ? { lat: l.publicPoint.lat, lon: l.publicPoint.lng } : null}
      title={l.label || "Work address"}
      publicPin
    />
  );
}

export function MemberWorkLocations({ memberId, canWrite, asksAccess }: { memberId: string; canWrite: boolean; asksAccess: boolean }) {
  const [data, setData] = useState<Payload | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A failed load says so. The panel's own error line only renders once `data`
  // exists, so a load that never lands has to report itself in the placeholder
  // below.
  const load = useCallback(async () => {
    try {
      const r = await fetch(`/api/members/${memberId}/work-locations`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setData((await r.json()) as Payload);
      setError(null);
    } catch (e) {
      setError(`Couldn’t load the addresses: ${e instanceof Error ? e.message : "no response"}`);
    }
  }, [memberId]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Every write reloads: the invariant means one change can alter what the OTHER
   *  controls are allowed to do, so a locally-patched state would drift. */
  const send = async (url: string, init: RequestInit): Promise<boolean> => {
    if (!canWrite || busy) return false;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(url, init);
      if (!r.ok) {
        const d = (await r.json().catch(() => ({}))) as { error?: string };
        throw new Error(d.error ?? `HTTP ${r.status}`);
      }
      await load();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn’t save.");
      return false;
    } finally {
      setBusy(false);
    }
  };

  const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const collection = `/api/members/${memberId}/work-locations`;

  if (data === null)
    return (
      <section className="px-7 py-6">
        <div className="kicker mb-3">Where they see clients in person</div>
        <div role={error ? "alert" : undefined} className={`border border-border px-4 py-3.5 text-ui-sm ${error ? "text-danger" : "text-foreground-subtle"}`}>
          {error ?? "Loading…"}
        </div>
      </section>
    );

  const published = (data.useHome && data.hasHomeLocation ? 1 : 0) + data.locations.length;

  return (
    <section className="px-7 py-6">
      <div className="max-w-[680px]">
        {/* "In person" tells it apart from the Setting question above it, which
            reads "Where they see clients", as on the member's own page. */}
        <div className="kicker mb-3">Where they see clients in person</div>

        {/* `listed`: the same fact, the same prop and the same two jobs as on
            the member's own page — "Published" is a claim about the public site,
            and Remove is refused where it would leave a listed member
            unfindable. A staff member on the phone reads what the member reads. */}
        <PlaceList
          canWrite={canWrite}
          voice="staff"
          asksAccess={asksAccess}
          listed={data.optedIn}
          home={{
            // The address itself, so a staff member on the phone about "the address
            // you have for me" can read it back.
            line: data.homeLine,
            placeable: data.hasHomeLocation,
            seesPeopleHere: data.useHome,
            access: data.homeAccessFeatures,
          }}
          places={data.locations.map((l) => ({
            id: l.id,
            label: l.label ?? "",
            addressLine: l.addressLine ?? "",
            town: l.town ?? "",
            postcode: l.postcode ?? "",
            access: l.accessFeatures,
            unplaced: l.latitude == null,
            mapLinks: workAddress(l) ? <WorkAddressMapLink location={l} /> : undefined,
          }))}
          save={{
            kind: "async",
            busy,
            onToggleHome: (next) => void send(collection, json("PATCH", { useHome: next })),
            onHomeAccess: (next) => void send(collection, json("PATCH", { homeAccessFeatures: next })),
            onSave: (id, draft: PlaceDraft, access) => send(`${collection}/${id}`, json("PATCH", { ...draft, accessFeatures: access })),
            onRemove: (id) => void send(`${collection}/${id}`, { method: "DELETE" }),
            onAdd: (draft: PlaceDraft, access) => send(collection, json("POST", { ...draft, accessFeatures: access })),
          }}
        />

        {/* Listed with nowhere to be is the state the service refuses; if a legacy
            record is already in it, say so here rather than leaving it to be found
            by a visitor searching the directory. */}
        {data.optedIn && published === 0 && (
          <p className="mt-2 text-ui-xs text-danger">Listed in Find a therapist with no published address. {data.blockReason}</p>
        )}

        {error && <p className="mt-2 text-ui-xs text-danger">{error}</p>}
      </div>
    </section>
  );
}
