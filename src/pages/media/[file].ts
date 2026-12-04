import type { APIRoute } from "astro";

import { memberFilmRefusal, memberFilmResponse } from "../../services/member-film.js";

// The member film and its poster (services/member-film.ts), for signed-in
// people only: it shows the brand mark. A session that has expired leaves no
// member, so it is refused the same way.
export const prerender = false;
export const GET: APIRoute = ({ params, request, locals }) => {
  if (!locals.member) return memberFilmRefusal(404);
  return memberFilmResponse(params.file ?? "", request.headers.get("range"));
};
