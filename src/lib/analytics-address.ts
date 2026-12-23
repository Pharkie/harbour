// Which pages may carry the analytics tag. The analytics service records the
// full address of a page that has it, and of the page before, so an address
// holding a secret link must reach neither. Decided here from the route and
// the address alone, so no page has to remember anything, and a new one is
// left out unless it is plainly public.

/** The dynamic segments that name public content. Any other parameter, `token`
 *  or one not yet thought of, is taken to be a secret. */
const PUBLIC_PARAMS = new Set(["[slug]", "[...slug]", "[...path]", "[place]", "[step]"]);

/** A link's secret in a query string, wherever it is nested. */
const PRIVATE_QUERY = /[?&](?:t|m|token|key|code|secret|sig|signature|hmac|session|session_id|auth)=/i;

/** A link's secret in a path, wherever it is served or repeated: a mistyped
 *  address another route answers, or a sign-in return path. Every `[token]`
 *  page's folder is here (tests/unit/analytics-address.test.ts). */
const PRIVATE_PATH = /\/(?:welcome|reset-password|verify-email|confirm-email|confirm-supervision|subscribe|proposals\/claim|agent-preview|agent-upload)\/[^/?&#]{16,}/i;

/** The address with every layer of percent-encoding taken off. */
function decoded(address: string): string {
  let out = address;
  for (let i = 0; i < 3; i++) out = out.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return out;
}

/** Whether a page at this address may carry the analytics tag. */
export function mayBeCounted(routePattern = "", url: URL): boolean {
  // Not found and error pages answer any address at all, a rewritten one included.
  if (routePattern === "/404" || routePattern === "/500") return false;
  if ((routePattern.match(/\[[^\]]+\]/g) ?? []).some((p) => !PUBLIC_PARAMS.has(p))) return false;
  const address = decoded(`${url.pathname}${url.search}`);
  return !PRIVATE_QUERY.test(address) && !PRIVATE_PATH.test(address);
}
