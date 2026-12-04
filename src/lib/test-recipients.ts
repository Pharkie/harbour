/**
 * Test-send recipients — one rule for "is this a usable address to send a test
 * to", and one rule for turning a picked list into the list that is actually
 * sent.
 *
 * Client-safe (`src/lib/`) because the admin picker validates a free-typed
 * address before it becomes a pill, and the two services that act on the list
 * validate it again on the way in. That was three hand-copied regexes —
 * `EMAIL_RE` in CampaignEditor.tsx and `TEST_EMAIL_RE` in both
 * services/campaigns.ts and services/system-emails.ts — which is the drift the
 * shared-vocabulary rule exists to stop (docs/conventions.md).
 */
import { EMAIL_RE, isEmailAddress } from "./email-address.js";

/** The address rule is not a test-send concern, so it lives in
 *  `lib/email-address.ts` and every caller — this file, the forms, and the
 *  transactional send gate in `services/email.ts` — asks that one copy. The
 *  alias is kept so the three importers and the chokepoint test read as they
 *  did; what this file owns is the CAP and the list handling below. */
export const TEST_EMAIL_RE = EMAIL_RE;

/** Cap per test send. A test is a look in a real inbox, not a broadcast — and
 *  once SES is live an uncapped list is a relay. */
export const MAX_TEST_RECIPIENTS = 25;

export function isTestEmail(raw: string): boolean {
  return isEmailAddress(raw);
}

/** Trim + lowercase + drop anything unusable + de-dupe + cap. Returns [] when
 *  nothing survives, which callers read as "fall back to the acting admin". */
export function normaliseTestRecipients(raw: readonly string[]): string[] {
  const clean = raw.map((e) => e.trim().toLowerCase()).filter((e) => TEST_EMAIL_RE.test(e));
  return [...new Set(clean)].slice(0, MAX_TEST_RECIPIENTS);
}
