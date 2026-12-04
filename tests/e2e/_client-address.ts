import type { Page } from "@playwright/test";

/**
 * A client address nobody else in the suite is using, for a spec that posts
 * signed out to a route rate-limited per address.
 *
 * 🛑 THE COUNTERS OUTLIVE THE SPEC. `src/services/rate-limit.ts` keeps them in
 * the `rate_limits` table, and every e2e server binds `::1`, so without this
 * every signed-out post in a shard shares ONE key: `book:::1` allows 10 an
 * hour, and the eleventh booking anywhere in the shard gets a 429, whichever
 * spec makes it. That is order dependence, so each spec arranges its own key.
 *
 * `clientIp()` reads the LAST X-Forwarded-For entry, so a header set here IS
 * the key. 2001:db8::/32 is the IPv6 documentation range, and 32 random bits
 * inside it cannot collide between runs. Minted per test, not per file: a
 * worker runs `--repeat-each` copies of a file in one process, and a
 * file-level address would be shared by all of them.
 */
export function freshClientAddress(): string {
  const word = () => Math.floor(Math.random() * 0xffff).toString(16);
  return `2001:db8:${word()}:${word()}::1`;
}

/** Send everything this page's browser asks for from a fresh address, and
 *  return it for a `page.request` post, which needs the header passed itself. */
export async function fromFreshAddress(page: Page): Promise<string> {
  const address = freshClientAddress();
  await page.context().setExtraHTTPHeaders({ "x-forwarded-for": address });
  return address;
}
