// The public directory's results, read back from the page it is drawn on.
//
// Each therapist's details are sent once, in their list row. The map's JSON
// (`#dir-map-data`) carries only what a row does not show: where the pins go
// and the distance. The island on first load, and the page when a tick has
// swapped new rows in, both put the two together here.

import type { ExploreMember, SearchOrigin } from "../components/DirectoryExplore";

/** What `#dir-map-data` says about one mapped therapist. */
export type PagePins = {
  /** The row's `data-member-id`. */
  id: string;
  distanceMiles?: number;
  places: { lat: number; lng: number; label: string | null }[];
};

export type PageData = {
  members: PagePins[];
  center: { lat: number; lng: number } | null;
  fitBox: { south: number; west: number; north: number; east: number } | null;
  origin: SearchOrigin | null;
};

export type PageResults = Omit<PageData, "members"> & { members: ExploreMember[] };

export function readPageResults(doc: Document = document): PageResults | null {
  const json = doc.getElementById("dir-map-data")?.textContent;
  if (!json) return null;
  const data = JSON.parse(json) as PageData;
  const rows = new Map(Array.from(doc.querySelectorAll<HTMLAnchorElement>("a[data-row]"), (r) => [r.dataset.memberId, r]));
  const members = data.members.flatMap((pin): ExploreMember[] => {
    const row = rows.get(pin.id);
    const at = pin.places[0];
    if (!row || !at) return [];
    const text = (part: string) => row.querySelector(`[data-${part}]`)?.textContent?.trim() ?? "";
    // The row's first line is "UKCP, BACP · 2 mi", either part alone, or empty.
    const distance = pin.distanceMiles != null ? `${pin.distanceMiles} mi` : "";
    const detail = text("detail");
    const monogram = row.querySelector<HTMLElement>("[data-monogram]");
    return [
      {
        id: pin.id,
        slug: row.getAttribute("href")!.slice("/find-a-therapist/".length),
        name: text("name"),
        initials: monogram?.textContent?.trim() ?? "",
        colors: { bg: monogram?.style.backgroundColor ?? "", fg: monogram?.style.color ?? "" },
        registers: distance ? detail.slice(0, -distance.length).replace(/ · $/, "") : detail,
        town: text("town"),
        lat: at.lat,
        lng: at.lng,
        distanceMiles: pin.distanceMiles ?? null,
        photoUrl: row.querySelector("img[data-avatar-photo]")?.getAttribute("src") ?? undefined,
        fee: text("fee") || undefined,
        places: pin.places,
      },
    ];
  });
  return { ...data, members };
}
