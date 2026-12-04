// Journal access labels for ADMIN. Pure (no DB/env).
//
// 🛑 THE SITE DOES NOT USE THESE. A public page says "Open access", "Paid
// content" or "Included in your membership" depending on who is reading, and
// that wording lives in `lib/membership-access.ts`, shared with the newsletter
// archive. Import that from `src/pages/**` and `src/components/site/**`.
//
// • "Paywall" is accurate and terse, and the word the office should think in.
//   Not "Members": a non-member can buy a single issue, so nothing naming
//   membership describes who may read the piece.
// • "Open access" is the same on both sides. Not "Open": state is never carried
//   by colour alone, so the word has to say it on its own.
export const ACCESS_LABEL_ADMIN: Record<string, string> = { open: "Open access", paywall: "Paywall" };
