import { createHash } from "node:crypto";

/**
 * A JSON-LD block, serialised for a `<script type="application/ld+json">`, with
 * the CSP hash of the exact bytes that go into the page.
 *
 * 🛑 THE HASH IS THE POINT. astro.config.mjs emits a strict `script-src` whose
 * hashes are computed at BUILD time, so an inline script whose content depends
 * on the row being rendered can never be in that list. Structured data is
 * per-entity by definition — a member's name, an event's date — so the caller
 * hands the hash to `Astro.csp.insertScriptHash()` and the on-demand response
 * carries a policy that describes the page it is attached to.
 *
 * Chrome does not currently enforce `script-src` on a
 * `type="application/ld+json"` block, because it never executes one. The hash
 * is not there because Chrome asks for it; it is there so the policy is TRUE —
 * a stricter browser, or a stricter Chrome, changes nothing about this page.
 *
 * Callers write `Astro.csp?.insertScriptHash(…)`. The optional call is the
 * honest one rather than a way past ts(18048): `Astro.csp` exists only while
 * `security.csp` is configured, and with no policy being emitted there is
 * nothing for a hash to be added to and nothing to block the block.
 *
 * `<` is escaped to `<`, which is still valid JSON and decodes to the same
 * string. JSON.stringify does not escape it, so a member whose bio or trading
 * name contained `</script>` would otherwise close the element and put the rest
 * of their own text into the document as markup. The escape happens BEFORE the
 * hash, so the bytes hashed are the bytes served.
 */
export function structuredData(data: unknown): { json: string; hash: `sha256-${string}` } {
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  return { json, hash: `sha256-${createHash("sha256").update(json, "utf8").digest("base64")}` };
}

export interface TherapistLdInput {
  /** Absolute URL of the profile page. */
  url: string;
  /** Absolute URL of the Society's About page. */
  societyUrl: string;
  societyName: string;
  name: string;
  /** The bio, whole; only its opening is used. */
  bio: string;
  languages: string;
  areas: string[];
  websites: string[];
  /** Absolute photo URL, only when the photo is public. */
  image?: string;
  /** The places the page shows: a town and the outward code where the page shows one. Nothing finer. */
  places: { town: string; outward?: string }[];
  country: string;
  /** The town the country belongs to; the country goes on that address only. */
  countryTown: string;
  updatedAt: Date;
}

/** The opening of a bio for a description: whole sentences up to about 200 characters. */
export function bioOpening(bio: string, max = 200): string {
  const text = bio.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("? "), cut.lastIndexOf("! "));
  if (end > 40) return cut.slice(0, end + 1);
  return `${cut.slice(0, cut.lastIndexOf(" ")).replace(/[,;:\s]+$/, "")}…`;
}

/**
 * A profile's JSON-LD: a ProfilePage whose main entity is the therapist.
 *
 * 🛑 THE STRUCTURED DATA SAYS WHAT THE PAGE SHOWS AND NOTHING MORE. The page
 * shows each practice's town and outward code, so the address carries those
 * (postalCode is the OUTWARD code alone) and the country. Never a street, a
 * full postcode or coordinates. schema.org properties only.
 */
export function therapistProfileLd(i: TherapistLdInput): Record<string, unknown> {
  const languages = i.languages.split(/,|;|\band\b|&/i).map((l) => l.trim()).filter(Boolean);
  const description = bioOpening(i.bio);
  return {
    "@context": "https://schema.org",
    "@type": "ProfilePage",
    url: i.url,
    dateModified: i.updatedAt.toISOString(),
    mainEntity: {
      "@type": "Person",
      name: i.name,
      jobTitle: "Existential therapist",
      url: i.url,
      ...(i.image ? { image: i.image } : {}),
      ...(description ? { description } : {}),
      ...(languages.length > 0 ? { knowsLanguage: languages } : {}),
      ...(i.areas.length > 0 ? { knowsAbout: i.areas } : {}),
      ...(i.websites.length > 0 ? { sameAs: i.websites } : {}),
      ...(i.places.length > 0
        ? {
            address: i.places.map((p) => ({
              "@type": "PostalAddress",
              ...(p.town.trim() ? { addressLocality: p.town.trim() } : {}),
              ...(p.outward ? { postalCode: p.outward } : {}),
              ...(i.country && p.town.trim() === i.countryTown ? { addressCountry: i.country } : {}),
            })),
          }
        : {}),
      memberOf: { "@type": "Organization", name: i.societyName, url: i.societyUrl },
    },
  };
}
