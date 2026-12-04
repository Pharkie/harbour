
import { and, asc, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { auditLog, emailSuppressions, memberships, membershipTiers, memberWorkLocations, members } from "../db/schema/index.js";
import { addressMessage } from "../lib/address-messages.js";
import { ACCESS_OPTIONS } from "../lib/directory-fields.js";
import { emailCategoryLabel, isMemberSelectable, MEMBER_EMAIL_CATEGORIES } from "../lib/email-prefs.js";
import { EMAIL_SENDERS } from "../lib/email-senders.js";
import { baseUrl } from "../lib/env.js";
import { londonDayKey, longDayKey } from "../lib/format.js";
import { UUID_RE } from "../lib/ids.js";
import { renewalDayKey } from "../lib/member-admin.js";
import { ANOTHER_REGISTER, BODY_NAME_MAX, cleanRegisteredWith, CLIENT_TYPE_OPTIONS, MEMBERSHIP_BODIES, membershipsShown, OTHER_MEMBERSHIP, REGISTER_NUMBER_MAX, REGISTERS, registersShown, registerWords, SETTING_OPTIONS, WORK_TYPE_OPTIONS } from "../lib/member-options.js";
import { STATUS_FOLLOWS_STRIPE, STRIPE_ENDS_STATUSES, stripeCollects } from "../lib/member-status.js";
import { normaliseWebsites, websiteList, websiteProblems } from "../lib/membertext.js";
import { isDayKey } from "../lib/registration-cycle.js";
import { canListInDirectory, directoryBlockReason, isStorablePostcode, MAX_WORK_LOCATIONS, normalisePostcode } from "../lib/work-locations.js";
import { assertVisible, keyWords, linksIn, lookalikesIn, phonesIn, QUOTED } from "./agent-changes.js";
import { countRead, personOf } from "./agent-people-changes.js";
import { recordAudit } from "./audit.js";
import { can } from "../lib/capabilities.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { currentMembershipFirst } from "./membership-check.js";

// PEOPLE'S HELD CHANGES TO ONE PERSON (phase 3a): their membership's status
// and renewal date (`set_membership_dates`), their Find a therapist listing
// (`update_listing`), opting them out of email (`unsubscribe_person`), and a
// note to them (`message_person`). Built as the merge and archive are
// (services/agent-people-changes.ts):
//
//   assert…   the screen's own gate, then everything that would refuse the
//             change, run before the hold (services/agent-people-holds.ts
//             `check`) and again when it runs;
//   …Subject  what the owner reads, from Harbour's own records, bound to a
//             SNAPSHOT of what it was asked about;
//   …ForKey   the change itself, through the service the record's own screen
//             calls, as the key's actor, audited "via key".
//
// 🛑 A KEY NEVER OPTS ANYONE IN AND NEVER PUTS A LISTING UP: both are the
// member's own (a recorded refusal outranks any default). A key mails only a
// person whose address is shown to be theirs (`assertMailable`).

const personInHarbour = (id: string): string => `${baseUrl()}/admin/people/${id}`;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** The person, counted as read and on file, or refused. */
export async function onFile(actor: Actor, memberId: string) {
  if (!UUID_RE.test(memberId)) throw new ServiceError("not_found", "No such person.");
  await countRead(actor, [memberId]);
  const person = await personOf(memberId);
  if (!person) throw new ServiceError("not_found", "No such person.");
  return person;
}

/**
 * Refuse, before the hold, words a key wrote that the owner could not read as
 * they will be kept or sent: a hidden character (against what the field holds
 * now), more than `most` characters, a link or web address, or a word mixing
 * alphabets, or a phone number it didn't hold.
 */
export function assertKeyText(field: string, before: string, text: string, most: number, where: string): void {
  assertVisible(field, before, text);
  if (text.length > most) throw new ServiceError("invalid", `The ${field} is too long: ${most.toLocaleString("en-GB")} characters at most, or ${where}.`);
  if (linksIn(text).size > 0) throw new ServiceError("invalid", `A key can't put a link or web address in the ${field}: ${where}.`);
  if (lookalikesIn(text).size > 0) throw new ServiceError("invalid", `A key can't put a word that mixes alphabets, or one in punycode, in the ${field}: ${where}.`);
  const had = phonesIn(before);
  if ([...phonesIn(text)].some((n) => !had.has(n))) throw new ServiceError("invalid", `A key can't add a phone number to the ${field}: ${where}.`);
}

// ── A membership's status and renewal date ───────────────────────────────────

export const STORED_STATUSES = ["pending", "active", "lapsed", "cancelled"] as const;
type StoredStatus = (typeof STORED_STATUSES)[number];
const isStoredStatus = (v: unknown): v is StoredStatus => typeof v === "string" && (STORED_STATUSES as readonly string[]).includes(v);

/** The membership the record shows (`updateMember` reads the same row). */
export async function shownMembership(memberId: string) {
  const [ms] = await db
    .select({
      id: memberships.id,
      status: memberships.status,
      renewalType: memberships.renewalType,
      stripeSubscriptionId: memberships.stripeSubscriptionId,
      cancelAt: memberships.cancelAt,
      currentPeriodEnd: memberships.currentPeriodEnd,
      tier: membershipTiers.name,
      tierLists: membershipTiers.directoryListingIncluded,
    })
    .from(memberships)
    .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
    .where(eq(memberships.memberId, memberId))
    .orderBy(currentMembershipFirst(new Date()))
    .limit(1);
  return ms ?? null;
}

type DatesPlan = { person: NonNullable<Awaited<ReturnType<typeof personOf>>>; status: StoredStatus | null; renewal: string | null };

/**
 * May `actor` set this membership's status or renewal date, as asked? People
 * at Edit and the record's Membership at Edit, as its Membership panel. Then a
 * record on file, not archived, with a membership, and a change to it. Ending
 * a membership Stripe is still charging is refused, as on the screen.
 */
export async function assertMembershipDates(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<DatesPlan & { ms: NonNullable<Awaited<ReturnType<typeof shownMembership>>> }> {
  assertSection(actor, "people", "write");
  assertCan(actor, "person.membership", "edit");
  const status = body.status;
  const renewal = body.renewal_date;
  if (status === undefined && renewal === undefined) throw new ServiceError("invalid", "Give a status, a renewal date or both.");
  if (status !== undefined && !isStoredStatus(status)) throw new ServiceError("invalid", "That isn't a membership status: pending, active, lapsed or cancelled.");
  if (renewal !== undefined && !(typeof renewal === "string" && isDayKey(renewal))) throw new ServiceError("invalid", "The renewal date isn't a date (YYYY-MM-DD).");
  const person = await onFile(actor, memberId);
  if (person.filingState === "archived") throw new ServiceError("invalid", "This record is archived.");
  const ms = await shownMembership(memberId);
  if (!ms) throw new ServiceError("invalid", `They have no membership to change. Open them in Harbour: ${personInHarbour(memberId)}`);
  const newStatus = isStoredStatus(status) && status !== ms.status ? status : null;
  const shown = ms.currentPeriodEnd ? renewalDayKey(ms.currentPeriodEnd) : "";
  const newDate = typeof renewal === "string" && renewal !== shown ? renewal : null;
  if (!newStatus && !newDate) throw new ServiceError("invalid", "That is their membership as it stands: nothing would change.");
  if (newStatus && STRIPE_ENDS_STATUSES.includes(newStatus) && stripeCollects(ms)) throw new ServiceError("invalid", `${STATUS_FOLLOWS_STRIPE} With a key, that is turn_off_auto_renewal.`);
  // Back to pending, Stripe would still charge the card on its own date.
  if (newStatus === "pending" && stripeCollects(ms)) throw new ServiceError("invalid", `It renews by card, so Stripe would still charge it. Change it in Harbour, signed in: ${personInHarbour(memberId)}`);
  // 🛑 THE RENEWAL DATE DRIVES THE JOBS: the reminders, and the nightly lapse
  // 30 days past it, which cancels any Stripe subscription and emails them. A
  // key moves no date Stripe charges on, and none into the past.
  if (newDate && stripeCollects(ms)) throw new ServiceError("invalid", `It renews by card, so Stripe sets the renewal date. Change it in Harbour, signed in: ${personInHarbour(memberId)}`);
  if (newDate && newDate <= londonDayKey(new Date())) throw new ServiceError("invalid", `A key sets only a renewal date still to come. Set a past one in Harbour, signed in: ${personInHarbour(memberId)}`);
  // Made active over a renewal date already gone, the nightly lapse would end it again.
  if (newStatus === "active" && !newDate && shown && shown <= londonDayKey(new Date())) throw new ServiceError("invalid", `Its renewal date, ${longDayKey(shown)}, has passed: give a renewal date still to come in the same call.`);
  // 🛑 A REMINDER THE CHANGE BRINGS DUE WITHIN A DAY IS HARBOUR'S ALONE
  // (services/agent-soon-email.ts): the daily run would send it before the
  // owner could read the change.
  const { HarboursAlone, membershipEmailSoon, SOON_EMAIL_HOURS } = await import("./agent-soon-email.js");
  const asIf = { membershipId: ms.id, status: newStatus ?? ms.status, currentPeriodEnd: newDate ? new Date(`${newDate}T00:00:00Z`) : ms.currentPeriodEnd };
  if (await membershipEmailSoon(asIf)) throw new HarboursAlone({ what: `have Harbour send an email within ${SOON_EMAIL_HOURS} hours`, where: "On their record in Harbour, People, Membership" });
  return { person, ms, status: newStatus, renewal: newDate };
}

/** Set them, as the owner allowed: the record's Membership panel's own save. */
export async function membershipDatesForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<DatesPlan> {
  const plan = await assertMembershipDates(actor, memberId, body);
  const { updateMember } = await import("./members.js");
  const r = await updateMember(actor, memberId, { ...(plan.status ? { storedStatus: plan.status } : {}), ...(plan.renewal ? { renewalDate: plan.renewal } : {}) });
  if (!r) throw new ServiceError("not_found", "No such person.");
  return { person: plan.person, status: plan.status, renewal: plan.renewal };
}

// ── A Find a therapist listing ───────────────────────────────────────────────

/** `update_listing`'s fields, by the `MemberUpdate` field each sets, and how
 *  the owner's card names each. */
export const LISTING_ARGS = {
  registered_with: { field: "registeredWith", label: "Registered with" },
  member_of: { field: "memberOf", label: "Member of" },
  about: { field: "bio", label: "About them" },
  trading_name: { field: "tradingName", label: "the trading name" },
  websites: { field: "website", label: "the websites" },
  languages: { field: "languages", label: "the languages" },
  settings: { field: "settings", label: "Where they see clients" },
  client_types: { field: "clientTypes", label: "Who they work with" },
  work_types: { field: "workTypes", label: "What they offer" },
} as const;
type ListingArg = keyof typeof LISTING_ARGS;
const TEXT_ARGS: ListingArg[] = ["about", "trading_name", "languages"];
const LIST_ARGS: Record<"settings" | "client_types" | "work_types", string[]> = { settings: SETTING_OPTIONS, client_types: CLIENT_TYPE_OPTIONS, work_types: WORK_TYPE_OPTIONS };

/** The most of About them a key writes in one call: shown whole to its owner. */
export const ABOUT_MOST = 2_000;

type LocationIn = { label?: string; address_line?: string; town?: string; postcode?: string; access?: string[] };
type LocationChange = LocationIn & { id: string };
const asLocations = (v: unknown): LocationIn[] => (Array.isArray(v) ? (v as LocationIn[]) : []);
const asChanges = (v: unknown): LocationChange[] => (Array.isArray(v) ? (v as LocationChange[]) : []);
const asIds = (v: unknown): string[] => (Array.isArray(v) ? v.filter((i): i is string => typeof i === "string") : []);

/** The listing as the record holds it. */
async function listingOf(memberId: string) {
  const [row] = await db
    .select({
      registeredWith: members.registeredWith,
      memberOf: members.memberOf,
      ukcpNumber: members.ukcpNumber,
      ukcpRegistered: members.ukcpRegistered,
      bio: members.bio,
      tradingName: members.tradingName,
      website: members.website,
      languages: members.languages,
      settings: members.settings,
      clientTypes: members.clientTypes,
      workTypes: members.workTypes,
      optedIn: members.directoryOptIn,
      useHome: members.directoryUseHomeAddress,
    })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!row) return null;
  const locations = await db
    .select({ id: memberWorkLocations.id, label: memberWorkLocations.label, addressLine: memberWorkLocations.addressLine, town: memberWorkLocations.town, postcode: memberWorkLocations.postcode, access: memberWorkLocations.accessFeatures })
    .from(memberWorkLocations)
    .where(eq(memberWorkLocations.memberId, memberId))
    .orderBy(asc(memberWorkLocations.sortOrder), asc(memberWorkLocations.id));
  return { ...row, locations };
}
type Listing = NonNullable<Awaited<ReturnType<typeof listingOf>>>;

/** A list as the owner reads it: "UKCP, through the <short name> · BACP 123456". */
const registersText = (v: unknown, held: { ukcpNumber?: string | null; ukcpRegistered: boolean }): string => {
  const list = cleanRegisteredWith(v);
  const ukcp = list.find((r) => r.body === "UKCP")?.number ?? held.ukcpNumber;
  return registersShown(list, { ukcpNumber: ukcp, ukcpRegistered: held.ukcpRegistered }).map(registerWords).join(" · ");
};
const membershipsText = (v: unknown): string => membershipsShown(v).map((m) => m.label).join(", ");

const fieldText = (listing: Listing, arg: ListingArg): string => {
  if (arg === "registered_with") return registersText(listing.registeredWith, listing);
  if (arg === "member_of") return membershipsText(listing.memberOf);
  const v = listing[LISTING_ARGS[arg].field as keyof Listing];
  return Array.isArray(v) ? (v as string[]).join(", ") : typeof v === "string" ? v : "";
};

/** Where a place is placed by: a UK postcode or a town (services/work-locations.ts). */
function placeRefusal(loc: { town?: string | null; postcode?: string | null }): string | null {
  const postcode = normalisePostcode(loc.postcode ?? "");
  if (postcode && isStorablePostcode(postcode)) return null;
  if ((loc.town ?? "").trim()) return null;
  return addressMessage((loc.postcode ?? "").trim() ? "invalid_postcode" : "no_place") ?? "That address couldn't be saved.";
}

/** The words of one address a key gave: each checked as the key's own. */
function assertLocationWords(loc: LocationIn, where: string): void {
  for (const [field, v] of [["address's label", loc.label], ["address line", loc.address_line], ["town", loc.town], ["postcode", loc.postcode]] as const) {
    if (v !== undefined) assertKeyText(field, "", v, 200, where);
  }
  if (loc.access && loc.access.some((a) => !ACCESS_OPTIONS.includes(a))) throw new ServiceError("invalid", `Access is any of: ${ACCESS_OPTIONS.join(", ")}.`);
}

/**
 * May `actor` change this person's Find a therapist listing, as asked? People
 * at Edit and the record's Find a therapist listing at Edit, as the record's
 * Listing screen and its addresses panel. Then a record on file, not archived,
 * and every word the key gives checked as its own: no hidden character, no
 * link but in the websites (each one the public can reach), no option the
 * screen doesn't offer, and addresses Harbour can place. A change that would
 * leave a listed person with nowhere to be found is refused, as on the screen.
 */
export async function assertListing(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: NonNullable<Awaited<ReturnType<typeof personOf>>>; listing: Listing }> {
  assertSection(actor, "people", "write");
  assertCan(actor, "person.listing", "edit");
  const fields = (Object.keys(LISTING_ARGS) as ListingArg[]).filter((a) => body[a] !== undefined);
  const adds = asLocations(body.add_locations);
  const changes = asChanges(body.change_locations);
  const removes = asIds(body.remove_location_ids);
  const useHome = typeof body.publish_own_address === "boolean" ? body.publish_own_address : null;
  if (fields.length === 0 && adds.length === 0 && changes.length === 0 && removes.length === 0 && useHome === null) throw new ServiceError("invalid", "Name at least one thing to change.");
  const person = await onFile(actor, memberId);
  if (person.filingState === "archived") throw new ServiceError("invalid", "This record is archived.");
  const listing = (await listingOf(memberId))!;
  const where = `change it on their listing in Harbour, signed in: ${personInHarbour(memberId)}`;
  // 🛑 THEIR OWN TOWN GOES PUBLIC: its words are checked as a key's, wherever they came from.
  if (useHome === true && !listing.useHome) {
    const home = (await homeAddressOf(memberId))!;
    for (const [field, v] of [["town", home.town], ["postcode", home.postcode], ["country", home.country]] as const) {
      if (v) assertKeyText(field, "", v, 200, `change it on their record in Harbour, signed in: ${personInHarbour(memberId)}`);
    }
  }

  // The two lists: their own bodies only, and the typed names and numbers
  // checked as the key's words.
  for (const [arg, keys] of [["registered_with", [...REGISTERS.map((r) => r.key), ANOTHER_REGISTER]], ["member_of", [...MEMBERSHIP_BODIES.map((m) => m.key), OTHER_MEMBERSHIP]]] as const) {
    const v = body[arg];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "object" || x == null || !(keys as readonly string[]).includes(String((x as { body?: unknown }).body)))) {
      throw new ServiceError("invalid", `${arg} is a list of {body}, each one of: ${keys.join(", ")}.`);
    }
    for (const x of v as { number?: unknown; name?: unknown }[]) {
      for (const [what, t, most] of [["register number", x.number, REGISTER_NUMBER_MAX], ["body's name", x.name, BODY_NAME_MAX]] as const) {
        if (t === undefined) continue;
        if (typeof t !== "string") throw new ServiceError("invalid", `A ${what} is text.`);
        assertKeyText(what, "", t, most, where);
      }
    }
  }
  for (const arg of TEXT_ARGS) {
    const v = body[arg];
    if (v === undefined) continue;
    if (typeof v !== "string") throw new ServiceError("invalid", `${arg} is text.`);
    assertKeyText(LISTING_ARGS[arg].label.replace(/^the /, ""), fieldText(listing, arg), v, arg === "about" ? ABOUT_MOST : QUOTED, where);
  }
  for (const [arg, options] of Object.entries(LIST_ARGS) as [keyof typeof LIST_ARGS, string[]][]) {
    const v = body[arg];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !options.includes(x))) throw new ServiceError("invalid", `${arg} is any of: ${options.join(", ")}.`);
    if (arg === "settings" && v.length === 0) throw new ServiceError("invalid", "Say where they see clients: In person, Online or both.");
  }
  const websites = str(body.websites);
  if (body.websites !== undefined && websites === undefined) throw new ServiceError("invalid", "websites is text.");
  if (websites !== undefined) {
    // 🛑 CHECKED AS STORED: the save decodes it (`normaliseWebsites`), so
    // "%D0%B0" would land a Cyrillic а and "%E2%80%AE" a direction override.
    const stores = normaliseWebsites(websites) ?? "";
    assertVisible("websites", listing.website ?? "", stores);
    if (websites.length > 1_000) throw new ServiceError("invalid", "The websites are too long: 1,000 characters at most.");
    if (lookalikesIn(stores).size > 0) throw new ServiceError("invalid", `A key can't give a website that mixes alphabets, or one in punycode: ${where}.`);
    const stored = new Set(websiteList(listing.website ?? "").map((u) => u.toLowerCase()));
    const bad = websiteProblems(websites).filter((p) => !stored.has(p.url.toLowerCase()));
    if (bad.length > 0) throw new ServiceError("invalid", `That website isn't one Harbour can list: ${keyWords(bad[0]!.url)}.`);
  }

  const theirs = new Set(listing.locations.map((l) => l.id));
  for (const id of [...removes, ...changes.map((c) => c.id)]) {
    if (!UUID_RE.test(id) || !theirs.has(id)) throw new ServiceError("invalid", "Name their addresses by the ids in get_person's listing section: that one isn't theirs.");
  }
  if (new Set(removes).size !== removes.length || changes.some((c) => removes.includes(c.id))) throw new ServiceError("invalid", "Name each address once.");
  for (const loc of adds) {
    assertLocationWords(loc, where);
    const refused = placeRefusal(loc);
    if (refused) throw new ServiceError("invalid", refused);
  }
  for (const c of changes) {
    assertLocationWords(c, where);
    const now = listing.locations.find((l) => l.id === c.id)!;
    const refused = placeRefusal({ town: c.town ?? now.town, postcode: c.postcode ?? now.postcode });
    if (refused) throw new ServiceError("invalid", refused);
  }
  const count = listing.locations.length - removes.length + adds.length;
  if (count > MAX_WORK_LOCATIONS) throw new ServiceError("invalid", addressMessage("too_many") ?? `At most ${MAX_WORK_LOCATIONS} addresses.`);
  if (listing.optedIn) {
    const { directoryPlacement } = await import("./work-locations.js");
    const p = await directoryPlacement(memberId);
    const after = { ...p, useHome: useHome ?? p.useHome, workLocationCount: count };
    if (!canListInDirectory(after)) throw new ServiceError("invalid", directoryBlockReason(after) ?? "That would leave them listed with no address.");
  }
  return { person, listing };
}

/** The address a person gives as their own: the one a listing publishes. */
async function homeAddressOf(memberId: string) {
  const [row] = await db.select({ town: members.town, postcode: members.postcode, country: members.country, placedCountry: members.placedCountry }).from(members).where(eq(members.id, memberId)).limit(1);
  return row ?? null;
}

/** Change it, as the owner allowed: the listing's own save, then each address
 *  through the record's addresses panel, each audited as that panel's are.
 *  🛑 ALL OR NOTHING BY CHECKING FIRST: `assertListing` makes every refusal
 *  these services can make (a place, the count, the listing left nowhere, a
 *  website) before anything is written, and the steps run in an order whose
 *  every stage is as findable as the end. A failed geocode refuses nothing:
 *  the address is stored unplaced, as on the screen. */
export async function listingForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: NonNullable<Awaited<ReturnType<typeof personOf>>>; listed: boolean }> {
  const { person, listing } = await assertListing(actor, memberId, body);
  const update = Object.fromEntries((Object.keys(LISTING_ARGS) as ListingArg[]).flatMap((a) => (body[a] !== undefined ? [[LISTING_ARGS[a].field, body[a]]] : [])));
  if (Object.keys(update).length > 0) {
    const { updateMember } = await import("./members.js");
    if (!(await updateMember(actor, memberId, update))) throw new ServiceError("not_found", "No such person.");
  }
  const places = await import("./work-locations.js");
  const failed = (reason: string | undefined, message?: string) => new ServiceError("invalid", message ?? addressMessage(reason) ?? "That address couldn't be saved.");
  // Adds before removals, so a listed person always has somewhere to be.
  for (const loc of asLocations(body.add_locations)) {
    const r = await places.addWorkLocation(actor, memberId, { label: loc.label, addressLine: loc.address_line, town: loc.town, postcode: loc.postcode, accessFeatures: loc.access });
    if (!r.ok) throw failed(r.reason);
    await places.auditAddressEdit(actor, memberId, "workLocations");
  }
  for (const c of asChanges(body.change_locations)) {
    const r = await places.updateWorkLocation(actor, c.id, { label: c.label, addressLine: c.address_line, town: c.town, postcode: c.postcode, accessFeatures: c.access });
    if (!r.ok) throw failed(r.reason);
    await places.auditAddressEdit(actor, memberId, "workLocations");
  }
  if (typeof body.publish_own_address === "boolean") {
    const r = await places.setUseHomeAddress(actor, memberId, body.publish_own_address);
    if (!r.ok) throw failed(r.reason, r.message);
    if (r.changed) await places.auditAddressEdit(actor, memberId, "directoryUseHomeAddress");
  }
  for (const id of asIds(body.remove_location_ids)) {
    const r = await places.removeWorkLocation(actor, id);
    if (!r.ok) throw failed(r.reason, "message" in r ? r.message : undefined);
    await places.auditAddressEdit(actor, memberId, "workLocations");
  }
  return { person, listed: listing.optedIn };
}

// ── A listed person's own address (update_contact_details) ───────────────────

const ADDRESS_ARGS = { address: "address", address_line_2: "addressLine2", town: "town", postcode: "postcode", country: "country" } as const;

/** Whether this person's own town, postcode and country are what their Find
 *  a therapist listing shows, now or once they are listed: they publish their
 *  own address, and their listing may show without their choosing it again
 *  (`listingMayShow`: opted in, or last switched off by someone else). */
export async function addressIsPublic(memberId: string): Promise<boolean> {
  if (!UUID_RE.test(memberId)) return false;
  const [row] = await db.select({ id: members.id }).from(members).where(and(eq(members.id, memberId), eq(members.directoryUseHomeAddress, true))).limit(1);
  if (!row) return false;
  const { listingMayShow } = await import("./person-public-name.js");
  return listingMayShow(memberId);
}

/** Every address word a key writes, held or not, checked as update_listing's
 *  are: no link, phone number, hidden character or word mixing alphabets. A
 *  listing may publish them later (`publish_own_address`). */
export async function assertAddressWords(actor: Actor, memberId: string | null, body: Record<string, unknown>): Promise<void> {
  const where = memberId ? `change it on their record in Harbour, signed in: ${personInHarbour(memberId)}` : `add them in Harbour, signed in: ${baseUrl()}/admin/people`;
  // 🛑 COMPARED WITH WHAT IS STORED ONLY FOR A KEY THAT MAY READ IT: this runs
  // before the key's permissions are checked, so a refusal would otherwise
  // tell a key without Home address and phone what the address holds.
  const [row] = memberId && UUID_RE.test(memberId) && can(actor, "person.contact", "read") ? await db.select({ address: members.address, addressLine2: members.addressLine2, town: members.town, postcode: members.postcode, country: members.country }).from(members).where(eq(members.id, memberId)).limit(1) : [];
  for (const [arg, field] of Object.entries(ADDRESS_ARGS)) {
    const v = body[arg];
    // Against what it holds now: a line resent unchanged is not the key's.
    if (typeof v === "string") assertKeyText(arg.replace(/_/g, " "), row?.[field] ?? "", v, 200, where);
  }
}

/** Every name a key writes, held or not, checked as an address word is: a
 *  listing may show it later, as its heading (`listingMayShow`). */
export async function assertKeyName(actor: Actor, memberId: string | null, body: Record<string, unknown>): Promise<void> {
  if (typeof body.name !== "string") return;
  // Compared with the stored name only for a key that may read it (as above).
  const [row] = memberId && UUID_RE.test(memberId) && can(actor, "person.basic", "read") ? await db.select({ fullName: members.fullName, firstName: members.firstName, lastName: members.lastName }).from(members).where(eq(members.id, memberId)).limit(1) : [];
  const before = row ? [row.fullName, row.firstName, row.lastName].filter(Boolean).join(" ") : "";
  const where = memberId ? `change it on their record in Harbour, signed in: ${personInHarbour(memberId)}` : `add them in Harbour, signed in: ${baseUrl()}/admin/people`;
  assertKeyText("name", before, body.name, 200, where);
}

/** The address words a key gives for someone whose listing publishes them;
 *  with the sign-in email in one call, refused, so each waits for the owner
 *  on a card of its own. */
export async function assertPublicAddress(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<void> {
  if (body.email != null) throw new ServiceError("invalid", "Change the sign-in email and the address their listing shows in two calls.");
  await assertAddressWords(actor, memberId, body);
}

// ── Opting a person out of email ─────────────────────────────────────────────

/** What `unsubscribe_person` opts them out of: everything, or one kind a
 *  member chooses for themselves. */
export const OPT_OUT_OF = ["all", ...MEMBER_EMAIL_CATEGORIES.map((c) => c.key)] as const;

/**
 * May `actor` opt this person out, as asked? People at Edit and the record's
 * Communications at Edit, as the record's Email preferences. Then a record on
 * file that gets what is named now. 🛑 Only ever off: opting in is theirs.
 */
export async function assertOptOut(actor: Actor, memberId: string, body: Record<string, unknown>) {
  assertSection(actor, "people", "write");
  assertCan(actor, "person.comms", "edit");
  const from = body.from;
  if (typeof from !== "string" || !(from === "all" || isMemberSelectable(from))) throw new ServiceError("invalid", `Say what to opt them out of: ${OPT_OUT_OF.join(", ")}.`);
  const person = await onFile(actor, memberId);
  const { getMemberMarketing } = await import("./email-prefs.js");
  const prefs = (await getMemberMarketing(actor, memberId))!;
  if (!prefs.optIn) throw new ServiceError("invalid", "They're opted out of all the Society's mailings already.");
  if (from !== "all" && prefs.categories[from as keyof typeof prefs.categories] === false) throw new ServiceError("invalid", `They're opted out of ${emailCategoryLabel(from)} already.`);
  return { person, from, prefs };
}

/** Opt them out, as the owner allowed: the record's Email preferences switch. */
export async function optOutForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: NonNullable<Awaited<ReturnType<typeof personOf>>>; from: string }> {
  const plan = await assertOptOut(actor, memberId, body);
  const prefs = await import("./email-prefs.js");
  if (plan.from === "all") await prefs.setMemberMarketingMaster(actor, memberId, false);
  else await prefs.setMemberEmailPref(actor, memberId, plan.from, false);
  await recordAudit({ actor, action: "member.email_opted_out", subjectId: memberId, detail: { from: plan.from === "all" ? "all mailings" : emailCategoryLabel(plan.from) } });
  return { person: plan.person, from: plan.from };
}

// ── A note to one person ─────────────────────────────────────────────────────

/** The Society mailboxes a note goes from, as the record's Email them box offers. */
export const SENDER_ADDRESSES = EMAIL_SENDERS.map((s) => s.address);
/** The most of a note a key writes: shown whole to its owner. */
export const NOTE_MOST = 4_000;
const SUBJECT_MOST = 150;

/**
 * 🛑 A KEY MAILS ONLY AN ADDRESS SHOWN TO BE THE PERSON'S. Not a record a key
 * made, nor one whose address or membership a key changed (either could make
 * an address of the key's choosing pass), and not one nobody has shown is theirs: a public
 * sign-up can name anyone's address and set a password with it, so having
 * signed in proves nothing. Someone who confirmed their address from an
 * emailed link, or holds a membership beyond a pending join, has.
 */
export async function assertMailable(memberId: string, doThis = "Write to them"): Promise<void> {
  const onScreen = `${doThis} from their record in Harbour, signed in: ${personInHarbour(memberId)}`;
  const [byKey] = await db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(and(eq(auditLog.subjectId, memberId), inArray(auditLog.action, ["member.created", "member.email_changed", "member.membership_updated"]), sql`${auditLog.detail}->>'viaKey' is not null`))
    .limit(1);
  if (byKey) throw new ServiceError("forbidden", `A key added this person, changed their address or set their membership. ${onScreen}`);
  const [confirmed] = await db.select({ id: members.id }).from(members).where(and(eq(members.id, memberId), isNotNull(members.emailVerifiedAt))).limit(1);
  if (confirmed) return;
  const [held] = await db.select({ id: memberships.id }).from(memberships).where(and(eq(memberships.memberId, memberId), ne(memberships.status, "pending"))).limit(1);
  if (!held) throw new ServiceError("forbidden", `A key writes only to someone who has confirmed their address or holds a membership. ${onScreen}`);
}

/**
 * May `actor` send this note to this person, as asked? People at Edit, as the
 * record's Email them. The key's words: a subject with no link, a message of
 * at most `NOTE_MOST` characters with no link or web address, nothing hidden
 * and no word mixing alphabets. From one of the Society's mailboxes. Then a
 * record on file, not archived, with an address that isn't bouncing, which a
 * key may mail (`assertMailable`).
 */
export async function assertMessage(actor: Actor, memberId: string, body: Record<string, unknown>) {
  assertSection(actor, "people", "write");
  const from = str(body.from) ?? "";
  const subject = (str(body.subject) ?? "").trim();
  const message = (str(body.message) ?? "").trim();
  if (!SENDER_ADDRESSES.includes(from)) throw new ServiceError("invalid", `Send it from one of the Society's mailboxes: ${SENDER_ADDRESSES.join(", ")}.`);
  if (!subject || !message) throw new ServiceError("invalid", "A subject and a message are both required.");
  const where = `write it in Harbour, signed in, on their record: ${personInHarbour(memberId)}`;
  assertKeyText("subject", "", subject, SUBJECT_MOST, where);
  assertKeyText("message", "", message, NOTE_MOST, where);
  const person = await onFile(actor, memberId);
  if (person.filingState === "archived") throw new ServiceError("invalid", "This record is archived. Reinstate it before writing to them.");
  if (!person.email) throw new ServiceError("invalid", "This person has no email address.");
  const [suppressed] = await db.select({ reason: emailSuppressions.reason }).from(emailSuppressions).where(eq(emailSuppressions.email, person.email)).limit(1);
  if (suppressed) throw new ServiceError("invalid", suppressed.reason === "complaint" ? "Their address reported the Society's mail as spam, so nothing may be sent to it." : "Their address is bouncing, so nothing may be sent to it.");
  await assertMailable(memberId);
  return { person, from, subject, message };
}

/** Send it, as the owner allowed: the record's own Email them. */
export async function messageForKey(actor: Actor, memberId: string, body: Record<string, unknown>): Promise<{ person: NonNullable<Awaited<ReturnType<typeof personOf>>>; id: string }> {
  const plan = await assertMessage(actor, memberId, body);
  const { sendDirectMessage } = await import("./communications.js");
  const sent = await sendDirectMessage(actor, memberId, { from: plan.from, subject: plan.subject, body: plan.message });
  if (!sent.delivered) throw new ServiceError("invalid", sent.reason === "not_configured" ? "Email is off here, so nothing was sent." : "The message couldn't be sent.");
  await recordAudit({ actor, action: "member.message_sent", subjectId: memberId, detail: { from: plan.from } });
  return { person: plan.person, id: sent.id };
}
