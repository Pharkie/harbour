// Turning members into map pins. Pure (no Leaflet, no DOM) so it can be tested
// without a browser and so both the public directory map and the admin People map
// expand addresses the same way.

/** The subset of a directory member the pin logic needs. */
export type PinnableMember = {
  id: string;
  /** The primary (or search-matched) point — what a distance search ranks by. */
  lat: number;
  lng: number;
  /** Every address the member publishes. Absent or empty falls back to lat/lng. */
  places?: { lat: number; lng: number; label: string | null }[];
};

/** One pin: a member at ONE of their addresses. `key` is unique per pin; `id` is
 *  the member, so hover and selection still work per person. */
export type Pin<M extends PinnableMember> = {
  key: string;
  id: string;
  lat: number;
  lng: number;
  /** The practice name, when this pin is a practice address. */
  label: string | null;
  member: M;
};

/**
 * One pin per published address: a therapist living in Brighton and practising
 * in Hammersmith is two pins leading to one profile.
 */
export function pinsOf<M extends PinnableMember>(members: M[]): Pin<M>[] {
  return members.flatMap((m) =>
    (m.places && m.places.length > 0 ? m.places : [{ lat: m.lat, lng: m.lng, label: null }]).map((p, i) => ({
      key: `${m.id}:${i}`,
      id: m.id,
      lat: p.lat,
      lng: p.lng,
      label: p.label,
      member: m,
    })),
  );
}

/** Is this member visible in the given box at ANY of their addresses? */
export function anyPlaceWithin(m: PinnableMember, contains: (lat: number, lng: number) => boolean): boolean {
  return (m.places && m.places.length > 0 ? m.places : [{ lat: m.lat, lng: m.lng }]).some((p) => contains(p.lat, p.lng));
}
