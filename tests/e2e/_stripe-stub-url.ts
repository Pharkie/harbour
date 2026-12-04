/**
 * WHERE THE STRIPE STUB LISTENS — computed the same way by the config that
 * starts it and by the spec that reads its log.
 *
 * 🛑 A SHARED FUNCTION RATHER THAN AN ENVIRONMENT VARIABLE, because a spec runs
 * in a worker process and inheriting `process.env` from the runner is a thing
 * that works until it doesn't. Both sides derive the port from `DEV_PORT` by the
 * same arithmetic, so they agree whether the variable is set or not — a bare
 * `bunx playwright test` has no DEV_PORT at all (a `bun run <script>` child does
 * not load `.env`), and then both sides fall to 4321 together.
 *
 * 🛑 +10000, NOT +2, AND THAT IS NOT ARBITRARY. `scripts/dev/worktree-db.ts`
 * hands each checkout a PAIR of ports — `PORT_BASE + bucket * 2` and the next
 * one — out of 4400-4799, so `DEV_PORT + 2` is the NEXT WORKTREE'S dev server.
 * A stub there would bind another session's port when it was free and fail to
 * bind when it was not, and the failure would read as a broken gate rather than
 * as a collision. +10000 lands in 14321 / 14400-14798: outside the allocated
 * range entirely, and still unique per checkout because DEV_PORT is.
 */

/** The one path the stub answers rather than refuses. No Stripe SDK asks for it. */
export const STRIPE_STUB_CONTROL_PATH = "/__harbour_stub/requests";

/** This checkout's stub port, from the same DEV_PORT the app servers use. */
export function stripeStubPort(): number {
  return (Number(process.env.DEV_PORT) || 4321) + 10000;
}

/** The stub's base URL — what `STRIPE_API_BASE` is set to on the payments server. */
export function stripeStubUrl(): string {
  return `http://127.0.0.1:${stripeStubPort()}`;
}
