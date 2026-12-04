import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { stubGeocoders } from "./geocode-stub.js";
import { IN_PERSON } from "../../src/lib/member-options.js";
import {
  ACCESS_SUBMITTED_FIELD,
  LOCATIONS_SUBMITTED_FIELD,
  LOCATION_ID_FIELD,
  NEW_LOCATION,
  REMOVE_FIELD,
  SUBMIT_FIELD,
  USE_HOME_FIELD,
  USE_HOME_SUBMITTED_FIELD,
  locationAccessName,
  locationField,
} from "../../src/lib/work-location-form.js";
import { LISTING_FIELDS_SUBMITTED_FIELD } from "../../src/lib/directory-fields.js";

/**
 * 🛑 /account/profile MUST NOT DISCARD SOMETHING A MEMBER TYPED, EVER.
 *
 * Every field on the page, the practice-address cards included, is one form
 * posting to one route, and every button posts all of it. There is no
 * unsaved-changes guard and there cannot be one: the section is plain form
 * POSTs so it works with JavaScript off.
 *
 * These tests post what profile.astro posts, built from the same name helpers
 * the page renders from (`lib/work-location-form.ts`), so a rename that broke
 * every card on the page breaks them too.
 */
const hasDb = await testDbAvailable();

type Card = { id: string; label?: string; addressLine?: string; town?: string; postcode?: string; access?: string[] };

describe.skipIf(!hasDb)("the public profile saves everything on the page (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let route: typeof import("../../src/pages/api/account/profile.js");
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
    route = await import("../../src/pages/api/account/profile.js");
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
      .values({ email: "profile@example.org", firstName: "Prue", lastName: "Profile", postcode: "SW1A 1AA" })
      .returning({ id: schema.members.id });
    memberId = m!.id;
    actor = { id: memberId, role: "member" };
  });

  /** A minimal Astro APIContext. The route only ever uses these three. */
  const post = (body: FormData): Promise<Response> =>
    route.POST({
      request: new Request("http://localhost/api/account/profile", { method: "POST", body }),
      locals: { actor },
      redirect: (location: string, status?: number) => new Response(null, { status: status ?? 302, headers: { location } }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    } as any) as Promise<Response>;

  /**
   * Exactly the field set profile.astro renders: the profile's own boxes, one
   * namespaced group per address card, the empty card in the disclosure, and the
   * access ticks further down. Every button on the page posts ALL of this.
   */
  const profileForm = (
    cards: Card[],
    opts: {
      press?: string;
      remove?: string;
      useHome?: boolean;
      fresh?: Omit<Card, "id">;
      bio?: string;
      accessAsked?: boolean;
      listingFields?: boolean;
    } = {},
  ): FormData => {
    const f = new FormData();
    // The profile half, in the marker-guarded shape the page uses.
    f.set("bio", opts.bio ?? "");
    f.set("pronounsPublicSubmitted", "1");
    // A LISTED member's page carries the listing fields. An opted-out member's
    // renders the addresses without them and omits this marker (the test at the
    // foot of the file).
    if (opts.listingFields ?? true) f.set(LISTING_FIELDS_SUBMITTED_FIELD, "1");
    f.set(`setting:${IN_PERSON}`, "on");

    f.set(LOCATIONS_SUBMITTED_FIELD, "1");
    if (opts.accessAsked ?? true) f.set(ACCESS_SUBMITTED_FIELD, "1");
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

    // 🛑 "I see clients here" is a checkbox with a `…Submitted` marker, so the
    // marker rides EVERY submission and an unticked box sends nothing. That is
    // why `setUseHomeAddress` compares before it writes.
    //
    // Ticked unless a test says otherwise, which is the fixture's own state.
    f.set(USE_HOME_SUBMITTED_FIELD, "1");
    if (opts.useHome !== false) f.set(USE_HOME_FIELD, "on");

    // One button, one name/value pair — exactly as HTML submits it.
    if (opts.remove) f.set(REMOVE_FIELD, opts.remove);
    else if (opts.press) f.set(SUBMIT_FIELD, opts.press);
    return f;
  };

  const addAddress = async (input: { town: string; postcode?: string; label?: string; access?: string[] }): Promise<string> => {
    const r = await work.addWorkLocation(actor, memberId, { ...input, accessFeatures: input.access ?? [] });
    if (!r.ok) throw new Error(`fixture address refused: ${r.reason}`);
    return r.id;
  };

  const stored = async (id: string) => (await work.listWorkLocations(memberId)).find((w) => w.id === id);
  const where = (res: Response): string => res.headers.get("location") ?? "";

  it("🛑 keeps a town typed into a card when the member presses Save profile", async () => {
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });

    const res = await post(profileForm([{ id, town: "Probetown", postcode: "SW1A 1AA" }]));

    expect((await stored(id))?.town).toBe("Probetown");
    expect(where(res)).toBe("/account/profile?saved=1");
  });

  it("saves the profile fields and the addresses in the same press", async () => {
    // One form: the bio is not lost to an address save, nor the address to the bio's.
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });

    await post(profileForm([{ id, town: "Peckham", postcode: "SW1A 1AA" }], { bio: "Existential practice in south London." }));

    const [m] = await db.select({ bio: schema.members.bio }).from(schema.members).where(eq(schema.members.id, memberId));
    expect(m?.bio).toBe("Existential practice in south London.");
    expect((await stored(id))?.town).toBe("Peckham");
  });

  it("adds an address left typed into the disclosure", async () => {
    // Typed into "Add a practice location", then Save profile pressed.
    const res = await post(profileForm([], { fresh: { town: "Margate", label: "Seaside rooms" } }));

    const all = await work.listWorkLocations(memberId);
    expect(all.map((w) => w.town)).toEqual(["Margate"]);
    expect(all[0]?.label).toBe("Seaside rooms");
    // The confirmation follows what happened, not which button was pressed.
    expect(where(res)).toBe("/account/profile?wlsaved=added#practice");
  });

  it("🛑 leaves stored access alone when the question was not on the page", async () => {
    // An online-only member's cards carry no access question, so they post a
    // town and no ticks. Reading that as "none of these" would wipe the
    // step-free entrance they described when they did see people face to face.
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA", access: ["Step-free entrance"] });

    await post(profileForm([{ id, town: "Peckham", postcode: "SW1A 1AA" }], { accessAsked: false }));

    const row = await stored(id);
    expect(row?.town).toBe("Peckham");
    expect(row?.accessFeatures).toEqual(["Step-free entrance"]);
  });

  it("keeps the edits typed into other cards when one is removed", async () => {
    // Remove posts the whole page too. Tidying one address must not be a way to
    // lose the correction you made to another a moment earlier.
    const a = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const b = await addAddress({ town: "Soho" });

    const res = await post(profileForm([{ id: a, town: "Peckham", postcode: "SW1A 1AA" }, { id: b, town: "Soho" }], { remove: b }));

    const all = await work.listWorkLocations(memberId);
    expect(all.map((w) => w.id)).toEqual([a]);
    expect(all[0]?.town).toBe("Peckham");
    expect(where(res)).toBe("/account/profile?wlsaved=removed#practice");
  });

  it("leaves the home address alone when no button asked about it", async () => {
    // A post that carries no home toggle leaves the home address as it is.
    const before = await work.directoryPlacement(memberId);
    expect(before.useHome).toBe(true);

    await post(profileForm([], { bio: "Just the bio." }));

    expect((await work.directoryPlacement(memberId)).useHome).toBe(true);
  });

  it("does not rewrite a card nobody touched", async () => {
    // Every card posts on every press, so re-saving an untouched one would put
    // it back through the address rules, and a row stored before a rule
    // tightened would then block Save profile for ever.
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const [before] = await db
      .select({ updatedAt: schema.memberWorkLocations.updatedAt })
      .from(schema.memberWorkLocations)
      .where(eq(schema.memberWorkLocations.id, id));

    await post(profileForm([{ id, town: "Clapham", postcode: "SW1A 1AA" }]));

    const [after] = await db
      .select({ updatedAt: schema.memberWorkLocations.updatedAt })
      .from(schema.memberWorkLocations)
      .where(eq(schema.memberWorkLocations.id, id));
    expect(after?.updatedAt).toEqual(before?.updatedAt);
  });

  it("🛑 saves the good cards and reports the bad one", async () => {
    // Nothing returns early: the member hears about the bad card and keeps the
    // corrections made everywhere else. The bad card carries no town, which is
    // what makes it bad: the address rule is a postcode OR a town.
    const good = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const bad = await addAddress({ town: "Soho" });

    const res = await post(
      profileForm([
        { id: good, town: "Peckham", postcode: "SW1A 1AA" },
        { id: bad, town: "", postcode: "NOT A POSTCODE" },
      ]),
    );

    expect((await stored(good))?.town).toBe("Peckham");
    expect(where(res)).toBe("/account/profile?wlerror=invalid_postcode#practice");
  });

  it("🛑 keeps the two would_unlist refusals apart", async () => {
    // The stored state is perfectly valid after either one, so the page cannot
    // work out which change was refused — and "untick your own address" is a
    // baffling thing to read when what you pressed was Remove on a practice
    // address. Pressing Remove on the only practice address of a listed member
    // whose home is unpublished is the second case.
    await db.update(schema.members).set({ directoryOptIn: true, directoryUseHomeAddress: false }).where(eq(schema.members.id, memberId));
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });

    // `useHome: false` because the record says so: the toggle rides every post,
    // and ticking it here would republish the home address and make the
    // removal safe.
    const removal = await post(profileForm([{ id, town: "Clapham", postcode: "SW1A 1AA" }], { remove: id, useHome: false }));
    expect(where(removal)).toBe("/account/profile?wlerror=remove_would_unlist#practice");

    // And the home address's own refusal keeps its own code. Publish it, then
    // remove the practice address so home is the only thing placing them.
    await post(profileForm([{ id, town: "Clapham", postcode: "SW1A 1AA" }], { useHome: true }));
    await post(profileForm([{ id, town: "Clapham", postcode: "SW1A 1AA" }], { remove: id }));

    const unpublish = await post(profileForm([], { useHome: false }));
    expect(where(unpublish)).toBe("/account/profile?wlerror=home_would_unlist#practice");
  });

  it("ignores an id that is not one of theirs", async () => {
    // The ids come from the form. The save reads the member's own rows first and
    // writes only to those, so a forged id is skipped rather than probing
    // somebody else's address through the service's error messages.
    const [other] = await db
      .insert(schema.members)
      .values({ email: "other@example.org", firstName: "Otto", lastName: "Other", postcode: "SW1A 1AA" })
      .returning({ id: schema.members.id });
    const theirs = await work.addWorkLocation({ id: other!.id, role: "member" } as never, other!.id, { town: "Hove" });
    if (!theirs.ok) throw new Error("fixture address refused");

    const res = await post(profileForm([{ id: theirs.id, town: "Hijacked" }]));

    expect((await work.listWorkLocations(other!.id))[0]?.town).toBe("Hove");
    expect(where(res)).toBe("/account/profile?saved=1");
  });

  it("still refuses a card the member emptied themselves", async () => {
    // The other side of that line: present-and-blank is a real answer, and an
    // address with neither a postcode nor a town places nobody.
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });

    const res = await post(profileForm([{ id, town: "", postcode: "" }]));

    expect(where(res)).toBe("/account/profile?wlerror=no_place#practice");
    expect((await stored(id))?.town).toBe("Clapham");
  });

  it("leaves every address alone when the cards were not on the page", async () => {
    // The guard the profile's own markers have carried all along: a post without
    // it is a question that was never put, not every address cleared. A member
    // whose tier carries no listing at all renders none of this section, and so
    // does any other form that ever posts to this route.
    const id = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const bare = new FormData();
    bare.set("bio", "Still here.");

    await post(bare);

    expect((await stored(id))?.town).toBe("Clapham");
  });

  it("🛑 lets an opted-out member remove an address without wiping their listing fields", async () => {
    // An opted-out member's page shows the address list but no listing fields,
    // so pressing Remove posts a form in which every one of those is absent.
    // Absent is not empty: the profile they might list again with is kept.
    await db
      .update(schema.members)
      .set({
        directoryOptIn: false,
        accreditation: "UKCP",
        registeredWith: [{ body: "UKCP" }, { body: "BACP", number: "123" }],
        memberOf: [{ body: "PINK" }],
        tradingName: "Riverside Therapy",
        website: "https://riverside.example.org",
        languages: "Welsh",
        clientTypes: ["Adults"],
        areasOfExperience: ["Bereavement"],
        alsoTrainedIn: ["Gestalt"],
        specialistTrainings: ["Hypnotherapy"],
      })
      .where(eq(schema.members.id, memberId));
    const keep = await addAddress({ town: "Clapham", postcode: "SW1A 1AA" });
    const drop = await addAddress({ town: "Soho" });

    // Exactly what an opted-out member's page posts: the cards, no listing half.
    const res = await post(profileForm([{ id: keep, town: "Clapham", postcode: "SW1A 1AA" }, { id: drop, town: "Soho" }], {
      remove: drop,
      listingFields: false,
    }));

    expect(where(res)).toBe("/account/profile?wlsaved=removed#practice");
    expect((await work.listWorkLocations(memberId)).map((w) => w.id)).toEqual([keep]);

    const [m] = await db
      .select({
        accreditation: schema.members.accreditation,
        registeredWith: schema.members.registeredWith,
        memberOf: schema.members.memberOf,
        tradingName: schema.members.tradingName,
        website: schema.members.website,
        languages: schema.members.languages,
        clientTypes: schema.members.clientTypes,
        areasOfExperience: schema.members.areasOfExperience,
        alsoTrainedIn: schema.members.alsoTrainedIn,
        specialistTrainings: schema.members.specialistTrainings,
      })
      .from(schema.members)
      .where(eq(schema.members.id, memberId));
    expect(m?.accreditation).toBe("UKCP");
    expect(m?.registeredWith).toEqual([{ body: "UKCP" }, { body: "BACP", number: "123" }]);
    expect(m?.memberOf).toEqual([{ body: "PINK" }]);
    expect(m?.tradingName).toBe("Riverside Therapy");
    expect(m?.website).toBe("https://riverside.example.org");
    expect(m?.languages).toBe("Welsh");
    expect(m?.clientTypes).toEqual(["Adults"]);
    expect(m?.areasOfExperience).toEqual(["Bereavement"]);
    expect(m?.alsoTrainedIn).toEqual(["Gestalt"]);
    expect(m?.specialistTrainings).toEqual(["Hypnotherapy"]);
  });
});
