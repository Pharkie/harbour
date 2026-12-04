import { and, eq } from "drizzle-orm";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

import { currentRegistrationYear, submittableRegistrationYear } from "../lib/registration-cycle.js";
import {
  addOwnCpdEntry,
  addOwnSupervision,
  confirmByToken,
  payRegistrationFee,
  requestOwnSupervisorConfirmation,
  reviewSubmission,
  startOwnAccreditation,
  submitOwnAccreditation,
  updateOwnAccreditation,
  uploadOwnCpdEvidence,
  uploadOwnInsuranceEvidence,
  uploadOwnSupervisionConfirmation,
  type AccreditationPatch,
} from "../services/accreditation.js";
import type { Actor } from "../services/authz.js";
import { actorById } from "../services/staff-roles.js";
import { db } from "./client.js";
import { accreditationSubmissions, members, supervisionArrangements } from "./schema/index.js";
import { ORG_SHORT_NAME, mailbox } from "../lib/org.js";

/**
 * THE UKCP RENEWAL DEMO: one renewal in each state a real one reaches, for the
 * cycle members are renewing for now (`submittableRegistrationYear`), on four
 * UKCP-registered fixture members with a current membership.
 *
 *   · a draft, half done: no certificate, a supervisor still to confirm;
 *   · submitted, every supervisor confirmed, waiting in the officer's queue;
 *   · queried by the Registration officer, back with the member to change;
 *   · approved; the same member has started the cycle in progress too, so the
 *     CPD report (which reads that cycle) has a row.
 *
 * 🛑 BUILT THROUGH THE MEMBER'S OWN SERVICE CALLS, NOT INSERTS. Start, fill,
 * attach, submit: `submitOwnAccreditation` refuses anything a member could not
 * send, and a refusal throws here, so a demo that drifts out of reach fails the
 * seed rather than showing the officer a renewal nobody could have sent. The
 * one step stood in for is the supervisor's email, which dev never sends: the
 * address the link went to is written before the link is used, as a send would.
 *
 * One supervisor is a MEMBER, confirming two of these from the emailed link, so
 * both ends of that link are on screen: the renewals name them, and their own
 * record lists the confirmations. Helen Beck confirms by letter and is nobody's
 * record.
 *
 * Once per member and year: a member who already has that year's renewal is
 * left as they are.
 */

const MEMBER_SUPERVISOR = "alena.larkin@example.org";

type Cpd = { activityType: number; hours: number; description: string; month: number; file?: string };
type Supervisor = {
  setting: "private" | "institutional";
  name: string;
  email: string;
  hours: number;
  frequency: "weekly" | "fortnightly" | "monthly";
  /** How it was confirmed: the emailed link, a letter the member uploaded, or not yet. */
  confirm: "link" | "letter" | null;
};
type Renewal = { patch: AccreditationPatch; certificate: boolean; cpd: Cpd[]; supervisors: Supervisor[] };
type Demo = {
  email: string;
  outcome: "draft" | "submitted" | "queried" | "approved";
  /** The UKCP register: when they first registered, as the Registration
   *  Officer holds it. Absent for one, as a register not yet loaded is. */
  firstRegistered?: string;
  renewal: (year: number) => Renewal;
  note?: (year: number) => string;
};

const ANSWERED = { declComplaints: false, declDisciplined: false, declCriminal: false, declSuspended: false } as const;

const DEMOS: Demo[] = [
  {
    email: "abdonie.vasseur@example.org",
    outcome: "draft",
    renewal: (y) => ({
      patch: { insuranceProvider: "Balens", insurancePolicyNo: `BAL-${y}-30518`, insuranceExpiry: `${y}-11-30`, privateClientHours: 180 },
      certificate: false,
      cpd: [
        { activityType: 2, hours: 6, description: `${ORG_SHORT_NAME} Annual Conference`, month: 11, file: "sea-conference-certificate.pdf" },
        { activityType: 7, hours: 8, description: "Reading group on Binswanger", month: 2 },
      ],
      supervisors: [{ setting: "private", name: "Dr Priya Anand", email: "p.anand@example.com", hours: 18, frequency: "fortnightly", confirm: null }],
    }),
  },
  {
    email: "abondance.laurent@example.org",
    outcome: "submitted",
    firstRegistered: "2011-06-06",
    renewal: (y) => ({
      patch: {
        insuranceProvider: "Howden Professional",
        insurancePolicyNo: `PII-${y}-48217`,
        insuranceExpiry: `${y + 1}-03-31`,
        privateClientHours: 540,
        privateSupervisionPeerHours: 12,
        ...ANSWERED,
      },
      certificate: true,
      cpd: [
        { activityType: 2, hours: 8, description: `${ORG_SHORT_NAME} Annual Conference`, month: 11, file: "sea-conference-certificate.pdf" },
        { activityType: 1, hours: 6, description: "Working with shame: a two-day workshop", month: 9, file: "workshop-certificate.pdf" },
        { activityType: 7, hours: 10, description: "Reading and peer reflection group", month: 1, file: "reflection-log.pdf" },
        { activityType: 8, hours: 6, description: "Additional clinical supervision", month: 4, file: "supervision-certificate.pdf" },
      ],
      supervisors: [
        { setting: "private", name: "Alena Larkin", email: MEMBER_SUPERVISOR, hours: 24, frequency: "fortnightly", confirm: "link" },
        { setting: "institutional", name: "Helen Beck", email: "h.beck@example.com", hours: 18, frequency: "weekly", confirm: "letter" },
      ],
    }),
  },
  {
    email: "achaire.maillard@example.org",
    outcome: "queried",
    firstRegistered: "2019-06-12",
    // The certificate attached is last year's: a renewal that sends, and that
    // the officer cannot approve as it stands.
    renewal: (y) => ({
      patch: { insuranceProvider: "Towergate", insurancePolicyNo: `TG-${y - 1}-90431`, insuranceExpiry: `${y}-03-31`, privateClientHours: 210, privateSupervisionPeerHours: 6, ...ANSWERED },
      certificate: true,
      cpd: [
        { activityType: 2, hours: 8, description: `${ORG_SHORT_NAME} Annual Conference`, month: 11, file: "sea-conference-certificate.pdf" },
        { activityType: 1, hours: 12, description: "Short course: existential approaches to grief", month: 3, file: "course-certificate.pdf" },
        { activityType: 7, hours: 6, description: "Reading and reflection", month: 5, file: "reading-log.pdf" },
      ],
      supervisors: [{ setting: "private", name: "Alena Larkin", email: MEMBER_SUPERVISOR, hours: 20, frequency: "monthly", confirm: "link" }],
    }),
    note: (y) => `The insurance certificate attached ran out on 31 March ${y}. Please attach the one that covers you now.`,
  },
  {
    email: "aisha.brouwer@example.org",
    outcome: "approved",
    firstRegistered: "2008-06-02",
    renewal: (y) => ({
      patch: {
        insuranceProvider: "Holloway Friendly",
        insurancePolicyNo: `HF-${y}-11782`,
        insuranceExpiry: `${y}-12-31`,
        privateClientHours: 320,
        privateSupervisionProvidedHours: 40,
        privateSupervisionPeerHours: 8,
        institutionName: "St Mungo's",
        institutionRole: "Visiting psychotherapist",
        institutionalClientHours: 96,
        ...ANSWERED,
      },
      certificate: true,
      cpd: [
        { activityType: 4, hours: 12, description: "Chapter for an edited volume on anxiety", month: 10, file: "chapter-acceptance.pdf" },
        { activityType: 6, hours: 10, description: "Practice-based research project", month: 2, file: "research-abstract.pdf" },
        { activityType: 2, hours: 8, description: "International existential conference", month: 7, file: "conference-certificate.pdf" },
      ],
      supervisors: [{ setting: "private", name: "Dr Frances Whitlock", email: "f.whitlock@example.com", hours: 22, frequency: "fortnightly", confirm: "letter" }],
    }),
  },
];

/** A one-page PDF standing in for a scanned certificate. */
async function certificatePdf(title: string, lines: string[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  page.drawText(title, { x: 60, y: 760, size: 22, font: bold, color: rgb(0.15, 0.2, 0.3) });
  lines.forEach((line, i) => page.drawText(line, { x: 60, y: 715 - i * 22, size: 12, font }));
  return doc.save();
}

/** A date in the 1 Jun (year-1) – 31 May (year) cycle, by month (1-12). */
const inCycle = (year: number, month: number, day = 14): string => `${month >= 6 ? year - 1 : year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;

const ok = (what: string, res: { ok: boolean; reason?: string }) => {
  if (!res.ok) throw new Error(`seed: ${what} did not store (${res.reason})`);
};

/** One CPD line, with a certificate when it names a file. */
async function addCpd(actor: Actor, submissionId: string, who: string, c: { activityType: number; hours: number; description: string; date: string; file?: string }): Promise<void> {
  const added = await addOwnCpdEntry(actor, submissionId, { activityType: c.activityType, activityDate: c.date, hours: c.hours, description: c.description, evidence: null });
  if (!added || !c.file) return;
  const pdf = await certificatePdf("Certificate of attendance", [`Awarded to ${who}`, c.description, `${c.hours} hours, ${c.date}`]);
  ok(`CPD evidence for ${who}`, await uploadOwnCpdEvidence(actor, submissionId, added.entryId, pdf, "application/pdf", c.file));
}

/** Fill an open renewal the way the member's wizard does. */
async function fill(actor: Actor, submissionId: string, year: number, who: string, r: Renewal): Promise<void> {
  await updateOwnAccreditation(actor, submissionId, r.patch);
  if (r.certificate) {
    const pdf = await certificatePdf("Certificate of insurance", [
      `Insured: ${who}`,
      `Insurer: ${r.patch.insuranceProvider}`,
      `Policy: ${r.patch.insurancePolicyNo}`,
      `Professional indemnity cover to ${r.patch.insuranceExpiry}`,
    ]);
    ok(`the insurance certificate for ${who}`, await uploadOwnInsuranceEvidence(actor, submissionId, pdf, "application/pdf", "insurance-certificate.pdf"));
  }
  for (const c of r.cpd) await addCpd(actor, submissionId, who, { ...c, date: inCycle(year, c.month) });
  for (const s of r.supervisors) {
    await addOwnSupervision(actor, submissionId, {
      setting: s.setting,
      supervisorName: s.name,
      supervisorEmail: s.email,
      supervisorPhone: null,
      fromDate: `${year - 1}-06-01`,
      toDate: `${year}-05-31`,
      totalHours: s.hours,
      frequency: s.frequency,
    });
    if (!s.confirm) continue;
    const [arr] = await db
      .select({ id: supervisionArrangements.id })
      .from(supervisionArrangements)
      .where(and(eq(supervisionArrangements.submissionId, submissionId), eq(supervisionArrangements.supervisorName, s.name)))
      .limit(1);
    if (s.confirm === "letter") {
      const pdf = await certificatePdf("Confirmation of supervision", [`${s.name} confirms supervising ${who}`, `${s.hours} hours, 1 June ${year - 1} to 31 May ${year}`]);
      ok(`the supervision letter for ${who}`, await uploadOwnSupervisionConfirmation(actor, submissionId, arr!.id, pdf, "application/pdf", "supervision-letter.pdf"));
      continue;
    }
    // The emailed link: issue it, record the inbox it went to, then use it.
    await requestOwnSupervisorConfirmation(actor, submissionId, arr!.id);
    const [sent] = await db
      .update(supervisionArrangements)
      .set({ confirmationSentTo: s.email })
      .where(eq(supervisionArrangements.id, arr!.id))
      .returning({ token: supervisionArrangements.confirmationToken });
    if (!sent?.token || !(await confirmByToken(sent.token))) throw new Error(`seed: ${s.name}'s confirmation for ${who} did not take`);
  }
}

async function hasRenewal(memberId: string, year: number): Promise<boolean> {
  const [row] = await db
    .select({ id: accreditationSubmissions.id })
    .from(accreditationSubmissions)
    .where(and(eq(accreditationSubmissions.memberId, memberId), eq(accreditationSubmissions.year, year)))
    .limit(1);
  return Boolean(row);
}

export async function seedRenewalDemo(): Promise<{ seeded: number }> {
  const year = submittableRegistrationYear("june");
  const [officerRow] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("registration-officer"))).limit(1);
  const officer = officerRow ? await actorById(officerRow.id) : null;
  let seeded = 0;
  for (const d of DEMOS) {
    const [m] = await db.select({ id: members.id, first: members.firstName, last: members.lastName }).from(members).where(eq(members.email, d.email)).limit(1);
    if (!m) continue;
    // The office's flag that the Society administers their registration, and the
    // register as the Registration Officer holds it.
    await db.update(members).set({ ukcpRegistered: true, ukcpFirstRegistered: d.firstRegistered ?? null }).where(eq(members.id, m.id));
    const actor = await actorById(m.id);
    const who = `${m.first} ${m.last ?? ""}`.trim();

    if (!(await hasRenewal(m.id, year))) {
      const view = await startOwnAccreditation(actor, year);
      if (!view) throw new Error(`seed: ${who} cannot start a ${year} renewal (UKCP-registered with a current membership?)`);
      await fill(actor, view.id, year, who, d.renewal(year));
      if (d.outcome !== "draft") {
        // The fee first, as the office records one paid some other way: a
        // renewal with its fee owed is submitted only by the payment, and the
        // seed opens no Stripe Checkout (the URLs below are never used).
        if (officer) await payRegistrationFee(officer, view.id);
        const sent = await submitOwnAccreditation(actor, view.id, { successUrl: "http://localhost/", cancelUrl: "http://localhost/" });
        if (sent?.ok !== true || sent.status !== "submitted") throw new Error(`seed: ${who}'s renewal would not send: ${JSON.stringify(sent)}`);
        if (officer && d.outcome === "queried") await reviewSubmission(officer, view.id, "queried", d.note!(year));
        if (officer && d.outcome === "approved") await reviewSubmission(officer, view.id, "approved", null);
      }
      seeded += 1;
    }

    // The approved member is already logging the cycle in progress, dated in
    // the weeks just gone (never before the cycle began, never ahead of today).
    const next = currentRegistrationYear("june");
    if (d.outcome === "approved" && !(await hasRenewal(m.id, next))) {
      const view = await startOwnAccreditation(actor, next);
      const daysAgo = (n: number) => new Date(Math.max(Date.now() - n * 86_400_000, Date.UTC(next - 1, 5, 1))).toISOString().slice(0, 10);
      if (view) {
        await addCpd(actor, view.id, who, { activityType: 2, hours: 3, description: "Online seminar on supervision", date: daysAgo(40), file: "seminar-certificate.pdf" });
        await addCpd(actor, view.id, who, { activityType: 7, hours: 4, description: "Peer reflection group", date: daysAgo(12) });
      }
    }
  }
  return { seeded };
}
