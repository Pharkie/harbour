import { and, asc, eq, isNotNull, isNull, ne } from "drizzle-orm";

import { SOURCE_UNPROVEN_JOIN } from "../lib/email-prefs.js";
import { membershipsShown, registersShown, registerWords, throughSociety } from "../lib/member-options.js";
import { db } from "../db/client.js";
import {
  accreditationAdminItems,
  accreditationSubmissions,
  appSettings,
  contributions,
  cpdEntries,
  emailSuppressions,
  erasedPeople,
  eventTickets,
  events,
  giftAidClaims,
  giftAidDeclarations,
  members,
  membershipTiers,
  supervisionArrangements,
} from "../db/schema/index.js";
import { canonicalCountry, countryCode } from "../lib/countries.js";
import { baseUrl } from "../lib/env.js";
import { DATA_DICTIONARY_HEADER, isoDate, isoTimestamp, multi, oneLine, plain, yesNo } from "../lib/export-format.js";
import { countOf } from "../lib/format.js";
import { MONITOR_LOGIN_EMAIL } from "../lib/monitor-login.js";
import { deriveEnded, deriveStatus } from "../lib/member-status.js";
import { makeZip } from "../lib/zip.js";
import { recordAudit } from "./audit.js";
import { assertSuperadmin, type Actor } from "./authz.js";
import { toCsv } from "./exports.js";
import { memberRecord, type MemberRecord } from "./member-export.js";
import { ORG_NAME, ORG_SHORT_NAME } from "../lib/org.js";

// The whole membership, as an archive another organisation can act on.
// docs/data-export.md.
//
// 🛑 WHAT THIS FILE IS. Every member, every payment, every note the Society
// holds, in one download. It is the largest single disclosure Harbour can make,
// and it is deliberately possible because the alternative is worse: a membership
// stranded inside a Postgres schema only one person understood, reachable only
// by someone with an SSH key and a backup passphrase.
//
// So the gate is superadmin (not people:write, which every other export takes),
// every run writes an Activity line, and the confidential sections are a
// SECOND, default-off decision.
//
// Each person is their whole record, exactly as the per-person export
// (services/member-export.ts) gives it: one builder, so the two cannot differ
// about what a person's record holds. What belongs to no one person (the tiers,
// the events, payments whose person was erased, the do-not-email list) is in
// society.json. members.csv and data/memberships.csv are flat views of those
// same records, for a membership system's importer or a spreadsheet.
//
// It carries no file bytes: no insurance certificates, no CPD evidence, no
// photos. Files are the easy half of a recovery (the uploads backup already
// holds them, and a tar needs no schema knowledge), and one click producing
// every insurance certificate in the Society would be the platform's largest
// exfiltration surface. society.json names them instead.

export type PortableExport = { filename: string; bytes: Uint8Array; counts: Record<string, number> };

/** The sections of a person's record left out unless the confidential tick is
 *  given: office notes, and the UKCP renewals with everything behind them. */
export const CONFIDENTIAL_SECTIONS = ["officeNotes", "accreditationRenewals", "supervisionConfirmationsGiven"] as const;

const date = (d: Date | null | undefined): string => d?.toISOString().slice(0, 10) ?? "";
const bold = (k: number, one: string, many?: string): string => `**${countOf(k, one, many)}**`;

/**
 * Everything the Society holds about its members, as a zip: README.md,
 * people.json (one entry per person) and society.json.
 *
 * `includeConfidential` keeps the CONFIDENTIAL_SECTIONS in each record. Default
 * off, and when off the README says so IN COUNTS, so an export that quietly
 * omitted them cannot be mistaken for a complete one years later.
 */
export async function exportPortableDatabase(actor: Actor, opts: { includeConfidential?: boolean } = {}, now: Date = new Date()): Promise<PortableExport> {
  assertSuperadmin(actor);
  const includeConfidential = opts.includeConfidential === true;
  const base = baseUrl();

  // Live records only: a merged duplicate is kept soft-deleted, its history
  // moved to the person it was merged into, and is not a person of its own.
  // The monitor's own sign-in (lib/monitor-login.ts) is a login for the
  // browser checks, not a person the Society holds: never exported.
  const ids = await db.select({ id: members.id }).from(members).where(and(isNull(members.deletedAt), ne(members.email, MONITOR_LOGIN_EMAIL))).orderBy(asc(members.lastName), asc(members.firstName), asc(members.id));
  const people: string[] = [];
  const omitted = { notes: 0, renewals: 0, confirmations: 0, people: 0 };
  // Entries in each section of people.json, as written, for reference/counts.csv.
  const sections = new Map<string, number>();
  // A few people at a time: each record is about thirty small queries.
  const records: MemberRecord[] = [];
  for (let i = 0; i < ids.length; i += 4) {
    for (const r of await Promise.all(ids.slice(i, i + 4).map(({ id }) => memberRecord(id)))) if (r) records.push(r);
  }
  for (const record of records) {
    const kept: Partial<MemberRecord> = { ...record };
    if (!includeConfidential) {
      omitted.notes += record.officeNotes.length;
      omitted.renewals += record.accreditationRenewals.length;
      omitted.confirmations += record.supervisionConfirmationsGiven.length;
      if (CONFIDENTIAL_SECTIONS.some((section) => record[section].length)) omitted.people++;
      for (const section of CONFIDENTIAL_SECTIONS) delete kept[section];
    }
    for (const [section, entries] of Object.entries(kept)) if (Array.isArray(entries)) sections.set(section, (sections.get(section) ?? 0) + entries.length);
    people.push(JSON.stringify(kept));
  }

  const [settings] = await db.select().from(appSettings).limit(1);
  const [tiers, eventRows, places, payments, giftAid, claims, suppressions, erased, insurance, reflections, cpd, confirmations, officerFiles, photos, speakerPhotos] = await Promise.all([
    db.select().from(membershipTiers).orderBy(asc(membershipTiers.name)),
    db.select().from(events).orderBy(asc(events.startsAt)),
    // Places with no person: counted after an erasure, or booked for somebody
    // before a place named its own person.
    db.select().from(eventTickets).where(isNull(eventTickets.memberId)),
    // A payment with no person: kept anonymised after an erasure, for HMRC.
    db.select().from(contributions).where(isNull(contributions.memberId)).orderBy(asc(contributions.createdAt)),
    db.select().from(giftAidDeclarations).where(isNull(giftAidDeclarations.memberId)),
    db.select().from(giftAidClaims).orderBy(asc(giftAidClaims.filedOn)),
    db.select().from(emailSuppressions).orderBy(asc(emailSuppressions.email)),
    db.select().from(erasedPeople).orderBy(asc(erasedPeople.erasedAt)),
    db
      .select({ memberId: accreditationSubmissions.memberId, name: accreditationSubmissions.insuranceEvidenceName, key: accreditationSubmissions.insuranceEvidenceKey, recordedAt: accreditationSubmissions.createdAt })
      .from(accreditationSubmissions)
      .where(isNotNull(accreditationSubmissions.insuranceEvidenceKey)),
    db
      .select({ memberId: accreditationSubmissions.memberId, name: accreditationSubmissions.reflectionName, key: accreditationSubmissions.reflectionKey, recordedAt: accreditationSubmissions.createdAt })
      .from(accreditationSubmissions)
      .where(isNotNull(accreditationSubmissions.reflectionKey)),
    db
      .select({ memberId: accreditationSubmissions.memberId, name: cpdEntries.evidenceName, key: cpdEntries.evidenceKey, recordedAt: cpdEntries.createdAt })
      .from(cpdEntries)
      .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, cpdEntries.submissionId))
      .where(isNotNull(cpdEntries.evidenceKey)),
    db
      .select({ memberId: accreditationSubmissions.memberId, name: supervisionArrangements.confirmationName, key: supervisionArrangements.confirmationKey, recordedAt: supervisionArrangements.createdAt })
      .from(supervisionArrangements)
      .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, supervisionArrangements.submissionId))
      .where(isNotNull(supervisionArrangements.confirmationKey)),
    db
      .select({ memberId: accreditationSubmissions.memberId, name: accreditationAdminItems.fileName, key: accreditationAdminItems.fileKey, recordedAt: accreditationAdminItems.createdAt })
      .from(accreditationAdminItems)
      .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, accreditationAdminItems.submissionId))
      .where(isNotNull(accreditationAdminItems.fileKey)),
    db.select({ memberId: members.id, key: members.avatarPath }).from(members).where(isNotNull(members.avatarPath)),
    db.select({ memberId: members.id, key: members.speakerPhotoPath }).from(members).where(isNotNull(members.speakerPhotoPath)),
  ]);
  const attachments = [
    ...insurance.map((f) => ({ kind: "Insurance evidence", ...f })),
    ...reflections.map((f) => ({ kind: "Five-year reflection", ...f })),
    ...cpd.map((f) => ({ kind: "CPD evidence", ...f })),
    ...confirmations.map((f) => ({ kind: "Supervision confirmation", ...f })),
    ...officerFiles.map((f) => ({ kind: "Registration Officer's file", ...f })),
    ...photos.map((f) => ({ kind: "Profile photo", name: null, recordedAt: null, ...f })),
    ...speakerPhotos.map((f) => ({ kind: "Speaker photo", name: null, recordedAt: null, ...f })),
  ];

  const society = {
    exportedAt: now.toISOString(),
    exportedFrom: base,
    settings: {
      societyName: settings?.societyName ?? null,
      charityNo: settings?.charityNo ?? null,
      contactEmail: settings?.contactEmail ?? null,
      retentionYears: settings?.retentionYears ?? null,
      autoArchiveAfterMonths: settings?.autoArchiveAfterMonths ?? null,
      membershipHistoryFrom: settings?.membershipHistoryFrom ?? null,
    },
    membershipTiers: tiers,
    events: eventRows,
    placesWithNoPerson: places,
    paymentsWithNoPerson: payments,
    giftAidWithNoPerson: giftAid,
    giftAidClaims: claims,
    emailSuppressions: suppressions,
    erasedPeople: erased,
    attachments,
  };

  const doNotEmail = new Set(suppressions.map((s) => s.email.trim().toLowerCase()));
  const personRows = records.map((r) => ({ r, ms: currentMembership(r.memberships), doNotEmail: doNotEmail.has(r.person.email.trim().toLowerCase()) }));
  const periodRows = personRows.flatMap(({ r, ms }) => r.membershipHistory.map((p) => ({ id: r.person.id, p, ms })));
  const membersColumns = MEMBERS_CSV(base, now);

  const counts: Record<string, number> = {
    people: people.length,
    memberships: periodRows.length,
    paymentsWithNoPerson: payments.length,
    emailSuppressions: suppressions.length,
    attachments: attachments.length,
  };
  const countRows = [
    ["members.csv", "", personRows.length],
    ["data/memberships.csv", "", periodRows.length],
    ["people.json", "", people.length],
    ...[...sections].map(([section, k]) => ["people.json", section, k]),
    ...Object.entries(society).flatMap(([section, v]) => (Array.isArray(v) ? [["society.json", section, v.length]] : [])),
  ].map((row) => row.map(String));

  const confidential = includeConfidential
    ? `## This export INCLUDES the confidential sections

Each person's \`officeNotes\`, \`accreditationRenewals\` and
\`supervisionConfirmationsGiven\` are here: office notes, fitness-to-practise
declarations, insurance details, client hours and supervision. This is the most
sensitive material the Society keeps. Treat the whole archive accordingly:
encrypted storage, no email attachments, and delete it when the job is done.`
    : `## ⚠ This export was taken WITHOUT the confidential sections

Not included: ${bold(omitted.notes, "office note")}, ${bold(omitted.renewals, "UKCP renewal")}
(fitness-to-practise declarations, insurance details, client hours, CPD and
supervision) and ${bold(omitted.confirmations, "supervision confirmation")} given for other members'
renewals, covering ${bold(omitted.people, "person", "people")}. They exist in Harbour; whoever took this
file chose to leave them out, which is the default. To include them, take the
export again and tick the confidential sections.`;

  const readme = `# The ${ORG_SHORT_NAME} membership, exported from Harbour

Taken on ${now.toISOString().slice(0, 16).replace("T", " ")} UTC from ${base}

This is the ${ORG_NAME}'s membership records. You do not
need to know anything about Harbour, or have access to its server, to read it.

- \`members.csv\`: ${countOf(personRows.length, "person", "people")}, one row each: contact details, current
  membership, consent and Find a therapist listing. This is the file to load
  into another membership system, or to open in a spreadsheet.
- \`data/memberships.csv\`: membership history, one row per run of membership,
  so a lapse and a rejoin are two rows. ${countOf(periodRows.length, "row")}.
- \`people.json\`: the same people, one entry per line, each with their whole
  record: contact details, memberships, payments, Gift Aid, events, emails sent,
  consent, directory listing, committee service and journal work. The same
  record the office gives a person who asks for their data.
- \`society.json\`: what belongs to no one person. The membership tiers and
  prices, the events and the places at them with no person on, ${countOf(payments.length, "payment")}
  whose person was erased (kept for HMRC), Gift Aid declarations likewise, the
  Gift Aid claims filed with HMRC,
  ${countOf(suppressions.length, "address", "addresses")} never to email again, fingerprints of people erased
  on request, the Society's retention settings, and ${countOf(attachments.length, "attached file")} by name.
- \`reference/counts.csv\`: the rows in each CSV and the entries in each section
  of the JSON files, to check that nothing went missing.
- \`reference/data-dictionary.csv\`: what every column of the two CSVs means.

The CSVs write dates as YYYY-MM-DD, answers as Yes or No, and several values
in one cell separated by |. The JSON files are the whole record, which any
developer, and most data tools, can read. Every row and entry keeps Harbour's
ids and slugs beside the names, so records join up: a person's id (\`Member ID\`
in the CSVs) is how a second import knows it is the same person.

## Before you import anything

**Carry the do-not-email list into any new mail system**: \`emailSuppressions\`
in society.json, and the Do not email column of members.csv. These addresses bounced
or complained. Harbour is the only place that list exists, and mailing them from
a new domain gets it blocked in its first week.

**A postcode is the person's own, and private**: usually a full one
(\`SW1A 1AA\`), but some records hold only the district (\`SW1A\`), as WordPress
held them, and a district cannot be expanded. Find a therapist publishes the
district and nothing finer, because a full postcode is somebody's home; keep
that rule in any public listing built from this file.

**A town on its own is a complete address here.** Members outside the UK often
have a town and no postcode.

**Membership history before ${date(settings?.membershipHistoryFrom) || "the date in settings.membershipHistoryFrom"} is not reliable.**
It predates the records Harbour holds. Do not read an absence of history before
that date as an absence of membership.

**"Archived" does not mean deleted.** A person's \`filingState\` is \`member\`,
\`archived\` (filed away, kept in full) or \`contact\` (never held a membership).

## What is NOT in this file

**Stripe subscriptions.** Recurring payments live in Stripe. Moving platform
means every paying member re-authorises. The Stripe customer and subscription
ids are here so somebody with the Society's Stripe dashboard can reconcile and
cancel the old ones.

**Passwords and two-factor secrets.** Deliberately: they are live credentials.
Everybody sets a new password on the new system.

**Attached files**: insurance certificates, CPD evidence, supervision
confirmations, five-year reflections, the files the Registration Officer
attached to renewals, photos. \`society.json\` lists them and whose they are; the files
themselves are in the nightly uploads backup on the server (\`docs/backups.md\`
in the Harbour repository). They are the Society's regulatory evidence: this
export is half of the off-ramp, that backup is the other half.

**The journal.** It is a separate export: Settings, Export data, Export the
journal.

**A way back into Harbour.** There is no importer for this format.

${confidential}

## If you are keeping this rather than migrating it

Store it encrypted, and destroy it when there is no longer a reason to keep it.
It is the personal data of every member of the Society, and under UK GDPR the
Society remains responsible for it wherever it sits.
`;

  const bytes = await makeZip(
    [
      { path: "README.md", data: readme },
      { path: "members.csv", data: csvFile(membersColumns, personRows) },
      { path: "data/memberships.csv", data: csvFile(MEMBERSHIPS_CSV, periodRows) },
      { path: "people.json", data: `[\n${people.join(",\n")}\n]\n` },
      { path: "society.json", data: JSON.stringify(society, null, 1) + "\n" },
      { path: "reference/counts.csv", data: toCsv(["File", "Section", "Rows"], countRows) + "\n" },
      {
        path: "reference/data-dictionary.csv",
        data: toCsv(DATA_DICTIONARY_HEADER, [...dictionary("members.csv", membersColumns), ...dictionary("data/memberships.csv", MEMBERSHIPS_CSV)]) + "\n",
      },
    ],
    now,
  );

  await recordAudit({
    actor,
    action: "export.database",
    subjectLabel: `${people.length} people${includeConfidential ? ", with confidential sections" : ""}`,
    detail: { includeConfidential, counts },
  });

  return { filename: `harbour-export-${date(now)}.zip`, bytes, counts };
}

// ─── The two CSVs ────────────────────────────────────────────────────────────
// Flat views of the records above, for an importer. Each column is its header,
// what it means (its row in reference/data-dictionary.csv) and its cell, in one
// place, so a header cannot drift from the value under it.

type Membership = MemberRecord["memberships"][number];
type Period = MemberRecord["membershipHistory"][number];
type PersonRow = { r: MemberRecord; ms: Membership | null; doNotEmail: boolean };
type PeriodRow = { id: string; p: Period; ms: Membership | null };
type Column<T> = readonly [header: string, meaning: string, cell: (row: T) => string];

const csvFile = <T>(columns: readonly Column<T>[], rows: readonly T[]): string =>
  toCsv(
    columns.map(([header]) => header),
    rows.map((row) => columns.map(([, , cell]) => cell(row))),
  ) + "\n";
const dictionary = <T>(path: string, columns: readonly Column<T>[]): string[][] =>
  columns.map(([header, meaning], i) => [path, String(i + 1), header, meaning]);

/** The membership members.csv describes: the active one, else the latest started. */
function currentMembership(rows: readonly Membership[]): Membership | null {
  let best: Membership | null = null;
  for (const m of rows) {
    const active = m.status === "active";
    if (!best || (active && best.status !== "active") || (active === (best.status === "active") && (m.startedAt ?? "") > (best.startedAt ?? ""))) best = m;
  }
  return best;
}
/** When this person FIRST joined: the earliest start across their history and
 *  their membership rows, the same answer as `firstJoinedByMember`. */
function firstStart(r: { membershipHistory: readonly { startedAt: string | null }[]; memberships: readonly { startedAt: string | null }[] }): string | undefined {
  const starts = [...r.membershipHistory, ...r.memberships].flatMap((x) => (x.startedAt ? [x.startedAt] : []));
  return starts.sort()[0];
}
const ends = (ms: Membership) => ({ cancelAt: ms.cancelAt ? new Date(ms.cancelAt) : null, currentPeriodEnd: ms.currentPeriodEnd ? new Date(ms.currentPeriodEnd) : null });
const RECORD_STATE: Record<string, string> = { member: "Member", archived: "Archived", contact: "Contact" };

/**
 * members.csv: one row per person.
 *
 * 🛑 COLUMN ORDER IS LOAD-BEARING, and a new column goes on the END. membermojo
 * binds by position, so moving or dropping one shifts every column after it
 * (hence the blank Tags column). The first thirteen are what every importer
 * researched can take (docs/data-export.md).
 */
const MEMBERS_CSV = (base: string, now: Date): Column<PersonRow>[] => [
  ["Member ID", "Harbour's permanent identifier for this person. data/memberships.csv joins on it, and it is each person's id in people.json. Keep it: it is how a re-import knows this is the same person.", ({ r }) => r.person.id],
  ["First name", "Given name, as the member gave it.", ({ r }) => plain(r.person.firstName)],
  ["Last name", "Family name, as the member gave it.", ({ r }) => plain(r.person.lastName)],
  ["Email", "Sign-in and primary contact address. No two people share one.", ({ r }) => plain(r.person.email)],
  ["Phone", "Private contact number. Not shown in Find a therapist.", ({ r }) => plain(r.person.phone)],
  ["Address line 1", "Street address, private, on one line. The second line is the last column of this file.", ({ r }) => oneLine(r.person.address)],
  ["Town", "Town or city. For members outside the UK this is often the only location held.", ({ r }) => plain(r.person.town)],
  ["Postcode", "The person's own postcode, private. Usually full (SW1A 1AA); some records hold only the district (SW1A). Find a therapist publishes the district only.", ({ r }) => plain(r.person.postcode)],
  ["Country", "Country of residence, spelled out.", ({ r }) => canonicalCountry(r.person.country)],
  ["Country code", "The same country as an ISO 3166-1 alpha-2 code (GB), which some systems require. Blank for places that are not ISO countries, such as the Channel Islands.", ({ r }) => countryCode(r.person.country)],
  ["Membership level", "The level's display name. Create the levels in the new system before importing: most importers match them by name and will not create them.", ({ ms }) => plain(ms?.tier)],
  ["Member since", "Start of this person's earliest run of membership. Not the date their record was created.", ({ r }) => isoDate(firstStart(r))],
  ["Renewal due", "End of the current paid period. Blank for people with no membership.", ({ ms }) => isoDate(ms?.currentPeriodEnd)],
  ["Membership status", "Active, Former member or Pending. Blank for people who never held a membership. How a membership ended is the Ended column.", ({ ms }) => (ms ? deriveStatus(ms.status, ends(ms), now) : "")],
  ["Membership level key", "The level's stable slug, which survives the level being renamed. Joins to membershipTiers in society.json.", ({ ms }) => plain(ms?.tierSlug)],
  ["Renews automatically", "Yes if the membership renews by card, No if renewed by hand.", ({ ms }) => (ms ? yesNo(ms.renewalType === "auto") : "")],
  ["Record state", "Member, Archived or Contact. Archived is not deleted: a member filed away, out of Find a therapist and out of mailings, record kept in full. Contact never held a membership.", ({ r }) => RECORD_STATE[r.person.filingState] ?? r.person.filingState],
  ["Marketing consent", "Yes if this person may receive campaign email. Receipts and password resets do not depend on it.", ({ r }) => yesNo(r.person.marketingOptIn && r.person.marketingOptInSource !== SOURCE_UNPROVEN_JOIN)],
  ["Consent given on", "When that consent was recorded. Blank for people who predate the record-keeping.", ({ r }) => isoTimestamp(r.person.marketingOptInAt)],
  ["Consent source", "Where the consent was given: a form, an import, a staff entry.", ({ r }) => plain(r.person.marketingOptInSource)],
  ["Unsubscribed on", "When they said no to marketing email, if they did.", ({ r }) => isoTimestamp(r.person.unsubscribedAt)],
  ["Do not email", "Yes if this address has bounced or made a spam complaint. Carry it into any new mail system: emailing these addresses from a new domain gets it blocked.", ({ doNotEmail }) => yesNo(doNotEmail)],
  ["Listed in Find a therapist", "Yes if they chose to be listed in Find a therapist, the public register.", ({ r }) => yesNo(r.person.directoryOptIn)],
  ["Public profile", "Their public Find a therapist address, if they have one.", ({ r }) => (r.person.slug ? `${base.replace(/\/+$/, "")}/find-a-therapist/${r.person.slug}` : "")],
  ["Practice name", "Trading or practice name shown in Find a therapist.", ({ r }) => plain(r.person.tradingName)],
  ["Website", "Their own website, or several separated by |.", ({ r }) => multi(r.person.website?.split("\n"))],
  ["Work email", "A practice address distinct from the sign-in email. Held privately.", ({ r }) => plain(r.person.workEmail)],
  ["Languages", "Languages they offer, as free text.", ({ r }) => plain(r.person.languages)],
  ["Accreditation (self-described)", "The single accreditation the old Find a therapist form held (UKCP, BACP or Other), now worked out from Registered with.", ({ r }) => plain(r.person.accreditation)],
  ["UKCP registration number", "As the member gave it. Check it against UKCP's public register.", ({ r }) => plain(r.person.ukcpNumber)],
  [`UKCP registered via ${ORG_SHORT_NAME}`, "Yes if the Society administers this person's UKCP registration. Set by the office.", ({ r }) => yesNo(throughSociety(r.person.ukcpRegistered))],
  ["Works — setting", "In person, online, or both.", ({ r }) => multi(r.person.settings)],
  ["Works — client types", "Who they work with.", ({ r }) => multi(r.person.clientTypes)],
  ["Works — work types", "What they offer: therapy, supervision, and so on.", ({ r }) => multi(r.person.workTypes)],
  ["Tags", "Always blank. Harbour keeps no office tags; the column stays so the columns after it keep their positions.", () => ""],
  ["Gift Aid declared", "Yes if a Gift Aid declaration is on file. The declarations, with the name and address as declared, are in people.json.", ({ r }) => yesNo(r.giftAidDeclarations.length > 0)],
  ["Staff role", "Their staff roles in Harbour, if any. They do not transfer: set up access afresh in the new system.", ({ r }) => multi(r.person.roles)],
  ["Bio", "Find a therapist biography, on one line.", ({ r }) => oneLine(r.person.bio)],
  ["Record created", "When the record was created in Harbour, or imported into it.", ({ r }) => isoDate(r.person.createdAt)],
  ["Stripe customer", "Their customer id in Stripe. The card and billing history live in Stripe, not here.", ({ r }) => plain(r.person.stripeCustomerId)],
  ["Stripe subscription", "The subscription id in Stripe, if there is one. Subscriptions do not migrate: see the README.", ({ ms }) => plain(ms?.stripeSubscriptionId)],
  ["Ended", "How this person's membership ended: Lapsed (the paid period ran out) or Cancelled (they cancelled). Blank while it has not ended.", ({ ms }) => (ms ? deriveEnded(ms.status, ends(ms), now) : "")],
  ["Still training", "Yes if this person said at their last renewal that they are still in training, No if they have finished. Blank if never asked: only the training levels ask.", ({ ms }) => yesNo(ms?.studentStillTraining)],
  ["Still training answered on", "When that answer was given. It holds for one renewal and is asked again at the next.", ({ ms }) => isoTimestamp(ms?.studentCheckAnsweredAt)],
  ["Next membership level", "The level this person chose on saying they had finished training. Harbour moved them onto it when they answered, so it is normally their Membership level too; its fee applies from their next renewal. Blank unless they have said they have finished.", ({ ms }) => plain(ms?.studentNextTier)],
  ["Next membership level key", "The stable slug of that level.", ({ ms }) => plain(ms?.studentNextTierSlug)],
  ["Address line 2", "The second line of the street address.", ({ r }) => oneLine(r.person.addressLine2)],
  ["Registered with", `The registers they list in Find a therapist, with any numbers, separated by |. Not verified by the Society, except UKCP through the ${ORG_SHORT_NAME}.`, ({ r }) => multi(registersShown(r.person.registeredWith, r.person).map(registerWords))],
  ["Member of", "The professional bodies and networks they list in Find a therapist, separated by |.", ({ r }) => multi(membershipsShown(r.person.memberOf).map((m) => m.label))],
];

/** data/memberships.csv: one row per run of membership. */
const MEMBERSHIPS_CSV: Column<PeriodRow>[] = [
  ["Member ID", "Joins to members.csv.", ({ id }) => id],
  ["Membership level", "The level's display name for this run.", ({ p }) => plain(p.tier)],
  ["Membership level key", "The level's stable slug.", ({ p }) => plain(p.tierSlug)],
  ["Status", "Open while this run continues, Ended once it has finished.", ({ p }) => (p.endedAt ? "Ended" : "Open")],
  ["Started", "When this run began.", ({ p }) => isoDate(p.startedAt)],
  ["Period ends", "When this run ended. For an open run, the end of the current paid period.", ({ p, ms }) => isoDate(p.endedAt ?? ms?.currentPeriodEnd)],
  ["Cancels at", "For an open run, the date a cancellation takes effect, if one is set.", ({ p, ms }) => (p.endedAt ? "" : isoDate(ms?.cancelAt))],
  ["Renews automatically", "For an open run, Yes if it renews by card, No if renewed by hand.", ({ p, ms }) => (p.endedAt || !ms ? "" : yesNo(ms.renewalType === "auto"))],
  ["Source", "Where this run was recorded: wp-import (the WordPress import) or harbour.", ({ p }) => plain(p.source)],
  ["Ended because", "Why the run ended, in the words of the system that recorded it.", ({ p }) => plain(p.endedReason)],
];
