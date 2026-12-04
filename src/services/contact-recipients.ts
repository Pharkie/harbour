import { env } from "../lib/env.js";
import { siteServerConfig } from "../site/config.js";

// ─────────────────────────────────────────────────────────────────────────────
// THE ONE CONTACT RECIPIENT THAT IS A PERSON.
//
// Every other mailbox the contact relay routes to is a role address on the
// Society's own domain, derived in lib/org.ts. Book and film reviews are the
// exception: the Book Review Editor commissions and edits them from a personal
// address, and the Society has no reviews@ role mailbox for it.
//
// /for-contributors names the ROLE and offers the contact form; the address
// lives in the site's server-only configuration (`siteServerConfig` in
// src/site/config.ts) and is resolved when a message is relayed, so it is neither
// harvestable off a public page nor something the Society has to chase through page
// content when she stands down.
//
// 🛑 THIS MODULE IS SERVER-ONLY, AND THAT IS THE POINT. lib/contact-topics.ts
// is client-safe and IS bundled into the admin (src/admin/page-nodes.tsx reads
// CONTACT_RECIPIENTS for the block's recipient picker), so an address written
// there is an address a browser downloads. src/services/** cannot be imported
// from src/admin/** (CLAUDE.md), which is what keeps that true rather than
// merely intended.
//
// 🛑 ROTATION IS ONE LINE, and there are two of them so nobody has to choose:
// set BOOK_REVIEWS_EMAIL in the environment (no deploy, no code change), or
// edit `bookReviewsEmail` in the site configuration (no ops access needed). The
// next Book Review Editor must not need a developer for this.
// ─────────────────────────────────────────────────────────────────────────────


/**
 * Where a "Book and film reviews" message goes.
 *
 * A blank or whitespace override is treated as unset rather than as an empty
 * address: an env var someone cleared must not quietly route reviews to nobody.
 * If this ever returns an empty string, `mailboxForRecipient` falls back to the
 * office — a staffed inbox that can forward, which is the recoverable failure.
 */
export const bookReviewsMailbox = (): string => env("BOOK_REVIEWS_EMAIL")?.trim() || siteServerConfig.bookReviewsEmail?.trim() || "";
