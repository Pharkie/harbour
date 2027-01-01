import { createHash } from "node:crypto";

import { and, count, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import {
  accreditationAdminItems,
  committeeAppointments,
  apiKeyHolds,
  auditLog,
  accreditationSubmissions,
  contributions,
  cpdEntries,
  emailRecipients,
  emailSuppressions,
  equalityPrompts,
  erasedPeople,
  eventTickets,
  eventWaitingList,
  memberCommunications,
  memberNotes,
  memberRoles,
  members,
  memberships,
  appSettings,
  supervisionArrangements,
  siteFilesBin,
} from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { countOf } from "../lib/format.js";
import { roleCan, type Section } from "../lib/capabilities.js";
import { assertSection, type Actor } from "./authz.js";
import { MEMBER_LINKS, splitRef } from "./member-links.js";
import { recordAudit, recordAuditIn } from "./audit.js";
import { isStripeConfigured } from "./stripe-client.js";
import { deleteMemberProposals, memberProposalHoldings } from "./event-proposals.js";
import { revokeTicketRegistration } from "./event-zoom.js";
import { photosBinnedFor, sweepErasedPhotos } from "./photo-bin.js";
import { deleteObject } from "./storage.js";
import { headshotsOfPeople, removeHeadshotRows } from "./site-media.js";
import { assertMayEndStaffLogin } from "./staff-logins.js";
import { liveMembership } from "./membership-check.js";
import { UNCONFIRMED_REFUND_NOTE } from "./stripe-refunds.js";
import { nameOf } from "../lib/member-name.js";

// Erasing ONE member record (design Rev B §25).
//
// 🛑 ONE RECORD AT A TIME, AND THE CAP IS ONE. There is deliberately no bulk
// erase, in the interface or here: this function takes a single id and must
// never take an array. Bigger jobs are logged by the office and run against the
// database by a developer, with what was run recorded in Activity. The one
// person's merged duplicates go with them: they are the same person.
//
// 🛑 THERE IS NO RESTORE WINDOW: a record kept for thirty days has not been
// erased. Archive is the reversible action; erase is today and final. The
// export taken before the erase is the only way back.

/**
 * What an erasure actually does to this person's records — counted, not
 * assumed.
 *
 * "Are you sure?" adds a click and no information. The office is usually acting
 * on an erasure request and has to be able to tell the member the truth, so the
 * truth is the dialog's content.
 *
 * The two columns follow the FOREIGN KEYS, which already encode the answer:
 * `on delete cascade` goes with the person, `on delete set null` stays as an
 * anonymised row. That is worth knowing because it means the inventory cannot
 * drift from what the database will actually do — if somebody adds a table, the
 * FK they choose IS the retention decision.
 */
export type EraseInventory = {
  /** Gone today, with the record. */
  deleted: { label: string; count: number | null }[];
  /** Kept, anonymised, each with the reason ON the line — not in a help page
   *  nobody opens at that moment. */
  kept: { label: string; count: number; reason: string }[];
  /** True when something is kept, which is nearly always. We cannot promise
   *  total erasure, so the dialog must not imply it. */
  partial: boolean;
};

/**
 * Every storage key this person's records point at: the photograph, insurance
 * certificates, five-year reflections, CPD evidence, supervision confirmations
 * and the files the Registration Officer attached to their renewals. 🛑 Collected BEFORE the
 * row delete: the cascade destroys the only index to these files, so a key
 * missed here is a file orphaned forever.
 */
async function storageKeysFor(memberId: string): Promise<string[]> {
  const [person] = await db.select({ avatarPath: members.avatarPath, speakerPhotoPath: members.speakerPhotoPath }).from(members).where(eq(members.id, memberId)).limit(1);
  const subs = await db
    .select({ id: accreditationSubmissions.id, key: accreditationSubmissions.insuranceEvidenceKey, reflectionKey: accreditationSubmissions.reflectionKey })
    .from(accreditationSubmissions)
    .where(eq(accreditationSubmissions.memberId, memberId));
  const subIds = subs.map((s) => s.id);
  const [cpd, sup, officerFiles] = subIds.length
    ? await Promise.all([
        db.select({ key: cpdEntries.evidenceKey }).from(cpdEntries).where(inArray(cpdEntries.submissionId, subIds)),
        db.select({ key: supervisionArrangements.confirmationKey }).from(supervisionArrangements).where(inArray(supervisionArrangements.submissionId, subIds)),
        db.select({ key: accreditationAdminItems.fileKey }).from(accreditationAdminItems).where(inArray(accreditationAdminItems.submissionId, subIds)),
      ])
    : [[], [], []];
  // Files attached to their conference proposals. They hang off the proposal's
  // form answers, which carry no member id at all — the one place a file of
  // theirs is not reachable from a member-keyed row.
  const { fileKeys: proposalFiles } = await memberProposalHoldings(memberId);
  const binned = await db.select({ key: siteFilesBin.storageKey }).from(siteFilesBin).where(photosBinnedFor([memberId]));
  return [person?.avatarPath, person?.speakerPhotoPath, ...binned.map((b) => b.key), ...subs.flatMap((s) => [s.key, s.reflectionKey]), ...cpd.map((r) => r.key), ...sup.map((r) => r.key), ...officerFiles.map((r) => r.key), ...proposalFiles].filter((k): k is string => Boolean(k));
}

/** What the reader's role may read, for words that name an email or an unpublished event. */
const readsOf = (actor: Actor) => (section: Section) => roleCan(actor, section, "read");

export async function eraseInventory(actor: Actor, memberId: string): Promise<EraseInventory | null> {
  assertSection(actor, "people", "write");
  const [person] = await db.select({ id: members.id, email: members.email }).from(members).where(eq(members.id, memberId)).limit(1);
  if (!person) return null;
  // Every record the erase takes: the person and the duplicates merged into them.
  const duplicates = await mergedInto(memberId);
  const ids = [memberId, ...duplicates.map((d) => d.id)];

  // Each row the erase keeps anonymised (`on delete set null`) is counted from
  // services/member-links.ts, which names the line the dialog shows for it; the
  // rest are counted here.
  const n = async (rows: Promise<{ n: number }[]>): Promise<number> => (await rows)[0]?.n ?? 0;
  const keptLinks = Object.entries(MEMBER_LINKS).flatMap(([ref, l]) => ("kept" in l && l.kept ? [{ ref: splitRef(ref), kept: l.kept }] : []));
  const keptCounts = Promise.all(
    keptLinks.map(({ ref: [table, column] }) =>
      db.execute<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(table)} where ${sql.identifier(column)} in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`).then((r) => Number(r[0]?.n ?? 0)),
    ),
  );
  const [linked, notes, comms, files, suppressed, equalityAnswered, proposals, waiting, headshots] = await Promise.all([
    keptCounts,
    n(db.select({ n: count() }).from(memberNotes).where(inArray(memberNotes.memberId, ids))),
    n(db.select({ n: count() }).from(memberCommunications).where(inArray(memberCommunications.memberId, ids))),
    // Counted from the same collector the erase uses, over the same records,
    // so the dialog cannot promise a file the erase won't take (or stay silent
    // about one it will).
    Promise.all(ids.map(storageKeysFor)).then((k) => k.flat().length),
    n(db.select({ n: count() }).from(emailSuppressions).where(eq(emailSuppressions.email, person.email))),
    // 🛑 THE PROMPT ROW, NOT THE ANSWERS — and it is on the KEPT list rather
    // than the deleted one for a reason the office is asked to say out loud.
    // The prompt row is deleted with the record like any member-linked row; the
    // ANSWERS cannot be, because equality_responses holds no member id and
    // there is nothing to find. The form states that price before submission,
    // and the dialog has to state it too, or the office promises an erasure it
    // cannot perform.
    n(
      db
        .select({ n: count() })
        .from(equalityPrompts)
        .where(and(inArray(equalityPrompts.memberId, ids), eq(equalityPrompts.state, "responded"))),
    ),
    // Their conference proposals, answers and all. Deleted, not kept: a
    // proposal is their own words about themselves.
    Promise.all(ids.map(memberProposalHoldings)).then((h) => ({ count: h.reduce((sum, x) => sum + x.count, 0), signedOut: h.flatMap((x) => x.signedOut) })),
    // Their requests to be emailed when a place comes up at an event: ON DELETE
    // CASCADE, so they go with the record, and the dialog says so.
    n(db.select({ n: count() }).from(eventWaitingList).where(inArray(eventWaitingList.memberId, ids))),
    // The headshots on their event entries sit in the website file library, not
    // in any row of theirs: counted by the same test the erase deletes by.
    headshotsOfPeople(ids, readsOf(actor)),
  ]);

  const mailchimp = await (await import("./mailchimp-sync.js")).mailchimpErasureApplies();
  // A customer id on the record, or only a subscription id on a membership row
  // (a customer that was nulled, or never stored): both mean Stripe holds them.
  const stripeCustomers =
    (await n(db.select({ n: count() }).from(members).where(and(inArray(members.id, ids), isNotNull(members.stripeCustomerId))))) +
    (await n(db.select({ n: count() }).from(memberships).where(and(inArray(memberships.memberId, ids), isNotNull(memberships.stripeSubscriptionId)))));

  const kept = [
    ...keptLinks.map(({ kept: k }, i) => ({ label: countOf(linked[i]!, ...k.label), count: linked[i]!, reason: k.reason })),
    // The one address we keep, and the office should be able to say why: it is
    // what stops us mailing someone who bounced or complained.
    { label: countOf(suppressed, "do-not-email record"), count: suppressed, reason: "The only thing that stops us emailing them again" },
    {
      label: countOf(equalityAnswered, "equality monitoring response"),
      count: equalityAnswered,
      reason: "Separated from the record when they were sent, so there is no row to delete. They were told this before answering.",
    },
    // A headshot something else still uses stays in Website files: said here, and
    // again in the result, so the office can remove it by hand if it should go.
    ...headshots.kept.map((h) => ({ label: `Website file “${h.title}”`, count: 1, reason: `Still used on ${h.usedOn.join(", ")}, so it stays. Remove it in Website files if it should go.` })),
  ].filter((k) => k.count > 0);

  return {
    deleted: [
      { label: "Profile, contact details, photo", count: null },
      { label: "Public Find a therapist listing", count: null },
      { label: "Sign-in and password", count: null },
      { label: countOf(notes, "office note"), count: notes },
      { label: countOf(comms, "email record"), count: comms },
      { label: countOf(proposals.count, "conference proposal"), count: proposals.count },
      // Found by their address, not by a sign-in: named so staff can see one
      // that is not theirs before erasing.
      ...proposals.signedOut.map((p) => ({ label: `Sent signed-out under their address: "${p.title}" by ${p.guestName || "(no name)"}`, count: null })),
      { label: countOf(waiting, "request to be emailed when an event place comes up", "requests to be emailed when an event place comes up"), count: waiting },
      // Named separately from the profile line: these are the uploaded FILES
      // (photograph, insurance certificates, CPD evidence, supervision
      // confirmations), which the erase removes from storage.
      { label: countOf(files, "uploaded file"), count: files },
      // Each by title: the library file is deleted for good, not binned, and the
      // title is what the office knows it by.
      ...headshots.free.map((h) => ({ label: `Speaker headshot in Website files: “${h.title}”`, count: 1 })),
      ...(mailchimp ? [{ label: "Mailchimp contact, permanently", count: null }] : []),
      // The customer, its saved card and any subscription still running go.
      // The charges and invoices already made stay in Stripe's records, and
      // those carry the payer's name, email and billing address.
      ...(stripeCustomers ? [{ label: "Stripe customer and any subscription, permanently", count: null }] : []),
      // The duplicates merged into them go too: the same person, so the same erasure.
      ...(duplicates.length
        ? [{ label: `${countOf(duplicates.length, "merged record")}: ${duplicates.map((d) => nameOf(d) || "(no name)").join(", ")}`, count: null }]
        : []),
    ],
    kept,
    partial: kept.length > 0,
  };
}

/** `storage`: a file could not be deleted, so nothing was erased.
 *  `stripe`: Stripe would not end a subscription or delete the customer, so
 *  nothing was erased.
 *  `stripe_off`: Harbour holds Stripe ids but Stripe is not connected here, so
 *  they cannot be ended and nothing was erased.
 *  `paid_mid_erase`: Stripe holds a payment Harbour had not recorded (a card
 *  retry mid-erase, or one whose webhook is late) or one for a period still
 *  running, so the subscription is cancelled with the money taken; the office
 *  checks it and refunds it.
 *  `still_a_member`: the membership is live (or a join is in flight). */
export type EraseResult =
  | { ok: true; mailchimpByHand?: string[]; mailchimpToCheck?: string[]; keptFiles?: string[] }
  | { ok: false; reason: "not_found" | "name_mismatch" | "storage" | "stripe" | "stripe_off" | "still_a_member" }
  /** The invoices to look up in Stripe: not recorded here, or for a period still running. */
  | { ok: false; reason: "paid_mid_erase"; unrecorded: string[]; running: string[] };

/** What staff are told when an erase stops for money, naming the invoices. */
export function paidMidEraseMessage({ unrecorded, running }: { unrecorded: string[]; running: string[] }): string {
  const named = (ids: string[]) => `invoice${ids.length === 1 ? "" : "s"} ${ids.join(", ")}`;
  return [
    unrecorded.length ? `Stripe has a payment from them that Harbour hadn't recorded (${named(unrecorded)}).` : "",
    running.length ? `They've paid for a period that hasn't ended yet (${named(running)}).` : "",
    "Their subscription has been cancelled and they haven't been erased. Check it in Stripe, refund it if it's owed, then erase again.",
  ].filter(Boolean).join(" ");
}

/**
 * The one definition of an erased person's email fingerprint.
 *
 * SHA-256 of the trimmed, lower-cased address, hex. Exported because the WP
 * importer has to compute the same value from the snapshot side
 * (`scripts/migrate/import-wp-members-write.ts`) — two hashes of two different
 * normalisations would mean the tombstone never matches and the whole guard
 * fails open, which is the failure mode it exists to prevent. The importer
 * already lower-cases and trims before mapping, so both sides hash the same
 * string; this function does it again anyway rather than trusting a caller.
 */
export const emailFingerprint = (email: string): string => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");

/**
 * Erase one record, for good.
 *
 * THE GATE IS THE PERSON'S NAME, matched case-insensitively and trimmed. Being
 * pedantic about capitals tests typing accuracy, not intent — and the point of
 * the gate is that the destructive action cannot be reached by return-key
 * reflex, which a trimmed case-insensitive match still guarantees.
 */
export async function eraseMember(actor: Actor, memberId: string, typedName: string): Promise<EraseResult> {
  assertSection(actor, "people", "write");
  await assertMayEndStaffLogin(actor, memberId, "erase");
  const [person] = await db
    // email + sourceRef are read here, while the row still exists, for the
    // tombstone written below — after the delete there is nothing left to read.
    .select({ id: members.id, fullName: members.fullName, firstName: members.firstName, lastName: members.lastName, email: members.email, sourceRef: members.sourceRef })
    .from(members)
    .where(eq(members.id, memberId))
    .limit(1);
  if (!person) return { ok: false, reason: "not_found" };

  const expected = nameOf(person).toLowerCase().replace(/\s+/g, " ");
  if (typedName.trim().toLowerCase().replace(/\s+/g, " ") !== expected) return { ok: false, reason: "name_mismatch" };

  // A staff record's roles go with it by cascade and write no role change, so
  // what they held is read now, to tell the superadmins afterwards.
  const heldStaffRoles = (await db.select({ role: memberRoles.role }).from(memberRoles).where(eq(memberRoles.memberId, memberId))).map((r) => r.role);

  // 🛑 EVERY RECORD THAT WAS THIS PERSON. A merge keeps the duplicate as a
  // soft-deleted row with its name, phone and address (services/member-merge.ts),
  // pointing at the survivor through `merged_into_id`. Each one, and anything
  // merged into it in turn, is erased below by the same steps as the person.
  const duplicates = await mergedInto(memberId);
  const records = [person, ...duplicates];

  // 🛑 THE PAYMENTS HARBOUR HOLDS AS THIS STARTS, so that one Stripe has and
  // this list does not is money to check (`endStripeForErasure`), whenever it
  // was paid and whenever its webhook lands.
  const invoicesHeld = (
    await db
      .select({ id: contributions.stripeInvoiceId })
      .from(contributions)
      .where(and(inArray(contributions.memberId, records.map((r) => r.id)), isNotNull(contributions.stripeInvoiceId)))
  ).map((r) => r.id!);

  // 🛑 NOT WHILE THE MEMBERSHIP IS LIVE, the rule archiving keeps
  // (member-archive.ts) and the same question: a person erased mid-term has
  // paid for the term. A request logged on a live member is archived once the
  // membership ends (erasure-requests.ts), ready to erase then. Asked before the
  // Checkout is closed (a live member's open page is none of our business, and
  // closing it would be a side effect of a refusal), and again after, because
  // closing a paid session settles it.
  const stillAMember = async () =>
    Boolean(
      (
        await db
          .select({ id: memberships.id })
          .from(memberships)
          .where(and(inArray(memberships.memberId, records.map((r) => r.id)), or(eq(memberships.status, "pending"), liveMembership(new Date()))))
          .limit(1)
      )[0],
    );
  if (await stillAMember()) return { ok: false, reason: "still_a_member" };

  // 🛑 AN OPEN MEMBERSHIP CHECKOUT IS CLOSED FIRST. A rejoin by an archived
  // person, or a paid join by a contact, writes no pending membership row; only
  // `members.membership_checkout_session_id` records it, so the check below
  // would pass and the page would stay payable, opening a live subscription
  // for nobody. A session that was already paid is settled by this call and
  // counts as a membership; one Stripe cannot answer about stops the erase.
  const { closeEarlierMembershipCheckout } = await import("./stripe.js");
  for (const r of records) {
    const closed = await closeEarlierMembershipCheckout(r.id);
    if (closed === "paid") return { ok: false, reason: "still_a_member" };
    if (closed === "unknown") return { ok: false, reason: "stripe" };
  }

  if (await stillAMember()) return { ok: false, reason: "still_a_member" };

  // 🛑 STRIPE ENDS BEFORE ANYTHING IS DELETED. Lapse spares a subscription
  // Stripe is still retrying (past_due, unpaid), and a lapse-time cancel can
  // fail, so a record that is not live can still carry a subscription that
  // would renew and bill a card with no member behind it. Every subscription
  // and Stripe customer of every record goes, found by the ids held here and by
  // the memberId Stripe's own copies carry, while the ids can still be read. A
  // refusal from Stripe stops the erase with the record whole; trying again is
  // safe.
  const recordIds = records.map((r) => r.id);
  const subs = await db.selectDistinct({ id: memberships.stripeSubscriptionId }).from(memberships).where(and(inArray(memberships.memberId, recordIds), isNotNull(memberships.stripeSubscriptionId)));
  const customers = await db.select({ id: members.stripeCustomerId }).from(members).where(and(inArray(members.id, recordIds), isNotNull(members.stripeCustomerId)));
  const { endStripeForErasure } = await import("./stripe-mandates.js");
  // 🛑 THE LIST IS SAVED BEFORE STRIPE IS TOUCHED, and kept until a scan
  // completes: after a refusal, a crash after the cancel, or beside a second
  // erase, a payment recorded in the meantime is still named. An invoice the
  // office has already been told about does not stop them twice.
  const [lastStripeAttempt] = await db.select({ detail: auditLog.detail }).from(auditLog)
    .where(and(eq(auditLog.subjectId, memberId), inArray(auditLog.action, ["membership.erase_scan_started", "membership.erase_stripe"])))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id)).limit(1);
  const pendingInvoices = lastStripeAttempt?.detail?.paymentScanKnownInvoices;
  const scanKnownInvoices = Array.isArray(pendingInvoices) ? (pendingInvoices as string[]) : invoicesHeld;
  const told = await db.select({ detail: auditLog.detail }).from(auditLog)
    .where(and(eq(auditLog.subjectId, memberId), eq(auditLog.action, "membership.erase_refund_owed")));
  const toldInvoices = new Set(told.flatMap((r) => (r.detail?.invoices as string[] | undefined) ?? []));
  const saved = await db.select({ detail: auditLog.detail }).from(auditLog)
    .where(and(eq(auditLog.subjectId, memberId), eq(auditLog.action, "membership.erase_scan_started")));
  const savedRunning = new Set(saved.map((r) => r.detail?.runningInvoice).filter((id): id is string => typeof id === "string" && !toldInvoices.has(id)));
  // Both throw if they cannot be written, so nothing is cancelled without them.
  const saveScan = (detail: Record<string, unknown>) =>
    recordAuditIn(db, { actor, action: "membership.erase_scan_started", subjectId: memberId, subjectLabel: nameOf(person), detail: { paymentScanKnownInvoices: scanKnownInvoices, ...detail } });
  // Whenever Stripe is connected: its search can find a subscription that no id
  // held here names.
  const scanStarts = !pendingInvoices && isStripeConfigured();
  if (scanStarts) await saveScan({});
  const stripeEnded = await endStripeForErasure({
    memberIds: recordIds,
    knownInvoices: new Set([...scanKnownInvoices, ...toldInvoices]),
    savedRunning,
    saveRunning: async (runningInvoice) => void (await saveScan({ runningInvoice })),
    subscriptionIds: subs.map((s) => s.id).filter((id): id is string => Boolean(id)),
    customerIds: customers.map((c) => c.id).filter((id): id is string => Boolean(id)),
  });
  // 🛑 MONEY TO CHECK. Decided from what Stripe said (a paid invoice not held
  // when this began, or one for a period still running), never from whether the
  // webhooks have arrived: `invoice.paid` and the
  // `customer.subscription.deleted` our cancel fires may both be unapplied, or
  // both applied (which writes the membership cancelled from today, so it is
  // not live either). The person is left cancelled with the money taken, and
  // the office is told to check it. Written BEFORE the entry below, which
  // closes the scan.
  if (stripeEnded.paidMidErase.length) {
    await recordAudit({
      actor,
      action: "membership.erase_refund_owed",
      subjectId: memberId,
      subjectLabel: nameOf(person),
      detail: { subscriptions: stripeEnded.paidMidErase, invoices: [...stripeEnded.unrecordedInvoices, ...stripeEnded.runningInvoices] },
    });
  }
  // 🛑 WRITTEN NOW, before any later step can refuse: what Stripe ended cannot
  // be undone, and a storage refusal below leaves the record whole with its
  // customer gone. The same entry names what Stripe refused, so a permanent
  // refusal (a restricted key, say) can be told from an outage.
  if (stripeEnded.subscriptions.length || stripeEnded.customers.length || stripeEnded.notFound.length || stripeEnded.paidMidErase.length || stripeEnded.failed || pendingInvoices || scanStarts) {
    if (stripeEnded.failed) console.error(`[member-erase] Stripe refused ${stripeEnded.failed.what} ${stripeEnded.failed.id} —`, stripeEnded.failed.error);
    await recordAudit({ actor, action: "membership.erase_stripe", subjectId: memberId, subjectLabel: nameOf(person), detail: {
      ...stripeEnded,
      ...(stripeEnded.failed ? { paymentScanKnownInvoices: scanKnownInvoices } : {}),
    } });
  }
  // 🛑 A DELETED CUSTOMER IS NOT KEPT AS THE PERSON'S, whatever refuses next:
  // the record stays whole after a refusal, and `ownCardCaptureUrl` would open
  // a portal on an id Stripe no longer has.
  // `notFound` ids are cleared too (Stripe has no such customer in this mode),
  // but stay named in the audit entry above, since one may belong to the other
  // Stripe mode (live against test) and be live there.
  const gone = [...stripeEnded.customers, ...stripeEnded.notFound];
  if (gone.length) await db.update(members).set({ stripeCustomerId: null }).where(and(inArray(members.id, recordIds), inArray(members.stripeCustomerId, gone)));
  // Before a failure: the office has been told (above), so "try again" alone
  // would erase them with the payment never seen.
  if (stripeEnded.paidMidErase.length) return { ok: false, reason: "paid_mid_erase", unrecorded: stripeEnded.unrecordedInvoices, running: stripeEnded.runningInvoices };
  if (stripeEnded.failed) return { ok: false, reason: stripeEnded.failed.what === "not_configured" ? "stripe_off" : "stripe" };
  // Asked again for a change that is not Stripe's (a join started, dates set by
  // staff mid-erase). No refund note: nobody is known to have paid.
  if (await stillAMember()) return { ok: false, reason: "still_a_member" };

  // Collect the storage keys BEFORE anything is deleted — the cascade takes the
  // rows that name these files with it, and an unnamed file cannot be found
  // again. A failure here aborts the erase with the record still intact rather
  // than half-done.
  // Their guest-speaker headshots in the website file library are theirs too,
  // unless something else uses them (`headshotsOfPeople`): those stay, named.
  const headshots = await headshotsOfPeople(recordIds, readsOf(actor));
  const keys = [...(await Promise.all(records.map((r) => storageKeysFor(r.id)))).flat(), ...headshots.free.flatMap((h) => h.keys)];
  // And their conference proposals' submissions, for the same reason: the
  // answers hold no member id, so the cascade from `members` cannot find them.
  const submissionIds = (await Promise.all(records.map((r) => memberProposalHoldings(r.id)))).flatMap((p) => p.submissionIds);

  // 🛑 THE FILES FIRST, AND A REFUSAL STOPS THE ERASE. The dialog tells the
  // office these files are deleted today, and they go to the member with that.
  // So each must leave R2 AND the box's backup copy (`everywhere`), and if
  // storage refuses one, nothing below runs: the record stays whole, the office
  // is told, and trying again is safe because a file already gone counts as
  // deleted. The other order would erase the person and leave a file of theirs
  // behind with nobody to say so.
  const removed = await Promise.all(keys.map((k) => deleteObject(k, { everywhere: true })));
  if (removed.includes(false)) return { ok: false, reason: "storage" };
  await db.delete(siteFilesBin).where(photosBinnedFor(recordIds));

  // 🛑 MAILCHIMP, WHILE THE ADDRESSES CAN STILL BE READ: once the rows go, no
  // sync can find them to archive, and archiving would keep name and email
  // anyway. A failure does not stop the erase (no retry queue): it is recorded
  // below and told to the office, who remove the contact by hand.
  const { deleteFromMailchimpForErasure, forgetHeldAddresses, formerAddressesOf } = await import("./mailchimp-sync.js");
  // Their recorded former addresses too: not what campaigns were sent to, which
  // can hold an address once mistyped onto the record, and never one somebody
  // else now holds, because the delete is permanent.
  const former = await formerAddressesOf(recordIds);
  const free = new Set(await heldByNobodyElse(former.map((f) => f.email), recordIds));
  const { byHand: mailchimpByHand, check: mailchimpToCheck } = await deleteFromMailchimpForErasure(
    records.map((r) => r.email).filter((e) => !e.endsWith("@deleted.invalid")),
    former.filter((f) => free.has(f.email)),
  );
  await forgetHeldAddresses([...records.map((r) => r.email), ...free]);

  // Rows with nobody attached are found by address, so the addresses are read
  // now, while the rows that hold the earlier ones are still there.
  const theirs = await addressesAndNames(records);
  const leftAlone = await underTheirAddressInAnotherName(theirs, recordIds);

  // Audit before any row changes, and deliberately: `audit_log.subject_id` is
  // `on delete set null`, so the row survives the person and keeps
  // `subject_label`. Writing it afterwards would work too, but writing it first
  // means a failure between the two leaves evidence that an erasure was
  // attempted rather than silence.
  await recordAudit({
    actor,
    action: "member.deleted",
    subjectId: memberId,
    subjectLabel: nameOf(person),
    detail: { erased: true, restorable: false, files: keys.length, ...(headshots.free.length || headshots.kept.length ? { headshots: { deleted: headshots.free.map((h) => h.id), kept: headshots.kept.map((h) => h.id) } } : {}), ...(stripeEnded.subscriptions.length || stripeEnded.customers.length ? { stripe: { subscriptions: stripeEnded.subscriptions, customers: stripeEnded.customers } } : {}), ...(duplicates.length ? { mergedRecords: duplicates.length } : {}), ...(mailchimpByHand.length ? { mailchimpByHand: mailchimpByHand.length } : {}), ...(mailchimpToCheck.length ? { mailchimpToCheck: mailchimpToCheck.length } : {}), ...(leftAlone.eventPlaces.length || leftAlone.payments.length ? { leftUnderTheirAddress: { eventPlaces: leftAlone.eventPlaces.map((r) => r.id), payments: leftAlone.payments } } : {}) },
  });

  await scrubUnattached(theirs);
  for (const record of records) await eraseRecord(record, record === person);
  // Their proposals' answers: deleting the submission takes the answers and the
  // proposal with it (event_proposals.submission_id is CASCADE).
  await deleteMemberProposals(submissionIds);
  // One row each. The cascades do the rest, and the `set null` columns leave
  // the anonymised rows the inventory promised.
  // With their library rows, in one transaction: a throw cannot leave a headshot row
  // behind that names an erased person.
  await db.transaction(async (tx) => {
    await removeHeadshotRows(tx, headshots.free.map((h) => h.id));
    // The list of their invoices has done its job: only the ids the office was
    // told about stay in the log. Before the delete, which unlinks the entries.
    await tx
      .update(auditLog)
      .set({ detail: sql`${auditLog.detail} - 'paymentScanKnownInvoices' - 'runningInvoice'` })
      .where(and(inArray(auditLog.subjectId, recordIds), inArray(auditLog.action, ["membership.erase_scan_started", "membership.erase_stripe"])));
    await tx.delete(members).where(inArray(members.id, records.map((r) => r.id)));
  });
  // Again, now nothing can write one: a photo changed while this ran, and any
  // file in their folder that no row names.
  const leftIn = await sweepErasedPhotos(recordIds);
  if (leftIn.length > 0) {
    // The record is gone, so nobody can find these from it: Activity keeps where
    // they are, and the superadmins are told. Neither may fail an erasure that
    // has happened.
    const folders = leftIn.map((id) => `members/${id}/`);
    try {
      await recordAudit({ actor, action: "member.erase_files_left", subjectLabel: nameOf(person), detail: { folders } });
    } catch (e) {
      console.error(`[member-erase] could not record files left under ${folders.join(", ")}`, e);
    }
    const { sendStaffNotice } = await import("./staff-change-notice.js");
    void sendStaffNotice({ headline: "Erased files left in storage", what: `An erasure finished, but some files could not be removed. Delete what is left under ${folders.join(", ")} in file storage.`, at: new Date() });
  }
  if (leftAlone.eventPlaces.length || leftAlone.payments.length) await tellOfRowsLeft(actor, leftAlone);
  if (heldStaffRoles.length > 0) {
    const { noticeStaffRecordEnded } = await import("./staff-change-notice.js");
    void noticeStaffRecordEnded({ actor, kind: "erased", name: nameOf(person), roles: heldStaffRoles, email: person.email });
  }
  const keptFiles = headshots.kept.map((h) => h.title);
  return { ok: true, ...(mailchimpByHand.length ? { mailchimpByHand } : {}), ...(mailchimpToCheck.length ? { mailchimpToCheck } : {}), ...(keptFiles.length ? { keptFiles } : {}) };
}

type ErasedRecord = { id: string; email: string; sourceRef: string | null; fullName: string | null; firstName: string | null; lastName: string | null };

/**
 * Every record merged into this one, and into those, at any depth: the soft-
 * deleted duplicates a merge leaves behind.
 */
async function mergedInto(memberId: string): Promise<ErasedRecord[]> {
  // Only soft-deleted rows: a live record is never a merged duplicate, whatever
  // pointer it carries, and the descent stops at one.
  type Row = { id: string; email: string; source_ref: string | null; full_name: string | null; first_name: string | null; last_name: string | null };
  const rows = await db.execute<Row>(sql`
    with recursive dup as (
      select id, email, source_ref, full_name, first_name, last_name from members
      where merged_into_id = ${memberId} and deleted_at is not null
      union
      select m.id, m.email, m.source_ref, m.full_name, m.first_name, m.last_name from members m
      join dup on m.merged_into_id = dup.id
      where m.deleted_at is not null
    )
    select * from dup`);
  return rows.map((r) => ({ id: r.id, email: r.email, sourceRef: r.source_ref, fullName: r.full_name, firstName: r.first_name, lastName: r.last_name }));
}

/**
 * What a refund note becomes when its words must go. On a payment still
 * `succeeded` a note is what lists it as money owed back (services/reports.ts),
 * so one stays; elsewhere nothing reads it. The "unconfirmed" note has no typed
 * words and is kept as it is: it is what a later confirmation clears.
 */
const refundNoteWithoutWords = sql<string | null>`case when ${contributions.refundNote} = ${UNCONFIRMED_REFUND_NOTE} then ${contributions.refundNote} when ${contributions.status} = 'succeeded' then 'Refund owed' end`;

/**
 * For people erased before the erase cleared refund notes. The only typed words
 * a note has held are the reason after "Event cancelled: " or "Event booking
 * cancelled: ", and a payment with nobody attached may be an erased person's.
 * Returns the payments' ids; changes them only with `commit`.
 */
export async function clearLeftRefundNotes(opts: { commit: boolean }): Promise<string[]> {
  const left = and(isNull(contributions.memberId), sql`${contributions.refundNote} ~ '^Event( booking)? cancelled: '`);
  const rows = opts.commit
    ? await db.update(contributions).set({ refundNote: refundNoteWithoutWords }).where(left).returning({ id: contributions.id })
    : await db.select({ id: contributions.id }).from(contributions).where(left);
  return rows.map((r) => r.id);
}

/** Lower-cased, one space between words. `inSql` is the same rule in the database. */
const plain = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();
const inSql = (column: unknown) => sql`lower(btrim(regexp_replace(coalesce(${column}, ''), '\\s+', ' ', 'g')))`;

/** What a row with nobody attached is matched on: an address, and a name that is
 *  a first and last name of theirs. A surname alone, or no name, is not enough:
 *  an address can be shared. */
type Theirs = { addresses: string[]; names: string[] };

/** A merged duplicate's own address, which the merge replaced and wrote into
 *  its note (services/member-merge.ts, the only writer of that line, never
 *  edited). */
async function mergedAddresses(records: ErasedRecord[]): Promise<string[]> {
  const ids = records.map((r) => r.id);
  const notes = await db.select({ body: memberNotes.body }).from(memberNotes).where(and(inArray(memberNotes.memberId, ids), eq(memberNotes.author, "Merge")));
  // Only a record merged into this one (`records` after the first): a line
  // naming any other id is not the merge's.
  const duplicateIds = ids.slice(1);
  return notes.flatMap((n) => {
    const line = /^Merged in duplicate record: .*<([^<>\s]+@[^<>\s]+)> \(was id ([0-9a-f-]{36})\)\./.exec(n.body);
    return line && duplicateIds.includes(line[2]!) ? [line[1]!.trim().toLowerCase()] : [];
  });
}

/** These addresses, less any a record outside these now holds. */
async function heldByNobodyElse(addresses: string[], ids: string[]): Promise<string[]> {
  const all = [...new Set(addresses)];
  if (all.length === 0) return [];
  const held = await db
    .select({ email: sql<string>`lower(trim(${members.email}))` })
    .from(members)
    .where(and(isNull(members.deletedAt), notInArray(members.id, ids), inArray(sql`lower(trim(${members.email}))`, all)));
  const taken = new Set(held.map((h) => h.email));
  return all.filter((a) => !taken.has(a));
}

/**
 * Every address Harbour still holds for these records: the one on each, what
 * campaigns were sent to, and a merged duplicate's own. An address the person
 * changed themselves is otherwise held only as a former mailing-list address.
 */
async function addressesAndNames(records: ErasedRecord[]): Promise<Theirs> {
  const ids = records.map((r) => r.id);
  const sent = await db.selectDistinct({ email: emailRecipients.email }).from(emailRecipients).where(inArray(emailRecipients.memberId, ids));
  const addresses = [...records.map((r) => r.email), ...sent.map((r) => r.email), ...(await mergedAddresses(records))].map((a) => a.trim().toLowerCase()).filter(Boolean);
  const names = records.flatMap((r) => (r.firstName?.trim() && r.lastName?.trim() ? [plain(`${r.firstName} ${r.lastName}`)] : []));
  return { addresses: [...new Set(addresses)], names: [...new Set(names)] };
}

/** A place or a donation with nobody attached, under one of their addresses. */
const unattachedPlace = ({ addresses }: Theirs) => and(isNull(eventTickets.memberId), inArray(sql`lower(${eventTickets.attendeeEmail})`, addresses));
const unattachedGift = ({ addresses }: Theirs) =>
  and(isNull(contributions.memberId), sql`jsonb_typeof(${contributions.metadata}) = 'object'`, inArray(sql`lower(${contributions.metadata}->>'donorEmail')`, addresses));
const donorName = sql`${contributions.metadata}->>'donorName'`;

type RowsLeft = { eventPlaces: { id: string; eventId: string }[]; payments: string[] };

/**
 * The ones not in their name, which stay: an address can be shared, and a
 * partner's details cannot be put back. A place in a booking they paid for is
 * theirs to clear (`eraseRecord`).
 */
async function underTheirAddressInAnotherName(theirs: Theirs, memberIds: string[]): Promise<RowsLeft> {
  const theirPayments = db.select({ id: contributions.id }).from(contributions).where(inArray(contributions.memberId, memberIds));
  const [places, gifts] = await Promise.all([
    db.select({ id: eventTickets.id, eventId: eventTickets.eventId }).from(eventTickets).where(and(unattachedPlace(theirs), notInArray(inSql(eventTickets.attendeeName), theirs.names), or(isNull(eventTickets.contributionId), notInArray(eventTickets.contributionId, theirPayments)))),
    db.select({ id: contributions.id }).from(contributions).where(and(unattachedGift(theirs), notInArray(inSql(donorName), theirs.names))),
  ]);
  return { eventPlaces: places, payments: gifts.map((r) => r.id) };
}

/**
 * Somebody has to look at what was left, so it goes to Activity and to the
 * superadmins, by id and where to find it, with no name or address. Neither may
 * fail an erasure that has happened.
 */
async function tellOfRowsLeft(actor: Actor, left: RowsLeft): Promise<void> {
  try {
    await recordAudit({ actor, action: "member.erase_rows_left", detail: { eventPlaces: left.eventPlaces.map((r) => r.id), payments: left.payments } });
  } catch (e) {
    console.error(`[member-erase] could not record rows left: places ${left.eventPlaces.map((r) => r.id).join(", ")}; payments ${left.payments.join(", ")}`, e);
  }
  const where = [
    ...left.eventPlaces.map((r) => `event place ${r.id} at ${baseUrl()}/admin/events/${r.eventId}`),
    ...left.payments.map((id) => `payment ${baseUrl()}/admin/donations/${id}`),
  ].join("; ");
  const { sendStaffNotice } = await import("./staff-change-notice.js");
  void sendStaffNotice({ headline: "Check what an erasure left", what: `An erasure left these under the person’s email address because the name on them did not match, so check whether each is theirs: ${where}.`, at: new Date() });
}

/** What a seat loses, and keeps what makes it a count. */
const EMPTY_SEAT = { attendeeName: null, attendeeEmail: null, accessNeeds: null, dietaryRequirements: null, zoomRegistrantId: null, zoomJoinUrl: null, cancellationReason: null };
/** The metadata keys that name a payer (`eraseRecord`). */
// Nor the reason staff gave for settling a refund by hand, which can name them.
const withoutPayer = sql`(${contributions.metadata} - array['donorName', 'donorEmail', 'message', 'wpRefundReason']::text[]) #- '{refundSettledByHand,reason}'`;

/**
 * Rows with nobody attached that are theirs: a send to their address, and a
 * guest's place or a signed-out donation under it in their name or in none.
 */
async function scrubUnattached(theirs: Theirs): Promise<void> {
  await db.update(emailRecipients).set({ email: "" }).where(and(isNull(emailRecipients.memberId), inArray(sql`lower(${emailRecipients.email})`, theirs.addresses)));
  const places = and(unattachedPlace(theirs), inArray(inSql(eventTickets.attendeeName), theirs.names));
  const registered = await db.select({ id: eventTickets.id }).from(eventTickets).where(and(places, isNotNull(eventTickets.zoomRegistrantId)));
  for (const seat of registered) await revokeTicketRegistration(seat.id);
  await db.update(eventTickets).set(EMPTY_SEAT).where(places);
  await db.update(contributions).set({ metadata: withoutPayer }).where(and(unattachedGift(theirs), inArray(inSql(donorName), theirs.names)));
}

/** The rows the cascade from `members` would leave holding this record's person. */
async function eraseRecord(person: ErasedRecord, isPerson: boolean): Promise<void> {
  const memberId = person.id;

  // The address, scrubbed from the rows the FKs keep. `email_recipients` is
  // `set null` on member_id but carries `email` NOT NULL, so without this the
  // person's address and their open/click history outlive the erasure with no
  // member attached.
  //
  // `email_suppressions` is keyed BY address and is the one place an address is
  // deliberately kept: re-mailing someone who hard-bounced or complained is
  // worse for them than holding the string, and it is the only record that
  // could stop it. Deleting it would silently re-enable delivery to an address
  // that asked us to stop, so it stays, and the inventory says so.
  await db.update(emailRecipients).set({ email: "" }).where(eq(emailRecipients.memberId, memberId));

  // Their committee appointments stay as the Society's record of who held
  // office, unlinked (`on delete set null`), but a display name typed on one is
  // their name: left, the public committee page would go on printing it.
  await db.update(committeeAppointments).set({ displayName: null }).where(eq(committeeAppointments.memberId, memberId));

  // THEIR SEATS, on the same principle: the row stays, the person goes.
  // `event_tickets.member_id` is `set null`, which keeps the seat as the count
  // the retention policy promises ("event attendance, permanently, as a number
  // only"), but the seat carries its own copy of who was in it: the name and
  // email typed at booking, access needs (health information), dietary notes
  // (which can say as much), a Zoom join link and whatever the office typed
  // when cancelling it. 🛑 These must be scrubbed:
  // `bookingRecipient` (services/events.ts) falls back to the seat's address
  // when there is no person, so cancelling the event would write to somebody
  // who asked to be forgotten.
  //
  // Every place THEY are in. A place booked for somebody else carries that
  // person (`member_id` is the person in the place) and goes with that person's
  // own erasure. A place with no person on it (guest places from before
  // migration 20260928T153340) has only the payment to say whose booking it
  // was, so it goes with the booker: the guest's name was something they told us.
  //
  // What stays is what makes it a count: the event, the ticket type, the
  // payment it points at, attended, cancelled_at.
  //
  // Zoom holds the registration under their address as well, so that is
  // revoked first, while the address can still be read. Best-effort, and a
  // no-op while Zoom is dormant.
  const theirPayments = db.select({ id: contributions.id }).from(contributions).where(eq(contributions.memberId, memberId));
  const theirPlaces = or(eq(eventTickets.memberId, memberId), and(isNull(eventTickets.memberId), inArray(eventTickets.contributionId, theirPayments)));
  const registered = await db
    .select({ id: eventTickets.id })
    .from(eventTickets)
    .where(and(theirPlaces, isNotNull(eventTickets.zoomRegistrantId)));
  for (const seat of registered) await revokeTicketRegistration(seat.id);
  await db
    .update(eventTickets)
    .set(EMPTY_SEAT)
    .where(theirPlaces);

  // Their payments keep the amount and the date, not the person. A payment
  // brought over from WordPress can carry the payer's name and address in its
  // metadata (scripts/migrate/import-wp-payments-write.ts), and the refund
  // reason the office typed there, which can name them; the payments list
  // shows `donorName` whenever no person is attached, which after this erase
  // is always. Those keys go; the fund and the WordPress ids stay. The import
  // writes none of them back for an erased payer (it asks the tombstone below).
  await db
    .update(contributions)
    .set({ metadata: withoutPayer })
    .where(and(eq(contributions.memberId, memberId), sql`jsonb_typeof(${contributions.metadata}) = 'object'`));
  // A refund note can carry what the office typed when it cancelled.
  await db
    .update(contributions)
    .set({ refundNote: refundNoteWithoutWords })
    .where(and(eq(contributions.memberId, memberId), isNotNull(contributions.refundNote)));

  // An API key's held request names the person it would act on (their name in
  // `target`, record details in `facts`) and carries their id in `target_ids`,
  // with no FK to cascade. The hold stays as the key's history; who it was about
  // goes, with the arguments Allow would run and what a run answered, and one
  // still waiting is void: there is nobody left for it to act on. A run's
  // answer naming them otherwise goes with every answer after a week
  // (services/api-key-guard.ts).
  // The record of agents' changes (services/agent-record.ts) keeps what Undo
  // would put back: it goes, with their name and the key's words.
  await (await import("./agent-record.js")).eraseFromAgentRecord(memberId);

  await db
    .update(apiKeyHolds)
    .set({
      target: "An erased person",
      request: null,
      line: null,
      facts: null,
      snapshot: null,
      args: null,
      result: null,
      targetIds: sql`array_remove(${apiKeyHolds.targetIds}, ${memberId})`,
      status: sql`case when ${apiKeyHolds.status} in ('pending', 'released') then 'void' else ${apiKeyHolds.status} end`,
    })
    .where(sql`${apiKeyHolds.targetIds} @> array[${memberId}]::text[]`);

  // 🛑 THE TOMBSTONE, written before the delete because that is the last moment
  // the address and the WP row id exist to be read. Without it the cut-over
  // re-import from a fresh WordPress snapshot (docs/cut-over.md §2) matches nothing,
  // falls through to INSERT, and re-creates this person whole. A hard delete
  // alone does not survive a source system that still holds the person.
  //
  // A fingerprint, not the address: see migration 0121. `onConflictDoUpdate`
  // because the same address can be erased twice (they rejoined, then asked
  // again), and one tombstone per address keeps the importer's check a set test.
  // A merged duplicate's address was replaced at the merge, so only its
  // WordPress id (if it had one) can still match a re-import.
  if (!isPerson && !person.sourceRef) return withdraw(memberId);
  await db
    .insert(erasedPeople)
    .values({ emailSha256: emailFingerprint(person.email), sourceRef: person.sourceRef, erasedAt: new Date() })
    .onConflictDoUpdate({
      target: erasedPeople.emailSha256,
      // Only ever SET a source_ref, never clear one: the second erase is
      // usually a Harbour-created record with no ref at all, and blanking the
      // first erase's `wp:user:<id>` would drop the key that matches a WP row
      // whose address has since changed. The email hash matches either way.
      set: { erasedAt: new Date(), ...(person.sourceRef ? { sourceRef: person.sourceRef } : {}) },
    });

  await withdraw(memberId);
}

/**
 * Their keys end first, taking their scheduled emails off the schedule and
 * stopping any send of theirs still going, before the cascade deletes them.
 */
async function withdraw(memberId: string): Promise<void> {
  const { withdrawAiAccess } = await import("./api-keys.js");
  await withdrawAiAccess(db, memberId);
}
