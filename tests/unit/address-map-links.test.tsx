import type { ComponentProps, ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { recordAccess } from "../../src/admin/member/access";
import { WorkAddressMapLink } from "../../src/admin/MemberWorkLocations";
import { publishedPoint } from "../../src/services/directory";
import { withPublicPins } from "../../src/services/work-locations";
import { ContactTab } from "../../src/admin/member/ContactTab";
import type { RegionDrafts } from "../../src/admin/member/drafts";
import type { SignIn } from "../../src/admin/member/SignInRegion";
import { AddressMapLinks, googleMapsUrl } from "../../src/admin/record/AddressMap";
import type { StaffRole } from "../../src/lib/capabilities";
import { asFullRecord, recordFor, type AdminMemberFull, type AdminMemberRecord } from "../../src/lib/member-admin";

// The record's "View on map" and "Google Maps" links sit beside the home
// address, so they reach exactly the roles that may read it: a role cut off
// from `person.contact` is sent neither the address nor the point it placed at,
// and is drawn neither link.

const held: AdminMemberFull = asFullRecord({
  id: "00000000-0000-0000-0000-00000000aa01",
  name: "Ada Example",
  email: "ada@example.test",
} as AdminMemberRecord);
Object.assign(held, {
  address: "14 Hollin Row",
  town: "Leeds",
  postcode: "LS1 1UK",
  country: "United Kingdom",
  placedAt: { lat: 53.8, lon: -1.55 },
});

function contactTabAs(role: StaffRole): string {
  const full = asFullRecord(recordFor([role], held));
  const noop = () => {};
  return renderToStaticMarkup(
    <ContactTab
      id={held.id}
      full={full}
      access={recordAccess([role], false)}
      save={{ saving: false, saved: false, saveError: null, setSaveError: noop, savePatch: async () => {} }}
      drafts={{ contactHeadRef: { current: null }, contactEditing: false, closeRegion: noop, offeredTown: { current: null }, contactDraft: null, setContactDraft: noop } as unknown as RegionDrafts}
      signIn={{} as SignIn}
      narrowLedger={false}
      prefsOpen={false}
      setPrefsOpen={noop}
      emailSummary={null}
      setEmailSummary={noop}
    />,
  );
}

describe("a work address's map (Find a therapist tab)", () => {
  const stored = { id: "00000000-0000-0000-0000-00000000bb01", latitude: 51.52081, longitude: -0.14523 };

  it("is sent the public listing's pin, from the directory's own function", () => {
    const pinned = withPublicPins([stored])[0]!;
    expect(pinned.publicPoint).toEqual(publishedPoint(stored.latitude, stored.longitude, stored.id));
    expect(pinned.publicPoint).not.toEqual({ lat: stored.latitude, lng: stored.longitude });
    expect(withPublicPins([{ ...stored, latitude: null, longitude: null }])[0]?.publicPoint).toBeNull();
  });

  it("opens on that pin, and carries no Google Maps link", () => {
    const pinned = withPublicPins([stored])[0]!;
    const location: ComponentProps<typeof WorkAddressMapLink>["location"] = {
      ...pinned,
      label: "Clapham practice",
      addressLine: "6 Whitehall Place",
      town: "London",
      postcode: "SW1A 2AA",
      accessFeatures: [],
    };
    const el = WorkAddressMapLink({ location }) as ReactElement<ComponentProps<typeof AddressMapLinks>>;
    expect(el.props.point).toEqual({ lat: pinned.publicPoint!.lat, lon: pinned.publicPoint!.lng });
    expect(el.props.publicPin).toBe(true);
    const html = renderToStaticMarkup(el);
    expect(html).toContain("View on map");
    expect(html).not.toContain("google.com/maps");
  });
});

describe("the address's map links", () => {
  it("are drawn for a role that reads the address", () => {
    const html = contactTabAs("registration_admin");
    expect(html).toContain("View on map");
    expect(html).toContain(googleMapsUrl("14 Hollin Row, Leeds, LS1 1UK, United Kingdom").replaceAll("&", "&amp;"));
    expect(html).toContain('rel="noopener noreferrer"');
  });

  it("are not drawn, and the point is not sent, for a role that may not read the address", () => {
    expect(recordFor(["emails_admin"], held)).not.toHaveProperty("placedAt");
    const html = contactTabAs("emails_admin");
    expect(html).not.toContain("View on map");
    expect(html).not.toContain("google.com/maps");
    expect(html).not.toContain("Hollin Row");
  });
});
