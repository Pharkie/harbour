import { useEffect, useState } from "react";

import type { MembershipTierOption } from "../lib/membership-tiers.js";
import { loadJson, loadMessage } from "./useLoad";

// The membership tiers, for the admin screens that offer or label one without
// loading the register: "Add person", Change tier.
//
// The People list does NOT use this — it gets `tiers` in the same payload as the
// people, so its Rate column never paints "—" waiting for a second round trip.
// Both come from `listTierOptions()`, so there is one source and no copy.
//
// One request per page load, shared: the promise is cached at module scope, so
// three components mounting together make one fetch between them. Not
// invalidated — a tier's name or price changing mid-session is a settings edit
// on another screen, and the next navigation reloads the island anyway.

let cached: Promise<MembershipTierOption[]> | null = null;

const load = (): Promise<MembershipTierOption[]> => {
  cached ??= loadJson<{ tiers?: MembershipTierOption[] }>("the tiers", "/api/membership-tiers")
    .then((d) => d.tiers ?? [])
    // A failed load must not be remembered as "there are no tiers": clear the
    // cache so the next screen tries again rather than offering an empty picker
    // for the rest of the session.
    .catch((e: unknown) => {
      cached = null;
      throw e;
    });
  return cached;
};

/**
 * Every tier in canonical order, and a line when they did not arrive.
 *
 * 🛑 THE ERROR IS NOT OPTIONAL FURNITURE. `: { tiers: [] }` made a failure look
 * exactly like waiting, and this hook feeds tier PICKERS — Add person, Change
 * tier. An empty picker with no message says
 * the Society has no membership tiers, and the reader's next move is to pick
 * one, which they cannot. Render `error` where the picker is.
 */
export function useTiers(): { tiers: MembershipTierOption[]; error: string | null } {
  const [tiers, setTiers] = useState<MembershipTierOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void load()
      .then((t) => live && setTiers(t))
      .catch((e: unknown) => live && setError(loadMessage(e)));
    return () => {
      live = false;
    };
  }, []);
  return { tiers, error };
}
