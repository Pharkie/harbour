import type { APIRoute } from "astro";

import { MAX_QUERY_CHARS, searchWords } from "../../../lib/directory-search.js";
import { loadDirectoryPopulation, textOf } from "../../../services/directory.js";
import { postcodesStartingWith, ukPlaceList } from "../../../services/directory-places.js";
import {
  SUGGESTION_ROWS,
  placeSuggestions,
  therapistSuggestions,
  topicSuggestions,
  trimSuggestions,
} from "../../../services/directory-suggest.js";
import { isStaff } from "../../../services/authz.js";
import { clientIp, consume } from "../../../services/rate-limit.js";

// Find a Therapist's suggestions while typing (docs/find-a-therapist-spec.md,
// 1.5): `?q=<typed>&rows=8|5`. Public, read-only, and the only way the page's
// box reaches postcodes.io. About 120 requests a minute per visitor, by the
// directory's Cloudflare-aware address; loopback and staff are not counted, as
// with the place lookups.
export const prerender = false;

const PER_MINUTE = 120;
const isLoopback = (ip: string) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export const GET: APIRoute = async ({ url, request, clientAddress, locals }) => {
  const typed = (url.searchParams.get("q") ?? "").slice(0, MAX_QUERY_CHARS);
  const limit = url.searchParams.get("rows") === String(SUGGESTION_ROWS.phone) ? SUGGESTION_ROWS.phone : SUGGESTION_ROWS.wide;
  const empty = { places: null, therapists: [], topics: [] };
  // From the second letter (1.5).
  if (typed.replace(/\s+/g, "").length < 2 || searchWords(typed).length === 0) return json(empty);

  let socket: string | undefined;
  try {
    socket = clientAddress;
  } catch {
    socket = undefined;
  }
  const ip = clientIp(request, socket);
  if (!isLoopback(ip) && !isStaff(locals.actor) && !(await consume(`directory-suggest:${ip}`, PER_MINUTE, 60))) {
    return json(empty, 429);
  }

  const key = searchWords(typed).join(" ");
  const postcodeLike = /^[a-z]{1,2}\d/i.test(typed.trim());
  const [population, ukPlaces, postcodes] = await Promise.all([
    loadDirectoryPopulation(),
    ukPlaceList(key),
    postcodeLike ? postcodesStartingWith(typed) : Promise.resolve([] as string[]),
  ]);
  const people = population.map((m) => ({ name: m.name, first: m.first, last: m.last, text: textOf(m) }));
  return json(
    trimSuggestions(
      {
        places: placeSuggestions(typed, ukPlaces, postcodes),
        therapists: therapistSuggestions(typed, people),
        topics: topicSuggestions(typed, people),
      },
      limit,
    ),
  );
};
