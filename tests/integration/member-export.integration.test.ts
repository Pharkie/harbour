import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getTableColumns } from "drizzle-orm";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_NAME } from "../../src/lib/org.js";

const hasDb = await testDbAvailable();

// Exporting one person's whole record (design Rev B §24, §32).
//
// THE FAILURE THIS GUARDS AGAINST IS A FILE THAT LOOKS FINE AND IS INCOMPLETE.
// The export exists so somebody can keep what is about to be destroyed — erasing
// is final, with no restore window. Two ways to fail that: a collection that
// silently returns `[]` for a member with thirteen payments, and a table the
// export never heard of (the fitness-to-practise declarations, say: the most
// sensitive data in the platform, absent from the "complete" copy). Either way
// somebody gets a plausible download, a green Activity line, and no safety net
// at all.
//
// So: every collection is asserted against a member who HAS that kind of
// record, and the required table set is DERIVED FROM THE SCHEMA ITSELF — every
// column with a foreign key to a member is decided in services/member-links.ts.
// That half needs no database, so it lives in tests/unit/member-links.test.ts,
// where `verify --fast` runs it. What stays here is the half that needs a real
// file: every section member-links.ts names is in it.

// members columns deliberately NOT in the person section. Everything else on
// the table must appear, so a new column cannot be forgotten silently.
const UNEXPORTED_MEMBER_COLUMNS: Record<string, string> = {
  archivedBy: "a STAFF member's uuid (attribution of an office action) — archivedAt/archivedReason carry the member-facing facts",
  // Harbour's own record of its last attempt to place the address on the map:
  // derived, re-created by the next geocode, and about the checker rather
  // than the person (the address itself and the placed country are exported).
  placedAttemptedAt: "when Harbour last tried to place the address — derived, re-creatable",
  placedFailure: "why the last placing attempt failed — derived, re-creatable; the address is exported",
  // A pointer to the Stripe page the last Join or Renew now opened, held only
  // so the next press can close it, and cleared once a membership activates.
  membershipCheckoutSessionId: "the open Stripe payment page's id, a transient pointer; the membership and its payments are exported",
  mergedIntoId: "set only on a merged duplicate, which is soft-deleted; a live record never carries one",
};

describe.skipIf(!hasDb)("member record export (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/member-export.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;
  let actor: { id: string; role: "superadmin" };
  let memberId: string;

  const parse = async (id: string) => {
    const file = await svc.exportMemberRecord(actor, id, new Date("2026-08-11T10:00:00Z"));
    expect(file).not.toBeNull();
    return { file: file!, data: JSON.parse(file!.json) as Record<string, unknown> };
  };

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/member-export.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    const [staff] = await db.insert(schema.members).values({ email: "office@example.org", firstName: "O", lastName: "Ffice" }).returning({ id: schema.members.id });
    actor = { id: staff!.id, role: "superadmin" };

    const [tier] = await db.insert(schema.membershipTiers).values({ slug: "uk", name: "UK", pricePennies: 5000, billingInterval: "year" }).returning({ id: schema.membershipTiers.id });
    const [m] = await db
      .insert(schema.members)
      .values({
        email: "ada@example.org",
        firstName: "Ada",
        lastName: "Lovelace",
        phone: "0123",
        address: "12 Odos Athinas",
        town: "Athens",
        country: "Greece",
        directoryOptIn: true,
        // Columns an export can easily miss — every one seeded so an
        // empty-but-present key can't pass.
        bio: "Existential therapist practising in Athens",
        workEmail: "practice@ada.example.org",
        tradingName: "Lovelace Therapy",
        website: "https://ada.example.org",
        languages: "English, Greek",
        settings: ["online"],
        clientTypes: ["adults"],
        workTypes: ["therapy"],
        ukcpRegistered: true,
        avatarPath: "avatars/ada.jpg",
        marketingOptInAt: new Date("2026-01-05T00:00:00Z"),
        marketingOptInSource: "signup form",
        stripeCustomerId: "cus_TESTADA",
        latitude: 37.98,
        longitude: 23.72,
      })
      .returning({ id: schema.members.id });
    memberId = m!.id;

    // A record with something in EVERY collection the file claims to carry.
    await db.insert(schema.memberships).values({ memberId, tierId: tier!.id, status: "active", startedAt: new Date("2020-01-01T00:00:00Z") });
    await db.insert(schema.membershipPeriods).values({ memberId, tierId: tier!.id, startedAt: new Date("2015-01-01T00:00:00Z"), endedAt: new Date("2016-01-01T00:00:00Z"), endedReason: "expired", source: "wp-import" });
    await db.insert(schema.contributions).values([
      { memberId, type: "subscription", amountPennies: 5000, status: "succeeded" },
      { memberId, type: "donation", amountPennies: 2500, status: "succeeded" },
    ]);
    await db.insert(schema.memberNotes).values({ memberId, body: "Rang about her renewal", author: "Ruth" });
    await db.insert(schema.memberCommunications).values({ memberId, channel: "email", kind: "direct", subject: "Your renewal", body: "…" });
    const [ev] = await db
      .insert(schema.events)
      .values({ slug: "conf-2026", title: "Annual Conference", startsAt: new Date("2026-05-01T09:00:00Z") })
      .returning({ id: schema.events.id });
    await db.insert(schema.eventPeople).values({ role: "host" as const, eventId: ev!.id, memberId, position: 0 });
    await db.insert(schema.eventTickets).values({ eventId: ev!.id, memberId, attended: true });
    await db.insert(schema.cpdCertificateNumbers).values({ eventId: ev!.id, memberId, year: 2026, seq: 1, number: "ORG/2026/0001" });

    // Practice address with NO postcode (Athens) — the international case the
    // platform once broke three ways at once.
    await db.insert(schema.memberWorkLocations).values({ memberId, label: "Athens practice", addressLine: "12 Odos Athinas", town: "Athens" });
    await db.insert(schema.memberEmailPrefs).values({ memberId, category: "events" });

    // Campaign delivery history (email_recipients — the SES lifecycle rows).
    const [campaign] = await db.insert(schema.emailCampaigns).values({ subject: "March newsletter" }).returning({ id: schema.emailCampaigns.id });
    await db.insert(schema.emailRecipients).values({ campaignId: campaign!.id, memberId, email: "ada@example.org", status: "delivered", sentAt: new Date("2026-03-01T09:00:00Z") });

    // The annual UKCP registration renewal — the most sensitive data held.
    const [sub] = await db
      .insert(schema.accreditationSubmissions)
      .values({
        memberId,
        year: 2026,
        status: "submitted",
        insuranceProvider: "Howden",
        insurancePolicyNo: "POL-12345",
        privateClientHours: 120.5,
        declComplaints: true,
        declComplaintsDetail: "One complaint, resolved March 2025",
        declDisciplined: false,
        declCriminal: false,
        declSuspended: false,
        feeAmountPennies: 4000,
      })
      .returning({ id: schema.accreditationSubmissions.id });
    await db.insert(schema.cpdEntries).values({ submissionId: sub!.id, activityType: 1, hours: 6, description: "Existential supervision workshop" });
    await db.insert(schema.supervisionArrangements).values({ submissionId: sub!.id, supervisorName: "Prof S. Visor", totalHours: 24, frequency: "monthly", confirmationToken: "LIVE-SUPERVISOR-TOKEN-abc123" });
    await db.insert(schema.accreditationReviews).values({ submissionId: sub!.id, officerId: actor.id, decision: "queried", note: "Please attach the insurance certificate", emailSubject: "Your registration renewal", emailBody: "We need one more thing…" });
    await db.insert(schema.accreditationAdminItems).values({ submissionId: sub!.id, authorId: actor.id, visibleToMember: true, body: "Certificate filed on the member's behalf" });

    // Committee, affiliations, journal editing, archive reviewing, authorship.
    const [position] = await db.insert(schema.committeePositions).values({ title: "Treasurer" }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values({ positionId: position!.id, memberId, termStart: "2023-01-01" });
    const [institution] = await db.insert(schema.institutions).values({ name: "Regent's University" }).returning({ id: schema.institutions.id });
    await db.insert(schema.memberAffiliations).values({ memberId, institutionId: institution!.id, kind: "trained" });
    const [issue] = await db.insert(schema.journalIssues).values({ slug: "vol-37-no-2", volume: 37, number: 2, title: "July 2026" }).returning({ id: schema.journalIssues.id });
    await db.insert(schema.journalIssueEditors).values({ issueId: issue!.id, memberId, name: "Ada Lovelace" });
    const [article] = await db.insert(schema.journalArticles).values({ title: "Notes on Finitude", slug: "notes-on-finitude" }).returning({ id: schema.journalArticles.id });
    const [author] = await db.insert(schema.journalAuthors).values({ memberId, name: "Ada Lovelace" }).returning({ id: schema.journalAuthors.id });
    await db.insert(schema.articleAuthors).values({ articleId: article!.id, authorId: author!.id, position: 1 });
    await db.insert(schema.archiveReviews).values({ articleId: article!.id, reviewerId: memberId, reviewerName: "Ada Lovelace", decision: "approved" });

    // Auth material that must NEVER appear in the file (asserted below).
    await db.insert(schema.authCredentials).values({ memberId, type: "password", hashedPassword: "argon2id-FAKE-HASH-must-not-export" });
  });

  // ─── The coverage map, against a real file ────────────────────────────────

  it("produces every section services/member-links.ts names", async () => {
    const { MEMBER_LINKS } = await import("../../src/services/member-links.js");
    const { data } = await parse(memberId);
    for (const [ref, link] of Object.entries(MEMBER_LINKS)) {
      if (!("section" in link)) continue;
      expect(data[link.section], `member-links.ts says "${ref}" lives in section "${link.section}", but the export produced no such key`).toBeDefined();
    }
  });

  it("exports every column on the members table, or names why not", async () => {
    const { data } = await parse(memberId);
    const person = data.person as Record<string, unknown>;
    for (const column of Object.keys(getTableColumns(schema.members))) {
      if (UNEXPORTED_MEMBER_COLUMNS[column] !== undefined) {
        expect(person, `members.${column} is on the exclusion list but the export carries it anyway — remove it from one side`).not.toHaveProperty(column);
        continue;
      }
      expect(
        Object.prototype.hasOwnProperty.call(person, column),
        `members.${column} exists in the schema but not in the export's person section — the copy is incomplete (add it, or justify excluding it in UNEXPORTED_MEMBER_COLUMNS)`,
      ).toBe(true);
    }
  });

  // ─── Every collection carries real rows ───────────────────────────────────

  it("CARRIES THE RECORD, not an empty shell", async () => {
    const { data } = await parse(memberId);
    // Each of these was populated above. A zero here means the export would hand
    // somebody a file that looks complete and has lost the thing they needed.
    const counts: [string, number][] = [
      ["payments", 2],
      ["officeNotes", 1],
      ["communications", 1],
      ["events", 1],
      ["memberships", 1],
      ["membershipHistory", 1],
      ["workLocations", 1],
      ["emailCategoryOptOuts", 1],
      ["campaignEmails", 1],
      ["accreditationRenewals", 1],
      ["committeeAppointments", 1],
      ["affiliations", 1],
      ["journalAuthorship", 1],
      ["journalIssuesEdited", 1],
      ["cpdCertificates", 1],
      ["eventsOrganised", 1],
      ["archiveReviews", 1],
    ];
    for (const [section, n] of counts) expect((data[section] as unknown[]).length, section).toBe(n);
  });

  it("carries the values, not just the row counts", async () => {
    const { data } = await parse(memberId);
    const person = data.person as Record<string, unknown>;
    expect(person.firstName).toBe("Ada");
    expect(person.email).toBe("ada@example.org");
    expect(person.phone).toBe("0123");
    expect(person.town).toBe("Athens");
    expect(person.bio).toBe("Existential therapist practising in Athens");
    expect(person.workEmail).toBe("practice@ada.example.org");
    expect(person.tradingName).toBe("Lovelace Therapy");
    expect(person.website).toBe("https://ada.example.org");
    expect(person.languages).toBe("English, Greek");
    expect(person.settings).toEqual(["online"]);
    expect(person.clientTypes).toEqual(["adults"]);
    expect(person.workTypes).toEqual(["therapy"]);
    expect(person.ukcpRegistered).toBe(true);
    expect(person.avatarPath).toBe("avatars/ada.jpg");
    expect(person.marketingOptInAt).toBe("2026-01-05T00:00:00.000Z");
    expect(person.marketingOptInSource).toBe("signup form");
    expect(person.stripeCustomerId).toBe("cus_TESTADA");
    expect(person.latitude).toBe(37.98);
    expect(person.longitude).toBe(23.72);

    const notes = data.officeNotes as { body: string }[];
    expect(notes[0]!.body).toBe("Rang about her renewal");
    const events = data.events as { event: string; attended: boolean }[];
    expect(events[0]!.event).toBe("Annual Conference");
    expect(events[0]!.attended).toBe(true);
  });

  it("carries the annual registration renewal — the most sensitive data in the platform", async () => {
    const { data, file } = await parse(memberId);
    const [renewal] = data.accreditationRenewals as Record<string, unknown>[];
    expect(renewal!.year).toBe(2026);
    expect(renewal!.status).toBe("submitted");
    expect(renewal!.insuranceProvider).toBe("Howden");
    expect(renewal!.insurancePolicyNo).toBe("POL-12345");
    expect(renewal!.privateClientHours).toBe(120.5);
    // The fitness-to-practise declarations, detail included.
    expect(renewal!.declComplaints).toBe(true);
    expect(renewal!.declComplaintsDetail).toBe("One complaint, resolved March 2025");
    expect(renewal!.declDisciplined).toBe(false);

    const [cpd] = renewal!.cpdEntries as Record<string, unknown>[];
    expect(cpd!.description).toBe("Existential supervision workshop");
    expect(cpd!.hours).toBe(6);
    const [supervision] = renewal!.supervisionArrangements as Record<string, unknown>[];
    expect(supervision!.supervisorName).toBe("Prof S. Visor");
    expect(supervision!.totalHours).toBe(24);
    const [review] = renewal!.officerReviews as Record<string, unknown>[];
    expect(review!.decision).toBe("queried");
    expect(review!.emailSubject).toBe("Your registration renewal");
    const [item] = renewal!.officerItems as Record<string, unknown>[];
    expect(item!.body).toBe("Certificate filed on the member's behalf");

    // The supervisor's live sign-off token is a credential, not member data.
    expect(file.json).not.toContain("LIVE-SUPERVISOR-TOKEN-abc123");
  });

  it("carries practice addresses, email preferences and campaign deliveries, and no retired tags", async () => {
    const { data } = await parse(memberId);
    const [location] = data.workLocations as Record<string, unknown>[];
    expect(location!.label).toBe("Athens practice");
    expect(location!.town).toBe("Athens");
    expect(location!.postcode).toBeNull(); // international address: town alone is a complete location

    // Person tags do not exist, so the export carries none.
    expect(data).not.toHaveProperty("tags");

    const [optOut] = data.emailCategoryOptOuts as Record<string, unknown>[];
    expect(optOut!.category).toBe("events");

    expect(data.emailCategoryOptIns).toEqual([]);

    const [delivery] = data.campaignEmails as Record<string, unknown>[];
    expect(delivery!.campaign).toBe("March newsletter");
    expect(delivery!.status).toBe("delivered");
    expect(delivery!.email).toBe("ada@example.org");
  });

  it("carries membership history, committee service, affiliations and journal work", async () => {
    const { data } = await parse(memberId);
    const [period] = data.membershipHistory as Record<string, unknown>[];
    expect(period!.tierSlug).toBe("uk");
    expect(period!.endedReason).toBe("expired");

    const [appointment] = data.committeeAppointments as Record<string, unknown>[];
    expect(appointment!.position).toBe("Treasurer");

    const [affiliation] = data.affiliations as Record<string, unknown>[];
    expect(affiliation!.institution).toBe("Regent's University");
    expect(affiliation!.kind).toBe("trained");

    const [edited] = data.journalIssuesEdited as Record<string, unknown>[];
    expect(edited!.volume).toBe(37);
    expect(edited!.issueSlug).toBe("vol-37-no-2");

    const [authored] = data.journalAuthorship as Record<string, unknown>[];
    expect(authored!.title).toBe("Notes on Finitude");

    const [cert] = data.cpdCertificates as Record<string, unknown>[];
    expect(cert!.number).toBe("ORG/2026/0001");
    expect(cert!.event).toBe("Annual Conference");

    const [organised] = data.eventsOrganised as Record<string, unknown>[];
    expect(organised!.eventSlug).toBe("conf-2026");

    const [review] = data.archiveReviews as Record<string, unknown>[];
    expect(review!.article).toBe("Notes on Finitude");
    expect(review!.decision).toBe("approved");
  });

  it("never carries auth secrets", async () => {
    const { file } = await parse(memberId);
    expect(file.json).not.toContain("argon2id-FAKE-HASH-must-not-export");
  });

  it("carries STABLE KEYS, not just human labels, so a rebuild is possible", async () => {
    // There is no import: rebuilding from this file is a manual developer job.
    // That only works if the file names things by something that does not move —
    // tier names are edited in Settings and event titles get retitled, so a
    // rebuild driven off "UK" and "Annual Conference" is guesswork.
    const { data } = await parse(memberId);
    const ms = data.memberships as { tier: string; tierSlug: string }[];
    expect(ms[0]!.tier).toBe("UK");
    expect(ms[0]!.tierSlug).toBe("uk");
    const evs = data.events as { event: string; eventSlug: string }[];
    expect(evs[0]!.eventSlug).toBe("conf-2026");
  });

  it("says there is no import, on the file itself", async () => {
    // Somebody opening this in two years, or handed it by the office, should not
    // have to discover the hard way that Harbour cannot read it back.
    const { data } = await parse(memberId);
    expect(String(data.note)).toContain("CANNOT READ THIS FILE BACK IN");
  });

  it("does not call itself complete, and says the attachments are missing", async () => {
    // The file does not call itself "A complete copy of one member record":
    // attached files live in object storage and only their FILENAMES travel, so
    // a record with an insurance certificate exports the list and not the
    // document. The one reader who cannot check that is the one holding this
    // file after the record was erased — which is exactly when it is read.
    const { data } = await parse(memberId);
    const note = String(data.note);
    expect(note).not.toMatch(/complete copy/i);
    expect(note).toMatch(/ATTACHED FILES ARE NOT IN HERE/);
    // NOT asserted here: that the payload itself carries names rather than
    // bytes. There is no `uploadedFiles` section to point at — uploads travel
    // inside their own records (a CPD entry's evidenceName, for instance), so
    // pinning it needs a fixture with real evidence attached. I wrote that
    // assertion first against `data.uploadedFiles`, which does not exist, so it
    // passed by finding nothing. Left undone and said so, rather than left in
    // looking like cover.
  });

  it("says what it is, so a file found later explains itself", async () => {
    const { data, file } = await parse(memberId);
    expect(data.exportedAt).toBe("2026-08-11T10:00:00.000Z");
    expect(data.source).toContain(ORG_NAME);
    expect(String(data.note)).toContain("not maintained");
    // A filename somebody can find again, without opening it.
    expect(file.filename).toBe("harbour-record-lovelace-ada-2026-08-11.json");
  });

  it("RECORDS THE EXPORT IN ACTIVITY — the only trace once the file leaves", async () => {
    await parse(memberId);
    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "export.people"));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.subjectLabel).toBe("Ada Lovelace");
    expect(rows[0]!.detail).toMatchObject({ wholeRecord: true, payments: 2 });
  });

  it("refuses a member who isn't there, rather than exporting a hollow file", async () => {
    expect(await svc.exportMemberRecord(actor, "6ef27fe0-352d-4486-a2b8-ae46905cbe2e")).toBeNull();
    expect(await svc.exportMemberRecord(actor, "not-a-uuid")).toBeNull();
  });

  it("takes people:WRITE — keeping a copy is more than reading the screen", async () => {
    const reader = { id: actor.id, role: "events_admin" as const };
    // events_admin has people:read, which is enough to look at a record and not
    // enough to take a copy of it out of Harbour.
    await expect(svc.exportMemberRecord(reader, memberId)).rejects.toThrow();
  });
});
