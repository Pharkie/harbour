import { useEffect, useState } from "react";

import type { EventImage } from "./PicturePicker";
import { loadJson, loadMessage } from "../useLoad";
import type { Venue } from "../VenueManager";

// THE TWO LISTS THE DETAILS FORM NEEDS, FETCHED IN ONE PLACE.
//
// 🛑 A HOOK RATHER THAN A SECOND COPY OF THE SAME `fetch`es. `DetailsFields`
// cannot draw itself without venues and pictures, and two screens render
// it — the record's Details tab and the create page. Fetches written out
// twice are chances for one of them to gain a query parameter, an error
// branch or a sort in only one of the two, which is the same drift the shared
// field components exist to prevent.
//
// No `id` argument: none of these belongs to a particular event. The event
// itself, and its money, stay with the record that has one.
//
// 🛑 NO PEOPLE. The speaker and organiser pickers are PersonPicker, which
// searches as you type; a Conference organiser has no access to the whole
// People list.

/** Everything `DetailsFields` needs besides the draft itself. */
export function useEventLookups() {
  const [venues, setVenues] = useState<Venue[]>([]);
  const [images, setImages] = useState<EventImage[]>([]);

  /** 🛑 AN EMPTY PICKER IS AN ANSWER. A failed fetch drawn as an empty list
   *  would be a venue picker with no venues or a picture library with nothing
   *  in it, and each of those reads as a fact about the Society.
   *
   *  They report as a list of lines rather than one summary sentence,
   *  because each carries its own status and a summary would have to pick one.
   *  `DetailsFields` renders them together, above the fields they belong to. */
  const [errors, setErrors] = useState<string[]>([]);
  useEffect(() => {
    const failed: string[] = [];
    const one = <T,>(thing: string, url: string, apply: (d: T) => void) =>
      loadJson<T>(thing, url)
        .then(apply)
        .catch((e: unknown) => {
          failed.push(loadMessage(e));
        });
    void Promise.all([
      one<{ venues?: Venue[] }>("the venues", "/api/venues", (d) => setVenues(d.venues ?? [])),
      one<{ images?: EventImage[] }>("the pictures", "/api/events/images", (d) => setImages(d.images ?? [])),
    ]).then(() => setErrors(failed));
  }, []);

  /** A picture uploaded through the picker is in the library from that moment,
   *  so the list this hook holds has to learn about it without a refetch. */
  const rememberImage = (img: EventImage) =>
    setImages((prev) => (prev.some((p) => p.id === img.id) ? prev.map((p) => (p.id === img.id ? img : p)) : [...prev, img]));

  return { venues, setVenues, images, errors, rememberImage };
}
