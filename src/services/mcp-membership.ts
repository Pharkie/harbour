import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { forKey, keyHides } from "../lib/api-key-grants.js";
import { roleCan } from "../lib/capabilities.js";
import { MONEY_KEYS, netPennies, type MoneyKind } from "../lib/contributions.js";
import { DONATION_FUNDS, donationFundLabel } from "../lib/donations.js";
import { baseUrl } from "../lib/env.js";
import { londonDayKey } from "../lib/format.js";
import { AUTO_RENEWAL_OFF_REASONS } from "../lib/member-status.js";
import { paymentStatusLabel } from "../lib/refund-state.js";
import { assertCan, assertSection, ServiceError, type Actor } from "./authz.js";
import { countPeople, day, READ_ONLY, screened, untrusted, UNTRUSTED_NOTE, uuid, WRITE_ARGS, type McpCaller } from "./mcp-shared.js";
import { moduleOn } from "../lib/modules.js";

/** The kinds `list_payments` takes: no journal where the journal does not run
 *  (lib/modules.ts). */
const PAYMENT_KINDS = MONEY_KEYS.filter((k) => k !== "journal" || moduleOn("journal")) as [MoneyKind, ...MoneyKind[]];

// THE MCP ENDPOINT'S MEMBERSHIP TOOLS (services/mcp.ts): the tiers, UKCP
// renewals (one person's, those waiting, and approving them), Gift Aid
// claims, payments, and a member's
// tier (phase B). Tiers themselves are read only. Phase
// 3a: turning a member's auto-renewal off, and querying one renewal.
// Phase 3b: deciding a free first year, and a renewal's own items.

const AUTO_RENEWAL_REASONS = AUTO_RENEWAL_OFF_REASONS.map((r) => r.value);

/** The payments list's filters, as list_payments takes them. */
type PaymentFilters = { kind?: unknown; fund?: unknown; from?: unknown; to?: unknown };
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

/**
 * Throws unless this actor may read the payments list with these filters:
 * the money list's own gate, and a period that runs forwards. Asked before
 * the call runs (services/agent-membership-holds.ts) and by the tool.
 */
export function assertPaymentsCall(actor: Actor, args: PaymentFilters): void {
  assertSection(actor, "donations", "read");
  const [kind, from, to] = [str(args.kind), str(args.from), str(args.to)];
  if (str(args.fund) && kind && kind !== "donation") throw new ServiceError("invalid", "Only a donation has a fund: send kind donation, or no kind.");
  if (from && to && from > to) throw new ServiceError("invalid", "from is after to.");
}

export function registerMembershipTools(server: McpServer, caller: McpCaller): void {
  const { actor } = caller;

  server.registerTool(
    "membership_tiers",
    {
      description:
        "The membership tiers, in the order the join page lists them: each one's name (what change_membership_tier takes) and slug (count_people and save_view take either, or its id), fee in pence, whether people can join it, and whether it is archived. With People at View, also each tier's member count and how many of them pay by card. Read only: tiers are changed in Harbour on the Membership tiers screen (People, then Membership tiers: harbour_link), signed in.",
      annotations: READ_ONLY,
      inputSchema: {},
    },
    (args) =>
      screened(caller, "membership_tiers", args, async () => {
        const link = `${baseUrl()}/admin/membership-tiers`;
        // The tiers screen's read where the role has People; else the tier
        // vocabulary a member's tier is read with (/api/membership-tiers).
        if (roleCan(actor, "people", "read")) {
          const { listAdminTiers } = await import("./membership-tiers.js");
          const tiers = await listAdminTiers(actor);
          return {
            tiers: tiers.map((t) => ({
              id: t.id,
              name: t.name,
              slug: t.slug,
              fee_pennies: t.pricePennies,
              billing: t.billingInterval,
              joinable: t.joinable,
              archived: t.archivedAt !== null,
              members: t.memberCount,
              paying_by_card: t.stripeSubscriberCount,
            })),
            harbour_link: link,
          };
        }
        const { reaches } = await import("../lib/capabilities.js");
        if (!reaches(actor, "person.membership")) assertSection(actor, "people", "read");
        const { listTierOptions } = await import("./membership.js");
        const tiers = await listTierOptions();
        return { tiers: tiers.map((t) => ({ name: t.name, slug: t.slug, fee_pennies: t.pricePennies, joinable: t.joinable })), harbour_link: link };
      }),
  );

  server.registerTool(
    "ukcp_renewal",
    {
      description:
        `One person's UKCP renewal by their id, for a year (the year a registration period starts) or, with none, the one waiting for a decision or else their latest: its status, kind, CPD lines and hours, supervisors, fee, checklist and decisions, and whether it has a fitness-to-practise disclosure (read in Harbour, never here). Also their CPD history, a row a year, and the supervision they confirmed for other members. A name is sent only to a key with Name and email. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { person_id: uuid, year: z.number().int().min(2000).max(2100).optional() },
    },
    (args) =>
      screened(caller, "ukcp_renewal", args, async () => {
        const acc = await import("./accreditation.js");
        const { listSupervisionConfirmationsGiven } = await import("./accreditation-supervision.js");
        const [view, holder, years, given] = await Promise.all([
          args.year === undefined ? acc.getSubmissionForMember(actor, args.person_id) : acc.getSubmissionForMemberYear(actor, args.person_id, args.year),
          acc.ukcpFileHolder(actor, args.person_id),
          acc.listSubmissionsForMember(actor, args.person_id),
          listSupervisionConfirmationsGiven(actor, args.person_id),
        ]);
        if (!holder) throw new ServiceError("not_found", "No such person.");
        // 🛑 A NAME NEEDS NAME AND EMAIL (lib/api-key-grants.ts), as ukcp_renewals_waiting's.
        const hideNames = keyHides(actor, "basic");
        const confirmed = forKey(actor, given, { basic: ["memberName"] });
        await countPeople(actor, confirmed.map((c) => c.memberId));
        return {
          person_id: args.person_id,
          name: hideNames ? null : holder.name,
          renewal: view
            ? {
                id: view.id,
                year: view.year,
                period: view.periodLabel,
                kind: view.kind,
                status: view.status,
                // 🛑 THE FLAG, NEVER THE DISCLOSURE: what a member declared is
                // read by a person, in Harbour.
                has_disclosure: view.declarations.some((d) => d.answer === true),
                declaration_signed: view.declarationSignedAt !== null,
                cpd_hours: view.cpdTotals.combined,
                cpd_minimum: view.cpdTotals.minAnnual,
                cpd_five_year_hours: view.cpdTotals.fiveYear,
                cpd: view.cpd.map((e) => ({ id: e.id, date: e.date, category: e.category, activity: e.label, hours: e.hours, evidenced: e.evidenceFile !== null || e.eventSourced, description: untrusted(e.description) })),
                supervisors: view.supervision.map((sv) => ({
                  id: sv.id,
                  name: untrusted(sv.supervisorName),
                  setting: sv.settingLabel,
                  hours: sv.totalHours,
                  frequency: sv.frequencyLabel,
                  confirmed: sv.confirmed,
                  confirmed_by: sv.confirmedVia,
                  request_sent: sv.requestSent,
                })),
                fee: { amount_pennies: view.fee.amountPennies, paid: view.fee.paid },
                checklist: view.checklist.map((c) => ({ key: c.key, status: c.status })),
                // The Registration Officer's notes and files, shared with the
                // member or private: what ukcp_renewal_items deletes by id.
                admin_items: view.adminItems.map((i) => ({ id: i.id, shared: i.visibleToMember, note: untrusted(i.body), file: i.file ? untrusted(i.file.name) : null, when: i.when })),
                decisions: view.reviews.map((r) => ({ decision: r.decision, decided_at: r.when })),
                harbour_link: `${baseUrl()}/admin/people/${args.person_id}/renewals/${view.year}`,
              }
            : null,
          cpd_history: years.map((y) => ({ id: y.id, year: y.year, period: y.periodLabel, status: y.status, cpd_hours: y.cpdHours, meets_annual: y.meetsAnnual, evidenced_hours: y.evidencedHours, fee_paid: y.feePaid, decision: y.decision, decided_at: y.decisionAt })),
          supervision_confirmed: confirmed.map((c) => ({ person_id: c.memberId, name: c.memberName, year: c.year, period: c.periodLabel, hours: c.totalHours, when: c.confirmedAt })),
        };
      }),
  );

  server.registerTool(
    "gift_aid_claims",
    {
      description:
        "Gift Aid: what a claim up to a day (YYYY-MM-DD, yesterday at the latest, the default) would carry, donations not yet claimed with their total and the tax to reclaim in pence, and every claim filed with HMRC, newest first; the schedules downloaded and not yet recorded as filed, with their codes; and the gifts refunded after claiming, so the next claim can be adjusted. Marking a claim filed is file_gift_aid_claim; HMRC's schedule is downloaded in Harbour.",
      annotations: READ_ONLY,
      inputSchema: { up_to: day.optional() },
    },
    (args) =>
      screened(caller, "gift_aid_claims", args, async () => {
        const { giftAidClaimsView } = await import("./gift-aid.js");
        const v = await giftAidClaimsView(actor, args.up_to ?? null);
        return {
          unclaimed: {
            up_to: v.next.upTo,
            latest_up_to: v.next.latestUpTo,
            donations: v.next.donationCount,
            amount_pennies: v.next.amountPennies,
            reclaim_pennies: v.next.reclaimPennies,
            earliest_on: v.next.earliestOn,
          },
          claims: v.claims.map((c) => ({
            id: c.id,
            filed_on: c.filedOn,
            covers_up_to: c.coversUpTo,
            hmrc_reference: c.hmrcReference,
            donations: c.donationCount,
            amount_pennies: c.amountPennies,
            reclaim_pennies: c.reclaimPennies,
          })),
          schedules_awaiting_filing: v.schedules.map((x) => ({
            schedule_code: x.code,
            covers_up_to: x.coversUpTo,
            donations: x.donationCount,
            amount_pennies: x.amountPennies,
            reclaim_pennies: x.reclaimPennies,
            downloaded_at: x.downloadedAt,
          })),
          refunded_after_claiming: {
            donations: v.refundedAfterClaiming.count,
            refunded_pennies: v.refundedAfterClaiming.refundedPennies,
            over_claimed_pennies: v.refundedAfterClaiming.reclaimPennies,
          },
          harbour_link: `${baseUrl()}/admin/reports/gift-aid`,
        };
      }),
  );

  server.registerTool(
    "file_gift_aid_claim",
    {
      description:
        "Record a Gift Aid claim as filed with HMRC, as the Gift Aid report's claims panel does: schedule_code is the 8-character code at the end of the file name of the schedule that was filed (downloaded in Harbour; gift_aid_claims lists those not yet recorded), filed_on the day it was filed, up_to optionally the last day it covers (checked against the schedule), and hmrc_reference HMRC's reference if there is one. Exactly the gifts that schedule carried are marked as covered by it, at the amounts it carried, whatever has been refunded since; a schedule is recorded once. Or undo: undo_claim_id (an id from gift_aid_claims) removes a claim recorded by mistake, and its donations go back to still to claim. No money moves either way. Money at Edit.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        up_to: day.optional(),
        filed_on: day.optional(),
        hmrc_reference: z.string().max(100).optional(),
        schedule_code: z.string().max(16).optional(),
        undo_claim_id: uuid.optional(),
        ...WRITE_ARGS,
      },
    },
    (args) => {
      const shape = () => {
        if (args.undo_claim_id && (args.up_to || args.filed_on || args.hmrc_reference || args.schedule_code)) throw new ServiceError("invalid", "Either record a claim (schedule_code, filed_on) or undo one (undo_claim_id), not both.");
        if (!args.undo_claim_id && (!args.filed_on || !args.schedule_code)) throw new ServiceError("invalid", "Give schedule_code and filed_on to record a claim, or undo_claim_id to undo one.");
      };
      const claimOut = (c: { id: string; filedOn: string; coversUpTo: string; hmrcReference: string | null; donationCount: number; amountPennies: number; reclaimPennies: number }) => ({
        id: c.id,
        filed_on: c.filedOn,
        covers_up_to: c.coversUpTo,
        hmrc_reference: c.hmrcReference,
        donations: c.donationCount,
        amount_pennies: c.amountPennies,
        reclaim_pennies: c.reclaimPennies,
      });
      const link = `${baseUrl()}/admin/reports/gift-aid`;
      return screened(
        caller,
        "file_gift_aid_claim",
        args,
        async () => {
          shape();
          const { fileGiftAidClaim, giftAidClaimsView, removeGiftAidClaim } = await import("./gift-aid.js");
          if (args.undo_claim_id) {
            const gone = (await giftAidClaimsView(actor)).claims.find((c) => c.id === args.undo_claim_id);
            await removeGiftAidClaim(actor, args.undo_claim_id);
            return { removed: true, ...(gone ? { claim: claimOut(gone) } : {}), harbour_link: link };
          }
          const claim = await fileGiftAidClaim(actor, { upTo: args.up_to, filedOn: args.filed_on, hmrcReference: args.hmrc_reference, scheduleCode: args.schedule_code });
          return { filed: true, claim: claimOut(claim), harbour_link: link };
        },
        // What it would record or remove, read as the panel reads it; the
        // claim's own checks (the days, a donation to claim) are made then.
        async () => {
          shape();
          assertCan(actor, "money", "edit");
          const { giftAidClaimsView } = await import("./gift-aid.js");
          if (args.undo_claim_id) {
            const claim = (await giftAidClaimsView(actor)).claims.find((c) => c.id === args.undo_claim_id);
            if (!claim) throw new ServiceError("not_found", "No such claim.");
            return { would_remove: claimOut(claim) };
          }
          const { giftAidScheduleToRecord } = await import("./gift-aid.js");
          const sch = await giftAidScheduleToRecord(actor, args.schedule_code, args.up_to, args.filed_on);
          return { would_file: { schedule_code: sch.code, covers_up_to: sch.coversUpTo, filed_on: args.filed_on, hmrc_reference: args.hmrc_reference ?? null, donations: sch.donationCount, amount_pennies: sch.amountPennies, reclaim_pennies: sch.reclaimPennies } };
        },
      );
    },
  );

  server.registerTool(
    "list_payments",
    {
      description:
        `Payments, newest first, by kind (${PAYMENT_KINDS.join(", ")}), a donation's fund, and a period from and to (YYYY-MM-DD, London days): each one's payer, amount and any refund in pence, status (Paid, Refund owed, Refund not confirmed, Refunded, Pending or Payment failed), any refund waiting (owed, failed or unconfirmed) or settled by hand with its reason, and Gift Aid flag, with the count and the total net of refunds. A payer's name and email are sent only to a key with Name and email. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { kind: z.enum(PAYMENT_KINDS).optional(), fund: z.enum(DONATION_FUNDS).optional(), from: day.optional(), to: day.optional(), dry_run: WRITE_ARGS.dry_run },
    },
    (args) =>
      screened(caller, "list_payments", args, async () => {
        assertPaymentsCall(actor, args);
        const { listContributions } = await import("./donations.js");
        const fund = args.fund ? donationFundLabel(args.fund) : null;
        const rows = (await listContributions(actor)).filter((r) => {
          const on = londonDayKey(new Date(r.ts));
          return (!args.kind || r.kind === args.kind) && (!fund || r.fund === fund) && (!args.from || on >= args.from) && (!args.to || on <= args.to);
        });
        const shown = forKey(actor, rows, { basic: ["donor", "email"] });
        await countPeople(actor, shown.map(payerOf));
        return {
          count: shown.length,
          total_net_pennies: shown.reduce((n, r) => n + netPennies(r), 0),
          payments: shown.map(paymentOf),
          harbour_link: `${baseUrl()}/admin/donations`,
        };
      }),
  );

  server.registerTool(
    "get_payment",
    {
      description: `One payment by its id (from list_payments or a person's record): its payer, kind, amount, any refund (and one owed, failed or unconfirmed, or settled by hand with its reason; marking one settled is done in Harbour), status (Paid, Refund owed, Refund not confirmed, Refunded, Pending or Payment failed), fund, event (with the event's Harbour link), the donor's message and whether Gift Aid was declared. A ticket bought on the old WordPress site for an event not in Harbour has no event: old_site_event names it. harbour_link opens the payment on Harbour's Payments screen. A payer's name and email are sent only to a key with Name and email. ${UNTRUSTED_NOTE}`,
      annotations: READ_ONLY,
      inputSchema: { payment_id: uuid },
    },
    (args) =>
      screened(caller, "get_payment", args, async () => {
        const { getContribution } = await import("./donations.js");
        const found = await getContribution(actor, args.payment_id);
        if (!found) throw new ServiceError("not_found", "No such payment.");
        const [p] = forKey(actor, [found], { basic: ["donor", "email"] });
        await countPeople(actor, [payerOf(p!)]);
        const out = paymentOf(p!);
        return {
          ...out,
          event: out.event ? { ...out.event, harbour_link: `${baseUrl()}/admin/events/${out.event.id}` } : null,
          ...(found.oldSiteEvent ? { old_site_event: untrusted(found.oldSiteEvent), note: "A ticket bought on the old WordPress site, for an event that is not in Harbour." } : {}),
          message: untrusted(p!.message),
          harbour_link: `${baseUrl()}/admin/donations/${p!.id}`,
        };
      }),
  );

  server.registerTool(
    "ukcp_renewals_waiting",
    {
      description:
        "The UKCP renewals waiting for a decision, oldest first: how many, how many have a fitness-to-practise disclosure to read, and for each its person, period, kind (annual or five-year), whether it is complete and whether it has a disclosure. A disclosure itself is read in Harbour, on the renewal (harbour_link). A name is sent only to a key with Name and email. count_only true gives the two counts alone.",
      annotations: READ_ONLY,
      inputSchema: { count_only: z.boolean().optional() },
    },
    (args) =>
      screened(caller, "ukcp_renewals_waiting", args, async () => {
        const { listSubmissionsForReview } = await import("./accreditation.js");
        const { forKey } = await import("../lib/api-key-grants.js");
        // 🛑 A NAME NEEDS NAME AND EMAIL (lib/api-key-grants.ts), as event_proposals'.
        const items = forKey(actor, await listSubmissionsForReview(actor), { basic: ["memberName"] });
        const counts = { count: items.length, with_disclosures: items.filter((i) => i.disclosures.length > 0).length };
        // A count names nobody: counted as none, as a list that names people must count them.
        if (args.count_only) return countPeople(actor, []).then(() => counts);
        await countPeople(actor, items.map((i) => i.memberId));
        // 🛑 THE FLAG, NEVER THE DISCLOSURE: what a member declared is read by a
        // person, in Harbour.
        return {
          ...counts,
          renewals: items.map((i) => ({
            id: i.id,
            person_id: i.memberId,
            name: i.memberName,
            period: i.period,
            kind: i.kind,
            status: i.status,
            submitted_at: i.submittedAt,
            complete: i.complete,
            has_disclosure: i.disclosures.length > 0,
            harbour_link: `${baseUrl()}/admin/people/${i.memberId}/renewals/${i.year}`,
          })),
        };
      }),
  );

  server.registerTool(
    "approve_ukcp_renewals",
    {
      description:
        "Approve UKCP renewals by their ids from ukcp_renewals_waiting, at most 50: each must be complete, with any fee owed paid, confirmed by every supervisor it names, and declare nothing to read, or nothing is asked. Any other renewal is decided in Harbour.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { renewal_ids: z.array(uuid).min(1).max(50), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "approve_ukcp_renewals", args, async () => {
        const { approveRenewalsForKey } = await import("./agent-wide-changes.js");
        const done = await approveRenewalsForKey(actor, args);
        return { approved: done.approved, renewal_ids: done.ids, harbour_link: `${baseUrl()}/admin/renewals` };
      }),
  );

  server.registerTool(
    "change_membership_tier",
    {
      description:
        "Move a member to another tier by their id and the tier's name (see membership_tiers). The tier changes at once and the new fee applies from their next renewal: nothing is charged or refunded now. A move onto or off a tier with no fee, a move off a student tier, and a change while one waits for the renewal are made in Harbour.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: { person_id: uuid, tier: z.string().min(1).max(100), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "change_membership_tier", args, async () => {
        const { changeTierForKey } = await import("./agent-changes.js");
        const done = await changeTierForKey(actor, args.person_id, args);
        return { changed: true, id: done.id, name: done.name, from_tier: done.fromTier, to_tier: done.toTier, summary: done.summary, harbour_link: `${baseUrl()}/admin/people/${done.id}` };
      }),
  );

  // ── Phase 3a: one person each ─────────────────────────────────────────

  server.registerTool(
    "turn_off_auto_renewal",
    {
      description: `Turn off a member's auto-renewal by card, by their id, as their record's Turn off auto-renewal does: Stripe stops charging at the end of the year they paid for, and their membership runs to then and ends. A reason: ${AUTO_RENEWAL_REASONS.join(", ")} (the member asked us, a bereavement, correcting an office mistake). The member is emailed unless email_member is false; for a bereavement, unless it is true. Turning it back on is the member's own, on their account page.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
      inputSchema: { person_id: uuid, reason: z.enum(AUTO_RENEWAL_REASONS as [string, ...string[]]), email_member: z.boolean().optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "turn_off_auto_renewal", args, async () => {
        const { autoRenewalOffForKey } = await import("./agent-membership-changes.js");
        const done = await autoRenewalOffForKey(actor, args.person_id, args);
        return { turned_off: true, id: done.person.id, name: done.person.name, emailed: done.emailed, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  server.registerTool(
    "review_ukcp_renewal",
    {
      description: `Send one UKCP renewal back to its member with a query, by its id from ukcp_renewals_waiting, as the renewal's Query does: it comes out of the queue for them to change and submit again, and they are emailed. An optional note goes in the email: at most 400 characters, no links or phone numbers. Harbour has no decline: a renewal is approved (approve_ukcp_renewals) or queried.`,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: { renewal_id: uuid, note: z.string().max(400).optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "review_ukcp_renewal", args, async () => {
        const { renewalQueryForKey } = await import("./agent-membership-changes.js");
        const done = await renewalQueryForKey(actor, args.renewal_id, args);
        return { queried: true, person_id: done.person.id, name: done.person.name, emailed: done.emailed, harbour_link: `${baseUrl()}/admin/renewals` };
      }),
  );

  // ── Phase 3b: one person each (services/agent-membership-renewals.ts) ─

  server.registerTool(
    "decide_free_year",
    {
      description:
        "Approve or decline a person's free first year of membership, by their id, as their record's free-year panel does, once they have confirmed their email address. Approving starts their membership today, free for the months their tier offers, and emails them a welcome; declining needs a reason (at most 400 characters, no links or phone numbers), which is emailed to them, and they may apply again. The free first year is switched off while no tier offers it, and then this is refused. A decided application is changed in Harbour.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: { person_id: uuid, decision: z.enum(["approve", "decline"]), reason: z.string().max(400).optional(), ...WRITE_ARGS },
    },
    (args) =>
      screened(caller, "decide_free_year", args, async () => {
        const { freeYearForKey } = await import("./agent-membership-renewals.js");
        const done = await freeYearForKey(actor, args.person_id, args);
        return { decided: done.decision, id: done.person.id, name: done.person.name, free_until: done.freeUntil, harbour_link: `${baseUrl()}/admin/people/${done.person.id}` };
      }),
  );

  server.registerTool(
    "ukcp_renewal_items",
    {
      description:
        "Change one UKCP renewal's own items, by its id from ukcp_renewal, as the renewal's buttons do; one action a call. mark_fee_paid records its fee as paid by other means (a payment on their record, no card charged). add_note adds a Registration Officer's note (at most 400 characters, no links or phone numbers): private, or shared true for one the member sees, read only; a file is added in Harbour. delete_item deletes a note or file by its id from ukcp_renewal's admin_items. ask_supervisor emails one supervisor the renewal names (supervisor_id, from ukcp_renewal's supervisors) a link to confirm, which clears any confirmation they gave.",
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: {
        renewal_id: uuid,
        action: z.enum(["mark_fee_paid", "add_note", "delete_item", "ask_supervisor"]),
        note: z.string().max(400).optional(),
        shared: z.boolean().optional(),
        item_id: uuid.optional(),
        supervisor_id: uuid.optional(),
        ...WRITE_ARGS,
      },
    },
    (args) =>
      screened(caller, "ukcp_renewal_items", args, async () => {
        const { renewalItemForKey } = await import("./agent-membership-renewals.js");
        const r = await renewalItemForKey(actor, args.renewal_id, args);
        return { action: r.action, person_id: r.person.id, name: r.person.name, ...r.done, harbour_link: `${baseUrl()}/admin/people/${r.person.id}` };
      }),
  );
}

/** Who a payment names, toward the key's people cap: the person, or a guest
 *  payer (named on the payment alone) by the payment. */
const payerOf = (r: { id: string; memberId: string | null }): string => r.memberId ?? `payment:${r.id}`;

/** One payment as list_payments and get_payment answer it. */
function paymentOf(r: import("./donations.js").ContributionRow) {
  return {
    id: r.id,
    when: r.ts,
    kind: r.kind,
    what: r.typeLabel,
    person_id: r.memberId,
    name: r.donor,
    email: r.email,
    paid_as_member: r.paidAsMember,
    amount_pennies: r.amountPennies,
    refunded_pennies: r.refundedPennies,
    status: paymentStatusLabel(r.status, r.refund),
    refund: r.refund,
    refund_settled: r.settled ? { when: r.settled.at, outcome: r.settled.outcome, amount_pennies: r.settled.pennies, reason: untrusted(r.settled.reason ?? null) } : null,
    fund: r.fund,
    event: r.event ? { id: r.event.id, title: untrusted(r.event.title) } : null,
    gift_aid: r.giftAid,
  };
}
