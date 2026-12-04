// Pure rules about a member's directory addresses, shared by the member-facing
// profile page, the admin editor and the services behind both, so all three agree
// on what a valid state is.

/** The cap. Ten is arbitrary but generous: most directories allow three. */
export const MAX_WORK_LOCATIONS = 10;

export type DirectoryPlacement = {
  /** Is the member's own address published as a location? */
  useHome: boolean;
  /** Is there anything on their own record to place them BY — see isPlaceable. */
  hasHomeLocation: boolean;
  workLocationCount: number;
};

/**
 * THE ADDRESS RULE, for every address in the system: an address is usable if it
 * has a UK postcode OR a town. Nothing else will do, and either alone is enough.
 *
 * Requiring a postcode would make the platform UK-only, which the Society is not:
 * international members have no UK postcode. Requiring a town instead would throw
 * away the precision a postcode gives for most members.
 *
 * A postcode places someone to a district via postcodes.io; a town places them to
 * a settlement via Nominatim, which is worldwide. Both end in coordinates, which
 * is all the map and the "near me" search need.
 *
 * Every address goes through this: the member's home address and each practice
 * location, on the member's own pages and in the admin. When you add a form that
 * captures an address, it is this function that decides whether it is complete —
 * do not re-implement "must have a postcode" locally.
 */
export function isPlaceable(a: { postcode?: string | null; town?: string | null }): boolean {
  return Boolean(a.postcode?.trim() || a.town?.trim());
}

/**
 * How many addresses the directory would publish for this member.
 *
 * "Using home" with nothing to place them by counts as none: the intent is there
 * but there is no address, which would leave someone listed and unfindable.
 */
export function publishedAddressCount(p: DirectoryPlacement): number {
  return (p.useHome && p.hasHomeLocation ? 1 : 0) + p.workLocationCount;
}

/**
 * THE INVARIANT: nobody is listed in the directory with nowhere to be.
 *
 * A listing with no address is not a smaller listing, it is a broken one — the
 * person cannot be found by location, cannot be mapped, and looks to a visitor
 * like a data error. So opting in requires at least one published address, and
 * the last one cannot be removed while still opted in.
 */
export function canListInDirectory(p: DirectoryPlacement): boolean {
  return publishedAddressCount(p) > 0;
}

/**
 * Would removing THIS work address leave a listed member with nowhere to be?
 *
 * The mirror of the home lock: "I see clients here" is locked ON while the home
 * address is the only place, and this locks Remove on the last work address of a
 * listed member whose home address is unpublished. One invariant, and both
 * controls carry it rather than a red `address_remove_would_unlist` after the
 * press.
 *
 * The arithmetic is `removeWorkLocation`'s own, one term simpler: with the home
 * address not published, taking the last work address to zero is the state
 * `canListInDirectory` refuses. `optedIn` is what makes it a refusal at all — an
 * UNLISTED member may tidy their addresses down to none.
 */
export function removeWouldUnlist(p: DirectoryPlacement & { optedIn: boolean }): boolean {
  return p.optedIn && publishedAddressCount({ ...p, workLocationCount: Math.max(0, p.workLocationCount - 1) }) === 0;
}

/** Why a member can't be listed, in words they can act on. Null when they can. */
export function directoryBlockReason(p: DirectoryPlacement): string | null {
  if (canListInDirectory(p)) return null;
  if (!p.hasHomeLocation) {
    // NO ADDRESS ANYWHERE. Account details is the one place the home address is
    // edited, and the shortest route for somebody just refused the switch on that
    // page. Adding a work address on the public profile is the other fix; a refusal
    // names one route, not the options. Both halves of the address rule are named,
    // because for an international member "add your postcode" is advice they
    // cannot take.
    return "Add a postcode or town in Account details first.";
  }
  // They HAVE a placeable address; it just isn't published. Switching the
  // listing on now publishes it (see updateOwnProfile), so the only person who
  // still lands here is a LISTED member unpublishing their last address — and
  // they can reach the public profile, because they are listed. Both fixes are
  // real for them.
  return "Add a practice location, or publish your home address, before listing in Find a therapist.";
}

/** A UK-ish postcode, loose on purpose: a rejected real address is worse than a geocode that finds nothing. */
export const POSTCODE_RE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i;

export const normalisePostcode = (s: string): string => s.trim().toUpperCase().replace(/\s+/g, " ");

/** Just the outward half on its own — "N5", "SW1A". The form most stored postcodes take. */
export const OUTWARD_RE = /^[A-Z]{1,2}\d[A-Z\d]?$/i;

/**
 * Is this a postcode we can store and place someone by? A FULL postcode or a
 * bare outward code — both, and it has to be both.
 *
 * 🛑 THE DATA IS OUTWARD CODES. The WordPress import wrote districts, not
 * postcodes, so a validator that demanded a full postcode would reject the value
 * already sitting in the field, and refuse a member the moment they pressed Save
 * on a form they had not touched
 * (tests/integration/account-postcode.integration.test.ts).
 *
 * An outward code cannot be expanded into a full one: "N5" is thousands of
 * addresses, which is why backfill-member-town.ts deliberately does nothing.
 * Newly-typed postcodes arrive full from the type-ahead; the old districts stay
 * districts and go on placing people.
 *
 * Everything downstream copes with both: outwardCode() trims a full postcode and
 * passes a district through untouched, and geocodePostcode() picks postcodes.io's
 * /postcodes/ or /outcodes/ endpoint by shape. Nothing publishes more than the
 * district either way.
 */
export function isStorablePostcode(value: string): boolean {
  const s = value.trim();
  return POSTCODE_RE.test(s) || OUTWARD_RE.test(s);
}

/**
 * How a practice address reads on the public profile: the name the member gave
 * it, and the town — unless the name already says the town, which is the usual
 * case ("Clapham practice" in Clapham). "Clapham practice · Clapham" is the sort
 * of line that looks like a bug even when it's correct.
 */
export function practiceLine(label: string | null | undefined, town: string | null | undefined): string {
  const name = (label ?? "").trim();
  const place = (town ?? "").trim();
  if (!name) return place;
  if (!place) return name;
  return name.toLowerCase().includes(place.toLowerCase()) ? name : `${name} · ${place}`;
}

/**
 * The OUTWARD code — the half before the space: "EC1A 1BB" → "EC1A", "SW1A 1AA" →
 * "SW1A". This is the only part of a postcode the public directory ever
 * publishes. It names a district of thousands of addresses; the inward code
 * names roughly fifteen, which is somebody's door.
 *
 * The inward code is always exactly three characters (a digit and two letters),
 * so the outward code is everything before them — which works whether or not the
 * stored postcode carries its space. An outward code on its own is returned
 * unchanged; anything that isn't a postcode at all returns null rather than a
 * guess.
 */
export function outwardCode(postcode: string | null | undefined): string | null {
  const compact = (postcode ?? "").toUpperCase().replace(/\s+/g, "");
  if (!compact) return null;
  if (POSTCODE_RE.test(compact)) return compact.slice(0, -3);
  // Already just a district ("N5", "SW1A") — nothing to trim.
  if (OUTWARD_RE.test(compact)) return compact;
  return null;
}
