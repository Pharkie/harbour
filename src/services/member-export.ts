import { and, desc, eq, getTableColumns, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { db } from "../db/client.js";
import {
  accreditationAdminItems,
  accreditationReviews,
  accreditationSubmissions,
  archiveReviews,
  articleAuthors,
  committeeAppointments,
  committeePositions,
  contributions,
  cpdCertificateNumbers,
  cpdEntries,
  directoryEnquiries,
  memberListingUsageDaily,
  reaccreditationSummaryYears,
  emailCampaigns,
  emailRecipients,
  eventPeople,
  eventTickets,
  eventWaitingList,
  events,
  giftAidDeclarations,
  institutions,
  journalArticles,
  journalAuthors,
  journalIssueEditors,
  journalIssues,
  memberAffiliations,
  memberCommunications,
  mailchimpFormerAddresses,
  memberEmailPrefs,
  memberNotes,
  members,
  memberships,
  membershipPeriods,
  membershipTierChanges,
  membershipTiers,
  memberWorkLocations,
  equalityPrompts,
  memberOnboarding,
  memberRenewalChecks,
  supervisionArrangements,
} from "../db/schema/index.js";
import { bylineName } from "./article-byline.js";
import { recordAudit } from "./audit.js";
import { assertSection, type Actor } from "./authz.js";
import { can } from "../lib/capabilities.js";
import { moduleOn } from "../lib/modules.js";
import { rolesOfMember } from "./staff-roles.js";
import { UUID_RE } from "../lib/ids.js";
import { nameOf } from "../lib/member-name.js";
import { ORG_NAME } from "../lib/org.js";
import { isEventHost } from "./event-organisers.js";
import { binnedPhotosOf } from "./photo-bin.js";

// Exporting ONE person's record: everything the Society holds about them, in a
// file the office can keep (design Rev B §24, §32). Erasure has no restore window, so the export taken
// beforehand is the only way back.
//
// 🛑 THIS FILE IS THE THING A PERSON ASKED TO BE RID OF. Taken before an erasure
// it is a complete copy of their record, sitting outside Harbour, outliving the
// deletion and beyond any retention rule the Society can enforce. That is the
// point of it and also its hazard, so:
//   · it takes people:WRITE, not read: keeping a copy is a bigger act than
//     looking at the screen
//   · every export writes an Activity line naming who took it
//   · the erase dialog offers it but does NOT require it, and says plainly what
//     the file is, so nobody creates one without meaning to
//
// JSON, not CSV: a person's record is nested lists (payments, notes,
// communications, attendances, renewals) that a CSV row can only flatten
// lossily, and a file that quietly drops the notes is worse than none when
// everything is about to be deleted.
//
// 🛑 THERE IS NO IMPORT, deliberately. Nothing in Harbour reads this format
// back; every importer under scripts/migrate reads WordPress or OJS.
// Rebuilding a record from one of these files is a MANUAL job for a developer:
// run against the database, recorded in Activity afterwards.
//
// That is why the payload carries STABLE KEYS beside the human labels: tier
// slug as well as tier name, event slug as well as event title. A rebuild driven
// off "UK" and "Annual Conference" is guesswork the day either is renamed.

export type MemberExport = { filename: string; json: string };

const iso = (d: Date | null | undefined): string | null => d?.toISOString() ?? null;
/** A row with every date as ISO text, as everywhere in this file. */
const isoDates = <T extends object>(row: T): { [K in keyof T]: T[K] extends Date | null ? string | null : T[K] } =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])) as never;

/** A filename a person can find again: surname, first name, date. */
function filenameFor(first: string, last: string, on: Date): string {
  const slug = `${last} ${first}`.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "member";
  return `harbour-record-${slug}-${on.toISOString().slice(0, 10)}.json`;
}

/**
 * Everything held about one person: the per-person export's sections, and one
 * entry of the whole-database export (services/portable-export.ts).
 *
 * The erase (member-erase.ts) deletes the one members row and lets the foreign
 * keys do the rest — `cascade` destroys, `set null` anonymises — so "what the
 * erase touches" is EVERY table with a member FK, not the headline counts its
 * confirmation dialog shows. This record must read that whole set: it is
 * the pre-erasure copy, and a member-FK table missing here is data destroyed
 * with no copy taken. services/member-links.ts names the section carrying each
 * one, and tests/unit/member-links.test.ts derives the required set from the
 * schema itself, so a future table cannot be forgotten silently.
 *
 * Deliberately NOT exported (member-links.ts says which): auth material (password
 * hashes, TOTP secrets, session/reset/oauth tokens — live credentials that
 * would weaken the account the moment the file left Harbour), staff-attribution
 * columns on Society artefacts (campaigns scheduled, settings updated), and the
 * Society's own compliance evidence (erasure_requests, audit_log), which is
 * kept to prove requests were handled and must outlive the person. Attached
 * FILES (insurance certificates, CPD evidence) live in object storage; the
 * export carries their filenames, not their bytes.
 */
export async function memberRecord(memberId: string) {
  if (!UUID_RE.test(memberId)) return null;
  const nextTier = alias(membershipTiers, "next_tier");
  // The columns selected by name below come first; these spreads are the rest
  // of each row, less its links to other rows.
  const { memberId: _m, tierId: _t, studentNextTierId: _n, introductoryApprovedBy: _a, status: _ms, startedAt: _sa, currentPeriodEnd: _pe, renewalType: _rt, ...membershipColumns } =
    getTableColumns(memberships);
  const { memberId: _pm, stripePaymentIntentId: _pi, type: _pt, amountPennies: _pa, status: _ps, createdAt: _pc, ...paymentColumns } = getTableColumns(contributions);

  const [person] = await db.select().from(members).where(eq(members.id, memberId)).limit(1);
  if (!person) return null;

  const [membershipRows, payments, giftAid, tickets, notes, comms, authored] = await Promise.all([
    db
      // tierSlug as well as the NAME. Names are edited in Settings; the slug is
      // the stable key, and a rebuild needs the key rather than whatever the
      // tier happened to be called on the day of the export.
      .select({
        status: memberships.status,
        startedAt: memberships.startedAt,
        currentPeriodEnd: memberships.currentPeriodEnd,
        renewalType: memberships.renewalType,
        tier: membershipTiers.name,
        tierSlug: membershipTiers.slug,
        // The rest of the row: cancellation, the card on file, a finishing
        // student's answer, a free-year application.
        ...membershipColumns,
        studentNextTier: nextTier.name,
        studentNextTierSlug: nextTier.slug,
      })
      .from(memberships)
      .leftJoin(membershipTiers, eq(membershipTiers.id, memberships.tierId))
      .leftJoin(nextTier, eq(nextTier.id, memberships.studentNextTierId))
      .where(eq(memberships.memberId, memberId)),
    db
      .select({
        type: contributions.type,
        amountPennies: contributions.amountPennies,
        status: contributions.status,
        createdAt: contributions.createdAt,
        stripeRef: contributions.stripePaymentIntentId,
        // The rest of the row: currency, refunds, what was bought, and the id
        // a Gift Aid declaration names.
        ...paymentColumns,
      })
      .from(contributions)
      .where(eq(contributions.memberId, memberId))
      .orderBy(desc(contributions.createdAt)),
    db.select().from(giftAidDeclarations).where(eq(giftAidDeclarations.memberId, memberId)),
    db
      .select({
        event: events.title,
        eventSlug: events.slug,
        startsAt: events.startsAt,
        attended: eventTickets.attended,
        ticketType: eventTickets.ticketType,
        attendeeName: eventTickets.attendeeName,
        attendeeEmail: eventTickets.attendeeEmail,
        cancelledAt: eventTickets.cancelledAt,
      })
      .from(eventTickets)
      .leftJoin(events, eq(events.id, eventTickets.eventId))
      .where(eq(eventTickets.memberId, memberId)),
    db.select().from(memberNotes).where(eq(memberNotes.memberId, memberId)).orderBy(desc(memberNotes.createdAt)),
    db.select().from(memberCommunications).where(eq(memberCommunications.memberId, memberId)).orderBy(desc(memberCommunications.sentAt)),
    // journal_authors is the AUTHOR, not the authorship: article_authors is the
    // join, walked as services/archive-checker.ts walks it.
    db
      .select({ title: journalArticles.title, slug: journalArticles.slug, doi: journalArticles.doi, creditedAs: bylineName })
      .from(journalAuthors)
      .innerJoin(articleAuthors, eq(articleAuthors.authorId, journalAuthors.id))
      .innerJoin(journalArticles, eq(journalArticles.id, articleAuthors.articleId))
      .where(eq(journalAuthors.memberId, memberId)),
  ]);

  const fromTier = alias(membershipTiers, "from_tier");
  const toTier = alias(membershipTiers, "to_tier");
  const [locations, categoryOptOuts, campaignDeliveries, periods, tierChanges, committeeRows, affiliationRows, issueEditorRows, certRows, organised, reviewerRows, submissions, enquiries, listingDays, equalityAsks, onboarding, renewalChecks, eventRoles, formerAddresses] = await Promise.all([
    db
      // accessFeatures rides with the address it describes: a step-free
      // entrance is a fact about one practice, and an export that dropped it
      // would hand back a list of addresses missing the part a disabled member
      // most needs to carry to whatever they move to.
      .select({ label: memberWorkLocations.label, addressLine: memberWorkLocations.addressLine, town: memberWorkLocations.town, postcode: memberWorkLocations.postcode, latitude: memberWorkLocations.latitude, longitude: memberWorkLocations.longitude, accessFeatures: memberWorkLocations.accessFeatures, createdAt: memberWorkLocations.createdAt })
      .from(memberWorkLocations)
      .where(eq(memberWorkLocations.memberId, memberId))
      .orderBy(memberWorkLocations.sortOrder),
    db.select({ category: memberEmailPrefs.category, optedOutAt: memberEmailPrefs.createdAt }).from(memberEmailPrefs).where(eq(memberEmailPrefs.memberId, memberId)),
    // Campaign delivery history: what each bulk email did for THIS person
    // (delivered / bounced / clicked), distinct from `communications`,
    // which is the CRM log of what was sent. providerMessageId (an SES
    // correlation id) is plumbing and stays behind; campaignId is the stable key
    // — campaigns have no slug.
    db
      .select({ campaign: emailCampaigns.subject, campaignId: emailRecipients.campaignId, email: emailRecipients.email, status: emailRecipients.status, sentAt: emailRecipients.sentAt, clickedAt: emailRecipients.clickedAt, convertedAt: emailRecipients.convertedAt })
      .from(emailRecipients)
      .leftJoin(emailCampaigns, eq(emailCampaigns.id, emailRecipients.campaignId))
      .where(eq(emailRecipients.memberId, memberId))
      .orderBy(desc(emailRecipients.sentAt)),
    // Every RUN of membership, not just the current row — the lapse-and-rejoin
    // history that `memberships` (one row per member) cannot hold.
    db
      .select({ tier: membershipTiers.name, tierSlug: membershipTiers.slug, startedAt: membershipPeriods.startedAt, endedAt: membershipPeriods.endedAt, endedReason: membershipPeriods.endedReason, source: membershipPeriods.source })
      .from(membershipPeriods)
      .leftJoin(membershipTiers, eq(membershipTiers.id, membershipPeriods.tierId))
      .where(eq(membershipPeriods.memberId, memberId))
      .orderBy(membershipPeriods.startedAt),
    // Every move between tiers, with who made it and why — the provenance the
    // office writes so a merged tier can be split again. It cascades on erasure
    // (the row is about the person), so a copy has to travel with them.
    db
      .select({ from: fromTier.name, fromSlug: fromTier.slug, to: toTier.name, toSlug: toTier.slug, changedAt: membershipTierChanges.changedAt, by: membershipTierChanges.actorLabel, reason: membershipTierChanges.reason, context: membershipTierChanges.context })
      .from(membershipTierChanges)
      .innerJoin(fromTier, eq(fromTier.id, membershipTierChanges.fromTierId))
      .innerJoin(toTier, eq(toTier.id, membershipTierChanges.toTierId))
      .where(eq(membershipTierChanges.memberId, memberId))
      .orderBy(membershipTierChanges.changedAt),
    db
      .select({ position: committeePositions.title, grouping: committeePositions.grouping, displayName: committeeAppointments.displayName, termStart: committeeAppointments.termStart, termEnd: committeeAppointments.termEnd })
      .from(committeeAppointments)
      .innerJoin(committeePositions, eq(committeePositions.id, committeeAppointments.positionId))
      .where(eq(committeeAppointments.memberId, memberId)),
    db
      .select({ institution: institutions.name, kind: memberAffiliations.kind, recordedAt: memberAffiliations.createdAt })
      .from(memberAffiliations)
      .innerJoin(institutions, eq(institutions.id, memberAffiliations.institutionId))
      .where(eq(memberAffiliations.memberId, memberId)),
    db
      .select({ issue: journalIssues.title, issueSlug: journalIssues.slug, volume: journalIssues.volume, number: journalIssues.number, name: journalIssueEditors.name })
      .from(journalIssueEditors)
      .innerJoin(journalIssues, eq(journalIssues.id, journalIssueEditors.issueId))
      .where(eq(journalIssueEditors.memberId, memberId)),
    // The certificate NUMBER is the record (the PDF is generated on demand and
    // never stored) — it is what the member quotes in a UKCP enquiry.
    db
      .select({ event: events.title, eventSlug: events.slug, year: cpdCertificateNumbers.year, number: cpdCertificateNumbers.number, issuedAt: cpdCertificateNumbers.issuedAt })
      .from(cpdCertificateNumbers)
      .innerJoin(events, eq(events.id, cpdCertificateNumbers.eventId))
      .where(eq(cpdCertificateNumbers.memberId, memberId)),
    db
      .select({ event: events.title, eventSlug: events.slug, startsAt: events.startsAt })
      .from(eventPeople)
      .innerJoin(events, eq(events.id, eventPeople.eventId))
      .where(and(eq(eventPeople.memberId, memberId), isEventHost)),
    // Archive Checker reviews they wrote — their decisions and comments on
    // archive articles, contributed under their name.
    db
      .select({ article: journalArticles.title, articleSlug: journalArticles.slug, decision: archiveReviews.decision, comment: archiveReviews.comment, createdAt: archiveReviews.createdAt })
      .from(archiveReviews)
      .innerJoin(journalArticles, eq(journalArticles.id, archiveReviews.articleId))
      .where(eq(archiveReviews.reviewerId, memberId))
      .orderBy(desc(archiveReviews.createdAt)),
    db.select().from(accreditationSubmissions).where(eq(accreditationSubmissions.memberId, memberId)).orderBy(accreditationSubmissions.year),
    // Enquiries the public directory relayed to them: the date and what
    // happened, which answers "how many of these have I had?" (migration 0125).
    //
    // 🛑 The two sender hashes stay behind. They are a member of the PUBLIC,
    // not this member: handing someone sender_email_sha256 lets them hash a
    // guessed address and confirm who enquired about them. The enquiry text
    // is not stored at all: it goes to their inbox and nowhere else.
    db
      .select({ outcome: directoryEnquiries.outcome, createdAt: directoryEnquiries.createdAt })
      .from(directoryEnquiries)
      .where(eq(directoryEnquiries.memberId, memberId))
      .orderBy(desc(directoryEnquiries.createdAt)),
    // Their Find a therapist listing's own figures, by day — the same counters
    // the account page shows them (docs/directory-stats.md). Personal data
    // about them, and the erase keeps only an ANONYMISED copy, so this file is
    // the one place the identified version survives.
    //
    // Nothing about who looked is available to leave behind: the table holds a
    // per-day integer and nothing else, which is the whole design.
    db
      .select({
        day: memberListingUsageDaily.day,
        profileViews: memberListingUsageDaily.profileViews,
        websiteClicks: memberListingUsageDaily.websiteClicks,
      })
      .from(memberListingUsageDaily)
      .where(eq(memberListingUsageDaily.memberId, memberId))
      .orderBy(desc(memberListingUsageDaily.day)),
    // 🛑 The prompt row only. The answers are in a table with no member column,
    // so there is nothing here to select and nothing that could be selected.
    db.select({ cycle: equalityPrompts.cycle, state: equalityPrompts.state, updatedAt: equalityPrompts.updatedAt }).from(equalityPrompts).where(eq(equalityPrompts.memberId, memberId)),
    db.select().from(memberOnboarding).where(eq(memberOnboarding.memberId, memberId)),
    db.select().from(memberRenewalChecks).where(eq(memberRenewalChecks.memberId, memberId)).orderBy(desc(memberRenewalChecks.cycleEnd)),
    db
      .select({
        event: events.title,
        eventSlug: events.slug,
        startsAt: events.startsAt,
        role: eventPeople.role,
        // How the event bills them: the name typed for this event, or, for a
        // guest speaker, the name and paragraph of their own row. (Their speaker
        // paragraph is theirs, in the profile section.)
        shownName: eventPeople.shownName,
        guestName: eventPeople.name,
        guestBio: eventPeople.bio,
      })
      .from(eventPeople)
      .innerJoin(events, eq(events.id, eventPeople.eventId))
      .where(eq(eventPeople.memberId, memberId))
      .orderBy(desc(events.startsAt)),
    db.select({ email: mailchimpFormerAddresses.email, recordedAt: mailchimpFormerAddresses.createdAt }).from(mailchimpFormerAddresses).where(and(eq(mailchimpFormerAddresses.memberId, memberId), eq(mailchimpFormerAddresses.theirs, true))).orderBy(mailchimpFormerAddresses.createdAt),
  ]);

  // Their conference proposals, each with every answer as it was given.
  const { proposalsForExport } = await import("./event-proposals.js");
  const proposals = await proposalsForExport(memberId);
  // Events they asked to be emailed about when a place comes up, and when they
  // were last emailed.
  const waiting = await db
    .select({ event: events.title, eventSlug: events.slug, startsAt: events.startsAt, askedAt: eventWaitingList.createdAt, lastEmailedAt: eventWaitingList.notifiedAt })
    .from(eventWaitingList)
    .leftJoin(events, eq(events.id, eventWaitingList.eventId))
    .where(eq(eventWaitingList.memberId, memberId))
    .orderBy(eventWaitingList.createdAt);

  // The annual UKCP registration renewal — fitness-to-practise declarations,
  // insurance, hours, CPD, supervision. The most sensitive data in the platform,
  // which is exactly why it must be IN the pre-erasure copy rather than lost
  // with the cascade. Children hang off the submission, not the member, so they
  // are fetched by submission id and nested where they belong.
  const submissionIds = submissions.map((s) => s.id);
  const confirmer = alias(members, "confirmer");
  const [cpdRows, supervisionRows, reviewRows, adminItemRows, summaryYearRows] = submissionIds.length
    ? await Promise.all([
        db
          .select({ submissionId: cpdEntries.submissionId, activityType: cpdEntries.activityType, activityDate: cpdEntries.activityDate, hours: cpdEntries.hours, description: cpdEntries.description, evidence: cpdEntries.evidence, evidenceName: cpdEntries.evidenceName, event: events.title, eventSlug: events.slug, createdAt: cpdEntries.createdAt })
          .from(cpdEntries)
          .leftJoin(events, eq(events.id, cpdEntries.eventId))
          .where(inArray(cpdEntries.submissionId, submissionIds)),
        // confirmationToken / tokenExpiresAt stay behind: a live single-use
        // credential for the supervisor's sign-off link, not a fact about the
        // member. Storage keys likewise — the filename is the human fact.
        db
          .select({ submissionId: supervisionArrangements.submissionId, setting: supervisionArrangements.setting, supervisorName: supervisionArrangements.supervisorName, supervisorEmail: supervisionArrangements.supervisorEmail, supervisorPhone: supervisionArrangements.supervisorPhone, fromDate: supervisionArrangements.fromDate, toDate: supervisionArrangements.toDate, totalHours: supervisionArrangements.totalHours, frequency: supervisionArrangements.frequency, confirmedAt: supervisionArrangements.confirmedAt, confirmationName: supervisionArrangements.confirmationName, confirmedByMemberId: supervisionArrangements.confirmedByMemberId, confirmedByLinkedAt: supervisionArrangements.confirmedByLinkedAt, confirmedByFullName: confirmer.fullName, confirmedByFirstName: confirmer.firstName, confirmedByLastName: confirmer.lastName })
          .from(supervisionArrangements)
          .leftJoin(confirmer, eq(confirmer.id, supervisionArrangements.confirmedByMemberId))
          .where(inArray(supervisionArrangements.submissionId, submissionIds)),
        // The officer's decisions AND the system email each one sent to the
        // member — correspondence about them, so it belongs in their copy.
        db
          .select({ submissionId: accreditationReviews.submissionId, decision: accreditationReviews.decision, note: accreditationReviews.note, emailSubject: accreditationReviews.emailSubject, emailBody: accreditationReviews.emailBody, createdAt: accreditationReviews.createdAt })
          .from(accreditationReviews)
          .where(inArray(accreditationReviews.submissionId, submissionIds)),
        db
          .select({ submissionId: accreditationAdminItems.submissionId, visibleToMember: accreditationAdminItems.visibleToMember, body: accreditationAdminItems.body, fileName: accreditationAdminItems.fileName, createdAt: accreditationAdminItems.createdAt })
          .from(accreditationAdminItems)
          .where(inArray(accreditationAdminItems.submissionId, submissionIds)),
        // A five-year re-accreditation's summary years typed by hand.
        db
          .select({ submissionId: reaccreditationSummaryYears.submissionId, year: reaccreditationSummaryYears.year, categoryAHours: reaccreditationSummaryYears.categoryAHours, categoryBHours: reaccreditationSummaryYears.categoryBHours, activityTypes: reaccreditationSummaryYears.activityTypes })
          .from(reaccreditationSummaryYears)
          .where(inArray(reaccreditationSummaryYears.submissionId, submissionIds)),
      ])
    : [[], [], [], [], []];
  const bySubmission = <T extends { submissionId: string }>(rows: T[]): Map<string, Omit<T, "submissionId">[]> => {
    const map = new Map<string, Omit<T, "submissionId">[]>();
    for (const { submissionId, ...rest } of rows) {
      if (!map.has(submissionId)) map.set(submissionId, []);
      map.get(submissionId)!.push(rest);
    }
    return map;
  };
  const cpdBySub = bySubmission(cpdRows);
  const summaryYearsBySub = bySubmission(summaryYearRows);
  const supervisionBySub = bySubmission(
    supervisionRows.map(({ confirmedByFullName, confirmedByFirstName, confirmedByLastName, confirmedByMemberId, confirmedByLinkedAt, ...a }) => ({
      ...a,
      // The member who confirmed it from the emailed link, when there is one:
      // the stable key beside the name, as everywhere in this file.
      confirmedBy: confirmedByMemberId ? { memberId: confirmedByMemberId, name: nameOf({ fullName: confirmedByFullName, firstName: confirmedByFirstName, lastName: confirmedByLastName }), linkedAt: iso(confirmedByLinkedAt) } : null,
    })),
  );

  // The other side of the same link: the supervision confirmations THIS person
  // gave, each one a sign-off of another member's hours at a point in time (not
  // a record of who supervises whom). Their act, so it travels with their record.
  const confirmedFor = alias(members, "confirmed_for");
  const confirmationsGiven = await db
    .select({
      memberId: confirmedFor.id,
      memberFullName: confirmedFor.fullName,
      memberFirstName: confirmedFor.firstName,
      memberLastName: confirmedFor.lastName,
      year: accreditationSubmissions.year,
      setting: supervisionArrangements.setting,
      fromDate: supervisionArrangements.fromDate,
      toDate: supervisionArrangements.toDate,
      totalHours: supervisionArrangements.totalHours,
      frequency: supervisionArrangements.frequency,
      confirmedAt: supervisionArrangements.confirmedAt,
      linkedAt: supervisionArrangements.confirmedByLinkedAt,
    })
    .from(supervisionArrangements)
    .innerJoin(accreditationSubmissions, eq(accreditationSubmissions.id, supervisionArrangements.submissionId))
    .innerJoin(confirmedFor, eq(confirmedFor.id, accreditationSubmissions.memberId))
    .where(eq(supervisionArrangements.confirmedByMemberId, memberId))
    .orderBy(desc(supervisionArrangements.confirmedAt));
  const reviewsBySub = bySubmission(reviewRows);
  const adminItemsBySub = bySubmission(adminItemRows);

  return {
    person: {
      id: person.id,
      // The public directory slug — part of who they were on the site, and the
      // handle any external link used.
      slug: person.slug,
      // The name is ONE field, and both of them are the member's own data.
      // `legalName` especially: it is what is filed with HMRC and UKCP under
      // their name, so a copy of "what the Society holds about me" that omitted
      // it would be incomplete in the way that matters most.
      // Keyed by the SCHEMA name, not the interface label. The export is a
      // machine-readable copy of the row, and the completeness guard checks
      // every members column appears here by its own name — so "name" would
      // read nicely and silently fail the check that the copy is complete.
      fullName: person.fullName,
      legalName: person.legalName,
      // The dying pair, still exported while it still exists — a member's copy
      // should show what the row actually holds, not a tidied view of it.
      firstName: person.firstName,
      lastName: person.lastName,
      email: person.email,
      // Theirs, given by them, and `pronounsPublic` is their own
      // choice about where it appears.
      pronouns: person.pronouns,
      pronounsPublic: person.pronounsPublic,
      // Private, and squarely personal data: what they told the Society
      // they need in order to take part.
      accessNeeds: person.accessNeeds,
      // Private contact details (the registration record, not the directory).
      phone: person.phone,
      address: person.address,
      addressLine2: person.addressLine2,
      postcode: person.postcode,
      town: person.town,
      country: person.country,
      // Derived from the placed address: the country the
      // geocoder found, for the UK the nation, and the region. Exported because they are
      // what the facets, the map and the report say about the person.
      placedCountry: person.placedCountry,
      placedNation: person.placedNation,
      placedRegion: person.placedRegion,
      workEmail: person.workEmail,
      latitude: person.latitude,
      longitude: person.longitude,
      // The public directory profile.
      bio: person.bio,
      avatarPath: person.avatarPath,
      speakerPhotoPath: person.speakerPhotoPath,
      speakerPhotoPermissionBy: person.speakerPhotoPermissionBy,
      speakerPhotoPermissionAt: person.speakerPhotoPermissionAt,
      // Replaced or removed, and still kept (services/photo-bin.ts).
      photosInBin: await binnedPhotosOf(memberId),
      speakerBio: person.speakerBio,
      tradingName: person.tradingName,
      website: person.website,
      languages: person.languages,
      accreditation: person.accreditation,
      registeredWith: person.registeredWith,
      memberOf: person.memberOf,
      ukcpNumber: person.ukcpNumber,
      ukcpRegistered: person.ukcpRegistered,
      // The UKCP register: when they first registered with UKCP, and their
      // round, as the Registration Officer holds them.
      ukcpFirstRegistered: person.ukcpFirstRegistered,
      ukcpRound: person.ukcpRound,
      settings: person.settings,
      clientTypes: person.clientTypes,
      workTypes: person.workTypes,
      // Fees and areas of experience. Published on their
      // listing, so they are as much part of "what the Society holds about me"
      // as the bio is — and the fee is the one thing a member is most likely to
      // want back if they rebuild a profile elsewhere.
      feePerSession: person.feePerSession,
      concessionaryRate: person.concessionaryRate,
      concessions: person.concessions,
      feesNote: person.feesNote,
      areasOfExperience: person.areasOfExperience,
      alsoTrainedIn: person.alsoTrainedIn,
      specialistTrainings: person.specialistTrainings,
      directoryOptIn: person.directoryOptIn,
      directoryUseHomeAddress: person.directoryUseHomeAddress,
      showCommitteePhoto: person.showCommitteePhoto,
      // Access rides with the address it describes, and THIS address is the
      // member's own — so it travels here, beside the postcode and the flag
      // that publishes it, while every practice address carries its own copy in
      // workLocations below. A member rebuilding a listing elsewhere needs the
      // part a disabled client searches on, whichever address it belongs to.
      homeAccessFeatures: person.homeAccessFeatures,
      // Consent — the flag AND its evidence (when and where it was given).
      marketingOptIn: person.marketingOptIn,
      marketingOptInAt: iso(person.marketingOptInAt),
      marketingOptInSource: person.marketingOptInSource,
      newsletterOptInAt: iso(person.newsletterOptInAt),
      unsubscribedAt: iso(person.unsubscribedAt),
      // When they proved this address was theirs, by opening the link a free-year
      // application sends. The member's own fact, and evidence: it is what
      // answers somebody who says they never confirmed anything.
      emailVerifiedAt: iso(person.emailVerifiedAt),
      // Record-keeping.
      filingState: person.filingState,
      archivedAt: iso(person.archivedAt),
      archivedReason: person.archivedReason,
      roles: await rolesOfMember(person.id),
      sourceRef: person.sourceRef,
      // What the old WordPress site last held for their name, bio and place:
      // their data too, sometimes differing from the record above.
      wpImported: person.wpImported,
      stripeCustomerId: person.stripeCustomerId,
      createdAt: iso(person.createdAt),
      updatedAt: iso(person.updatedAt),
      deletedAt: iso(person.deletedAt),
    },
    memberships: membershipRows.map(isoDates),
    membershipHistory: periods.map((p) => ({ ...p, startedAt: iso(p.startedAt), endedAt: iso(p.endedAt) })),
    tierChanges: tierChanges.map((c) => ({ ...c, changedAt: iso(c.changedAt) })),
    payments: payments.map(isoDates),
    giftAidDeclarations: giftAid.map((g) => ({ ...g, createdAt: iso(g.createdAt as Date | null) })),
    events: tickets.map((t) => ({ ...t, startsAt: iso(t.startsAt), cancelledAt: iso(t.cancelledAt) })),
    eventsOrganised: organised.map((e) => ({ ...e, startsAt: iso(e.startsAt) })),
    eventsSpokenAt: eventRoles.map((e) => ({ ...e, startsAt: iso(e.startsAt) })),
    placeEmailRequests: waiting.map((w) => ({ ...w, startsAt: iso(w.startsAt), askedAt: iso(w.askedAt), lastEmailedAt: iso(w.lastEmailedAt) })),
    // Uploaded files appear by name, like every other attachment here.
    proposals,
    cpdCertificates: certRows.map((c) => ({ ...c, issuedAt: iso(c.issuedAt) })),
    // Former only: the current address is under `person`.
    formerMailingListAddresses: formerAddresses.filter((f) => f.email !== person.email.trim().toLowerCase()).map((f) => ({ ...f, recordedAt: iso(f.recordedAt) })),
    officeNotes: notes.map((n) => ({ body: n.body, author: n.author, createdAt: iso(n.createdAt) })),
    communications: comms.map((c) => ({ channel: c.channel, kind: c.kind, subject: c.subject, body: c.body, sentAt: iso(c.sentAt) })),
    campaignEmails: campaignDeliveries.map((d) => ({ ...d, sentAt: iso(d.sentAt), clickedAt: iso(d.clickedAt), convertedAt: iso(d.convertedAt) })),
    // Category opt-OUTs only: no row means subscribed to that category (the
    // master switch is person.marketingOptIn above).
    // A row is an opt-out, or (a category that follows another) an explicit opt-in held under `<key>:in`.
    emailCategoryOptOuts: categoryOptOuts.filter((p) => !p.category.endsWith(":in")).map((p) => ({ category: p.category, optedOutAt: iso(p.optedOutAt) })),
    emailCategoryOptIns: categoryOptOuts.filter((p) => p.category.endsWith(":in")).map((p) => ({ category: p.category.slice(0, -3), optedInAt: iso(p.optedOutAt) })),
    // Asked, and answered or skipped. The answers themselves are separated on
    // submission and carry nothing that points back here, so they are not in
    // this file and could not be put in it — see equality_prompts above.
    equalityMonitoring: equalityAsks.map((e) => ({ cycle: e.cycle, state: e.state, recordedAt: iso(e.updatedAt) })),
    onboarding: onboarding.map((o) => ({
      invitedAt: iso(o.invitedAt),
      emailSentAt: iso(o.emailSentAt),
      passwordSetAt: iso(o.passwordSetAt),
      completedAt: iso(o.completedAt),
      dismissedAt: iso(o.dismissedAt),
    })),
    // Newest cycle first, like every other dated list in this file.
    renewalChecks: renewalChecks.map((r) => ({
      cycleEnd: r.cycleEnd,
      step: r.step,
      wantsListing: r.wantsListing,
      startedAt: iso(r.startedAt),
      completedAt: iso(r.completedAt),
    })),
    workLocations: locations.map((l) => ({ ...l, createdAt: iso(l.createdAt) })),
    directoryEnquiries: enquiries.map((e) => ({ outcome: e.outcome, receivedAt: iso(e.createdAt) })),
    directoryStatistics: listingDays.map((d) => ({
      day: d.day,
      profileViews: d.profileViews,
      websiteClicks: d.websiteClicks,
    })),
    affiliations: affiliationRows.map((a) => ({ ...a, recordedAt: iso(a.recordedAt) })),
    committeeAppointments: committeeRows,
    accreditationRenewals: submissions.map((s) => ({
      year: s.year,
      round: s.round,
      kind: s.kind,
      status: s.status,
      ukcpOtherColleges: s.ukcpOtherColleges,
      insuranceProvider: s.insuranceProvider,
      insurancePolicyNo: s.insurancePolicyNo,
      insuranceExpiry: s.insuranceExpiry,
      insuranceEvidence: s.insuranceEvidence,
      insuranceEvidenceName: s.insuranceEvidenceName,
      insuranceCoversOnline: s.insuranceCoversOnline,
      privateClientHours: s.privateClientHours,
      privateSupervisionProvidedHours: s.privateSupervisionProvidedHours,
      privateSupervisionPeerHours: s.privateSupervisionPeerHours,
      institutionName: s.institutionName,
      institutionRole: s.institutionRole,
      institutionalClientHours: s.institutionalClientHours,
      declComplaints: s.declComplaints,
      declComplaintsDetail: s.declComplaintsDetail,
      declDisciplined: s.declDisciplined,
      declDisciplinedDetail: s.declDisciplinedDetail,
      declCriminal: s.declCriminal,
      declCriminalDetail: s.declCriminalDetail,
      declSuspended: s.declSuspended,
      declSuspendedDetail: s.declSuspendedDetail,
      declarationSignedAt: iso(s.declarationSignedAt),
      reflection: s.reflection,
      reflectionName: s.reflectionName,
      feeAmountPennies: s.feeAmountPennies,
      feePaid: s.feePaid,
      feePaidAt: iso(s.feePaidAt),
      createdAt: iso(s.createdAt),
      cpdEntries: (cpdBySub.get(s.id) ?? []).map((c) => ({ ...c, createdAt: iso(c.createdAt) })),
      summaryYearsEntered: summaryYearsBySub.get(s.id) ?? [],
      supervisionArrangements: (supervisionBySub.get(s.id) ?? []).map((a) => ({ ...a, confirmedAt: iso(a.confirmedAt) })),
      officerReviews: (reviewsBySub.get(s.id) ?? []).map((r) => ({ ...r, createdAt: iso(r.createdAt) })),
      officerItems: (adminItemsBySub.get(s.id) ?? []).map((i) => ({ ...i, createdAt: iso(i.createdAt) })),
    })),
    supervisionConfirmationsGiven: confirmationsGiven.map(({ memberFullName, memberFirstName, memberLastName, confirmedAt, linkedAt, ...c }) => ({
      ...c,
      memberName: nameOf({ fullName: memberFullName, firstName: memberFirstName, lastName: memberLastName }),
      confirmedAt: iso(confirmedAt),
      linkedAt: iso(linkedAt),
    })),
    journalAuthorship: authored,
    journalIssuesEdited: issueEditorRows,
    archiveReviews: reviewerRows.map((r) => ({ ...r, createdAt: iso(r.createdAt) })),
  };
}

/** What a per-person export without The UKCP file says it leaves out. */
export const UKCP_FILE_LEFT_OUT =
  "UKCP renewal submissions and the supervision confirmations this person gave are not included: they need The UKCP file permission.";

/** One person's whole record: the sections of the per-person export. */
export type MemberRecord = NonNullable<Awaited<ReturnType<typeof memberRecord>>>;

/**
 * Everything held about one person, as a JSON file for the office to keep, with
 * an Activity line naming who took it.
 */
export async function exportMemberRecord(actor: Actor, memberId: string, now: Date = new Date()): Promise<MemberExport | null> {
  // WRITE, not read: taking a copy out of Harbour is a bigger act than reading
  // the record on screen, and it is the same bar the People-list export uses.
  assertSection(actor, "people", "write");
  const full = await memberRecord(memberId);
  if (!full) return null;
  const { person } = full;
  // 🛑 THE UKCP FILE IS ITS OWN PERMISSION (staff permissions decision 4): the
  // renewal submissions (declarations, insurance, hours, CPD, supervision) and
  // the confirmations they gave go only to a caller who may read it. Left out,
  // the file says so in one line, so a subject access request is answered by
  // someone holding The UKCP file, never by a copy that looks whole.
  //
  // With the UKCP module off (lib/modules.ts) there is no UKCP file to leave
  // out: its parts go silently, the person's UKCP register with them, and the
  // copy is whole.
  const ukcpOn = moduleOn("ukcp");
  const ukcpFile = can(actor, "person.ukcp-file", "read");
  const { accreditationRenewals: _renewals, supervisionConfirmationsGiven: _given, ...rest } = full;
  const { ukcpRegistered: _registered, ukcpFirstRegistered: _first, ukcpRound: _round, ...personOff } = person;
  const record = ukcpFile ? full : ukcpOn ? rest : { ...rest, person: personOff };
  const wholeRecord = ukcpFile || !ukcpOn;

  const payload = {
    // Provenance on the file itself. Somebody opening this in two years needs to
    // know what it is, when it was taken and who by, without the covering email.
    exportedAt: iso(now),
    exportedBy: actor?.id ?? null,
    source: `Harbour (${ORG_NAME})`,
    // NOT "a complete copy": it isn't, and the one person who cannot check is
    // the one reading this file after the record was erased. Attached files live
    // in object storage and only their filenames travel (see the doc comment on
    // memberRecord), so a record with an insurance certificate or CPD evidence
    // exports the list and not the documents. Said here as well as in the erase
    // dialog, because these two artefacts are read years apart.
    note:
      "A copy of one member record, taken from Harbour. It is not maintained and will not reflect later changes or deletions. " +
      "ATTACHED FILES ARE NOT IN HERE: insurance certificates, CPD evidence and other uploads appear as filenames only; " +
      "their contents stayed in Harbour's object storage and are gone if the record was erased. " +
      "HARBOUR CANNOT READ THIS FILE BACK IN: there is no import. Rebuilding a record from it is a manual job for a developer, " +
      "which is why the stable keys (tier slug, event slugs) are here alongside the human labels.",
    ...(wholeRecord ? {} : { notIncluded: UKCP_FILE_LEFT_OUT }),
    ...record,
  };

  // The Activity line is not optional. A complete copy of somebody's record
  // leaving Harbour is exactly the event the audit trail exists for, and it is
  // the only trace once the file is on somebody's laptop.
  await recordAudit({
    actor,
    action: "export.people",
    subjectId: memberId,
    subjectLabel: nameOf(person),
    detail: { wholeRecord, ukcpFile, payments: record.payments.length, notes: record.officeNotes.length, communications: record.communications.length },
  });

  return { filename: filenameFor(person.firstName, person.lastName, now), json: JSON.stringify(payload, null, 2) };
}
