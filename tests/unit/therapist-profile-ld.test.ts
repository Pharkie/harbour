import { describe, expect, it } from "vitest";
import { bioOpening, therapistProfileLd } from "../../src/lib/structured-data";

type Ld = { "@type": string; dateModified: string; mainEntity: Record<string, unknown> & { knowsLanguage?: string[]; sameAs?: string[]; image?: string; memberOf: { url: string }; address?: unknown[] } };
const ld = (i: Parameters<typeof therapistProfileLd>[0]) => therapistProfileLd(i) as unknown as Ld;
const base = {
  url: "https://x.test/find-a-therapist/jane-smith",
  societyUrl: "https://x.test/about",
  societyName: "Example Society",
  name: "Jane Smith",
  bio: "I work with loss. I also supervise.",
  languages: "English, French and Welsh",
  areas: ["Bereavement"],
  websites: ["https://jane.example"],
  places: [{ town: "Leeds", outward: "LS6" }, { town: "York" }],
  country: "United Kingdom",
  countryTown: "Leeds",
  updatedAt: new Date("2026-11-01T10:00:00Z"),
};

describe("therapistProfileLd", () => {
  it("wraps the person in a ProfilePage and carries the search words", () => {
    const page = ld({ ...base, image: "https://x.test/p.jpg" });
    expect(page["@type"]).toBe("ProfilePage");
    expect(page.dateModified).toBe("2026-11-01T10:00:00.000Z");
    const p = page.mainEntity;
    expect(p.knowsLanguage).toEqual(["English", "French", "Welsh"]);
    expect(p.sameAs).toEqual(["https://jane.example"]);
    expect(p.image).toBe("https://x.test/p.jpg");
    expect(p.memberOf.url).toBe("https://x.test/about");
  });

  it("carries what the page shows (town, outward code, country) and nothing finer", () => {
    const p = ld(base).mainEntity;
    expect(p.address).toEqual([
      { "@type": "PostalAddress", addressLocality: "Leeds", postalCode: "LS6", addressCountry: "United Kingdom" },
      { "@type": "PostalAddress", addressLocality: "York" },
    ]);
    expect(JSON.stringify(p.address)).not.toMatch(/streetAddress|geo|latitude|longitude/);
  });

  it("leaves out what is absent", () => {
    const p = ld({ ...base, languages: "", areas: [], websites: [], places: [] }).mainEntity;
    for (const k of ["image", "knowsLanguage", "knowsAbout", "sameAs", "address"]) expect(p).not.toHaveProperty(k);
  });
});

describe("bioOpening", () => {
  it("keeps whole sentences", () => {
    expect(bioOpening("A".repeat(150) + ". " + "B".repeat(150) + ".")).toBe("A".repeat(150) + ".");
  });
});
