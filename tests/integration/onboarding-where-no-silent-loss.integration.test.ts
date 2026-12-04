import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { stubGeocoders } from "./geocode-stub.js";
import {
  ACCESS_SUBMITTED_FIELD,
  LOCATIONS_SUBMITTED_FIELD,
  LOCATION_ID_FIELD,
  NEW_LOCATION,
  REMOVE_FIELD,
  SUBMIT_CONTINUE,
  SUBMIT_FIELD,
  SUBMIT_STAY,
  locationAccessName,
  locationField,
} from "../../src/lib/work-location-form.js";

/**
 * 🛑 THE WIZARD'S "WHERE YOU WORK" STEP MUST NOT DISCARD SOMETHING A MEMBER
 * TYPED. Every practice address on the step belongs to the step's one form, so
 * "Confirm and continue" saves the cards before it advances. There is no
 * unsaved-changes guard: the welcome email goes to every migrated member and the
 * flow works with JavaScript off.
 *
 * The step and /account/profile save the cards through one service
 * (services/work-location-save.ts), whose per-card rules (an untouched card not
 * rewritten, an emptied card refused) are pinned in
 * account-profile-no-silent-loss.integration. These tests are about this route,
 * posting what `StepListingWhere.astro` posts from the same name helpers
 * (`lib/work-location-form.ts`).
 */
const hasDb = await testDbAvailable();

type Card = { id: string; label?: string; addressLine?: string; town?: string; postcode?: string; access?: string[] };

describe.skipIf(!hasDb)("step 3b saves everything on the page (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/welcome/listing-where.js");
  let work: typeof import("../../src/services/work-locations.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let memberId: string;
  let actor: { id: string; role: "member" };
  let restoreFetch: (() => void) | null = null;

  beforeAll(async () => {
    // No live geocoding — see geocode-stub.ts. Saving an address geocodes it.
    restoreFetch = stubGeocoders();
    db = await getTestDb();
    route = await import("../../src/pages/api/welcome/listing-where.js");
    work = await import("../../src/services/work-locations.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => {
    restoreFetch?.();
    await resetDb();
  });

  beforeEach(async () => {
    await resetDb();
    const [m] = await db
      .insert(schema.members)
      .values({ email: "where@example.org", firstName: "Wera", lastName: "Where", postcode: "SW1A 1AA" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
    actor = { id: memberId, role: "member" };
  });

  /** A minimal Astro APIContext. The route only ever uses these three. */
  const post = (body: FormData): Promise<Response> =>
    route.POST({
      request: new Request("http://localhost/api/welcome/listing-where", { method: "POST", body }),
      locals: { actor },
      redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;

  /**
   * Exactly the field set `StepListingWhere.astro` renders: the step's own boxes
   * at the top, one namespaced group per address card, and the empty card at the
   * foot. Every button on the page posts ALL of this — that is the fix.
   */
  const stepForm = (
    cards: Card[],
    opts: { press?: string; remove?: string; fresh?: Omit<Card, "id">; useHome?: boolean } = {},
  ): FormData => {
    const f = new FormData();
    // 🛑 NO `settings` FIELDS HERE, AND THEIR ABSENCE IS THE POINT. "In person or
    // online?" is asked on step 4b, not at the top of the addresses, and the
    // route does not read a `settingsSubmitted` marker or a `setting:` box.
    // Sending them would be a test describing markup that does not exist, and it
    // would go on passing if the route started reading them again, which is the
    // one thing this file is for.
    // `tests/unit/onboarding-field-shapes.test.ts` holds the other half: that
    // route imports no vocabulary at all.
    f.set("useHomeSubmitted", "1");
    if (opts.useHome ?? true) f.set("useHome", "on");

    f.set(LOCATIONS_SUBMITTED_FIELD, "1");
    // The step hides the access panel rather than removing it, so its ticks
    // always post — and it says so, because /account/profile goes through the
    // same save and DOES remove the question from a member who works online
    // only. Absent, every card's access is left alone.
    f.set(ACCESS_SUBMITTED_FIELD, "1");
    const write = (scope: string, c: Omit<Card, "id">): void => {
      f.set(locationField(scope, "label"), c.label ?? "");
      f.set(locationField(scope, "addressLine"), c.addressLine ?? "");
      f.set(locationField(scope, "town"), c.town ?? "");
      f.set(locationField(scope, "postcode"), c.postcode ?? "");
      for (const a of c.access ?? []) f.set(locationAccessName(scope, a), "on");
    };
    for (const c of cards) {
      f.append(LOCATION_ID_FIELD, c.id);
      write(c.id, c);
    }
    write(NEW_LOCATION, opts.fresh ?? {});

    if (opts.remove) f.set(REMOVE_FIELD, opts.remove);
    else f.set(SUBMIT_FIELD, opts.press ?? SUBMIT_CONTINUE);
    return f;
  };

  const addAddress = async (input: { town: string; postcode?: string; label?: string; access?: string[] }): Promise<string> => {
    const r = await work.addWorkLocation(actor, memberId, { ...input, accessFeatures: input.access ?? [] });
    if (!r.ok) throw new Error(`fixture address refused: ${r.reason}`);
    return r.id;
  };

  const stored = async (id: string) => (await work.listWorkLocations(memberId)).find((w) => w.id === id);

  it("🛑 keeps a town corrected on an existing address when the member presses Save and continue", async () => {
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });

    const res = await post(stepForm([{ id, town: "Peckham", postcode: "SW1A 1AA" }]));

    expect((await stored(id))?.town).toBe("Peckham");
    // …and it advances.
    expect(res.headers.get("location")).toBe("/welcome/step/done");
  });

  it("adds an address left typed into the empty card at the foot", async () => {
    // Typed into "Add an address", then the big button pressed.
    await post(stepForm([], { fresh: { town: "Margate", label: "Seaside rooms" } }));

    const all = await work.listWorkLocations(memberId);
    expect(all.map((w) => w.town)).toEqual(["Margate"]);
    expect(all[0]?.label).toBe("Seaside rooms");
  });

  it("keeps the edits typed into other cards when one is removed", async () => {
    // Remove posts the whole page too. Tidying one address must not be a way to
    // lose the correction you made to another a moment earlier.
    const a = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const b = await addAddress({ town: "Soho" });

    await post(stepForm([{ id: a, town: "Peckham", postcode: "SW1A 1AA" }, { id: b, town: "Soho" }], { remove: b }));

    const all = await work.listWorkLocations(memberId);
    expect(all.map((w) => w.id)).toEqual([a]);
    expect(all[0]?.town).toBe("Peckham");
  });

  it("saves the boxes at the top when a single address is saved", async () => {
    // "Save this address" posts the whole step too, so the answers above the
    // cards are saved with it.
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });

    const res = await post(stepForm([{ id, town: "Clapham", postcode: "SW1A 1AA" }], { press: SUBMIT_STAY, useHome: false }));

    const [m] = await db.select({ useHome: schema.members.directoryUseHomeAddress }).from(schema.members).where(eq(schema.members.id, memberId));
    expect(m?.useHome).toBe(false);
    // Saving one address stays on the step — there is usually another to add.
    expect(res.headers.get("location")).toBe("/welcome/step/listing-where");
  });

  it("🛑 saves the good cards, reports the bad one, and refuses to advance", async () => {
    // Nothing returns early, which is what makes the step's "Everything else on
    // this page has been saved" true. The bad card carries no town: the address
    // rule is a postcode OR a town.
    const good = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const bad = await addAddress({ town: "Soho" });

    const res = await post(
      stepForm([
        { id: good, town: "Peckham", postcode: "SW1A 1AA" },
        { id: bad, town: "", postcode: "NOT A POSTCODE" },
      ]),
    );

    expect((await stored(good))?.town).toBe("Peckham");
    expect(res.headers.get("location")).toBe("/welcome/step/listing-where?error=address_invalid_postcode");
  });

  it("ignores an id that is not one of theirs", async () => {
    // The ids come from the form. The route reads the member's own rows first
    // and writes only to those, so a forged id is skipped rather than probing
    // somebody else's address through the service's error messages.
    const [other] = await db
      .insert(schema.members)
      .values({ email: "other@example.org", firstName: "Otto", lastName: "Other", postcode: "SW1A 1AA" })
      .returning({ id: schema.members.id });
    const theirs = await work.addWorkLocation({ id: other!.id, role: "member" } as never, other!.id, { town: "Hove" });
    if (!theirs.ok) throw new Error("fixture address refused");

    const res = await post(stepForm([{ id: theirs.id, town: "Hijacked" }]));

    expect((await work.listWorkLocations(other!.id))[0]?.town).toBe("Hove");
    expect(res.headers.get("location")).toBe("/welcome/step/done");
  });

  it("leaves every address alone when the cards were not on the page", async () => {
    // The guard the step's own boxes have carried all along: a post without the
    // marker is a question that was never put, not every address cleared.
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const bare = new FormData();
    bare.set(SUBMIT_FIELD, SUBMIT_CONTINUE);

    await post(bare);

    expect((await stored(id))?.town).toBe("Clapham");
  });
});
