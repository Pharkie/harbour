import { readFile } from "node:fs/promises";

import { PDFDocument, StandardFonts, rgb, type PDFFont } from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";

import { db } from "../db/client.js";
import { eventHasPassed, ticketAttended } from "../lib/event-attendance.js";
import { UUID_RE } from "../lib/ids.js";
import { certificateName, hasDistinctLegalName, nameOf } from "../lib/member-name.js";
import { MARK_PRINT_PATH, ORG_CHARITY_NUMBER, ORG_FOUNDED_YEAR, ORG_NAME, ORG_SHORT_NAME } from "../lib/org.js";
import { authCredentials, cpdCertificateNumbers, eventPeople, events, eventTickets, memberCommunications, members } from "../db/schema/index.js";
import { EVENT_PERSON_ROLE_LABEL } from "../lib/event-people.js";
import { isEventHost } from "./event-organisers.js";
import { type Actor } from "./authz.js";
import { assertEventAccess } from "./event-access.js";
import { certificateLinkToken, verifyCertificateLink } from "./unsubscribe.js";
import { siteFilePath } from "./site-files.js";
// The certificate dates are `longDate` — "12 August 2026", as the artboard sets
// it, and shared with the receipts rather than spelled out again here. NOT
// `fullDate`, which is the admin's "Wed 5 Aug 2026": an abbreviated weekday is
// right in a table somebody is scanning and wrong on a document they file for
// six years. Both are used in this file, so the difference is worth stating.
import { fullDate, longDate } from "../lib/format.js";
import { CPD_CATEGORY_LABEL, CPD_CATEGORY_OF_TYPE, type CpdCategory } from "../lib/cpd.js";
import { zoomConnectedCol } from "./event-attendance-sql.js";

// CPD certificates: a branded "Certificate of Attendance" PDF for a Society-run
// CPD event, generated on demand (never stored) for the members who attended.
// Issuing logs it on each member's communications timeline and emails them a
// link to it (sendCpdCertificates).

/**
 * Everything on the certificate. Three of these are the content; the rest is
 * the Society identifying itself or the certificate identifying itself.
 */
export type CpdCertInput = {
  memberName: string;
  eventName: string;
  eventDate: string;
  hours: number;
  /** The event's CPD category, printed as an ADVISORY (design Rev B §21).
   *  Derived from `events.cpd_activity_type` (1–8) by `CPD_CATEGORY_OF_TYPE`.
   *  Stays OPTIONAL because an event can legitimately be not-CPD-applicable
   *  (null activity type), and then the line is omitted — never defaulted to
   *  A2, which would assert a category on a document somebody submits to UKCP. */
  cpdCategory?: CpdCategory;
  /** <short name>/YYYY/NNNN, from `certificateNumberFor()`. Optional so a generation that
   *  cannot allocate still produces a certificate rather than an error page; the
   *  block then collapses to the issue date alone. */
  certificateNumber?: string;
  /** Generation time, not stored data. Defaults to now. */
  issuedOn?: Date;
};

// The page, 1:1 with the artboard. 842 x 595 px in screen-cert.jsx IS
// 842 x 595 pt here, so every number below is the artboard's number.
const W = 842;
const H = 595;
const FRAME_INSET = 22;
const CONTENT_L = 56; // FRAME_INSET + 34 padding — the single left axis
const CONTENT_R = W - 56;
const MEASURE_NAME = 730;
const MEASURE_EVENT = 700; // narrower ON PURPOSE, so a long title breaks before
                           // the right margin and the block stays a block.

// PRINT FLOORS (design Rev B §19). These are not the site's values: a 0.5pt
// hairline at ink-200 disappears on a domestic printer and in a photocopy.
const INK = rgb(0.086, 0.071, 0.059); // #16120f
const INK2 = rgb(0.231, 0.212, 0.188); // #3b3630
const INK3 = rgb(0.439, 0.408, 0.380); // #706861 — the lightest type allowed
const FRAME = rgb(0.6, 0.569, 0.533); // #999188
const RULE = rgb(0.725, 0.690, 0.651); // #b9b0a6 — the lightest rule allowed
const CORAL = rgb(0.918, 0.318, 0.325); // #ea5153

export const formatHours = (h: number): string => {
  const n = Math.round(h * 10) / 10;
  const label = Number.isInteger(n) ? String(n) : n.toFixed(1);
  return `${label} ${n === 1 ? "hour" : "hours"}`;
};

// The Society mark, rasterised for PRINT, 512x222 (`marks.print` in the site configuration). The
// certificate draws it 64pt wide and people print these, so the 128px email
// raster would be visibly soft on paper.
let _logo: Uint8Array | null | undefined;
export async function logoBytes(): Promise<Uint8Array | null> {
  if (_logo !== undefined) return _logo;
  try {
    _logo = new Uint8Array(await readFile(siteFilePath(MARK_PRINT_PATH.replace(/^\//, ""))));
  } catch {
    _logo = null;
  }
  return _logo;
}

/** Source Serif 4, embedded. ONE typeface for the whole page — a document with
 *  three values on it does not need two, and Times-plus-Helvetica is what every
 *  default template looks like. SIL OFL: embedding and redistribution are
 *  permitted, no per-document licence, no attribution needed in the PDF. The
 *  reflection PDF (services/reflection.ts) is set in it too. */
export async function fontBytes(file: string): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await readFile(siteFilePath(`fonts/${file}`)));
  } catch {
    return null;
  }
}

/** Greedy word wrap to a measure. Returns the lines. */
function wrap(text: string, font: PDFFont, size: number, maxW: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (font.widthOfTextAtSize(next, size) <= maxW || !line) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * SHRINK ONE STEP, THEN WRAP, THEN STOP (design Rev B §20).
 *
 * Wrapping beats shrinking. Squeezing a name to 11pt to keep it on one line is
 * worse than letting it take two, so auto-fit does not get to decide — the
 * thresholds do.
 */
function fitLines(text: string, font: PDFFont, steps: number[], maxLines: number, maxW: number): { size: number; lines: string[] } {
  for (const size of steps) {
    const lines = wrap(text, font, size, maxW);
    if (lines.length <= maxLines) return { size, lines };
  }
  // At the floor, wrap and accept the line count — the bottom zone is pinned to
  // the bottom margin, so a tall block grows into the ~90pt of slack rather
  // than pushing anything off the page.
  const floor = steps[steps.length - 1]!;
  return { size: floor, lines: wrap(text, font, floor, maxW) };
}

/** Render a single CPD certificate to PDF bytes (A4 landscape). Pure — no DB. */
export async function generateCpdCertificate(i: CpdCertInput): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  const page = doc.addPage([W, H]);

  const regularBytes = await fontBytes("SourceSerif4-Regular.ttf");
  const semiBytes = await fontBytes("SourceSerif4-Semibold.ttf");
  // Subset on embed: the PDF carries only the glyphs used, which is what the
  // ~90-140KB in the spec refers to.
  const regular = regularBytes ? await doc.embedFont(regularBytes, { subset: true }) : await doc.embedFont(StandardFonts.TimesRoman);
  const semi = semiBytes ? await doc.embedFont(semiBytes, { subset: true }) : await doc.embedFont(StandardFonts.TimesRomanBold);
  const italic = regular; // Source Serif italic is not embedded; the lead-ins
                          // fall back to regular rather than to a faux slant.

  // A vertical cursor measured from the TOP, so this reads in the same order as
  // the artboard rather than in pdf-lib's bottom-up coordinates.
  const yOf = (fromTop: number): number => H - fromTop;
  const text = (s: string, fromTop: number, size: number, font: PDFFont, color = INK, x = CONTENT_L) =>
    page.drawText(s, { x, y: yOf(fromTop) - size * 0.78, size, font, color });
  const rightText = (s: string, fromTop: number, size: number, font: PDFFont, color = INK) =>
    page.drawText(s, { x: CONTENT_R - font.widthOfTextAtSize(s, size), y: yOf(fromTop) - size * 0.78, size, font, color });
  const rule = (fromTop: number, x1 = CONTENT_L, x2 = CONTENT_R) =>
    page.drawLine({ start: { x: x1, y: yOf(fromTop) }, end: { x: x2, y: yOf(fromTop) }, thickness: 0.5, color: RULE });

  // A frame and a 5pt coral rule, the same motif as the email masthead so the
  // two things the Society sends agree with each other. No full-width band: it
  // would spend a third of a home printer's ink on decoration. The coral carries
  // nothing: in greyscale it is a grey bar and nothing is lost.
  page.drawRectangle({ x: FRAME_INSET, y: FRAME_INSET, width: W - FRAME_INSET * 2, height: H - FRAME_INSET * 2, borderColor: FRAME, borderWidth: 0.75 });
  page.drawRectangle({ x: FRAME_INSET, y: H - FRAME_INSET - 5, width: W - FRAME_INSET * 2, height: 5, color: CORAL });

  // ── Masthead ──────────────────────────────────────────────────────────────
  let top = 61; // frame 22 + rule 5 + padding 34
  const logo = await logoBytes();
  if (logo) {
    try {
      const img = await doc.embedPng(logo);
      page.drawImage(img, { x: CONTENT_L, y: yOf(top + 28), width: 64, height: 28 });
    } catch {
      // Non-PNG / decode failure. The frame still brands it.
    }
  }
  rightText(ORG_NAME.toUpperCase(), top + 20, 8.5, regular, INK3);

  top += 28 + 26; // mark height + margin
  rule(top);
  top += 16;
  text("CERTIFICATE OF ATTENDANCE", top, 9, semi, INK2);

  // ── The three variables ───────────────────────────────────────────────────
  top += 9 + 34;
  text("This certifies that", top, 12, italic, INK3);
  top += 12 + 7;

  const name = fitLines(i.memberName, semi, [34, 28, 24], 2, MEASURE_NAME);
  for (const line of name.lines) {
    text(line, top, name.size, semi, INK);
    top += name.size * 1.14;
  }

  top += 20;
  text("attended", top, 12, italic, INK3);
  top += 12 + 6;

  const event = fitLines(i.eventName, semi, [22, 19, 16], 3, MEASURE_EVENT);
  for (const line of event.lines) {
    text(line, top, event.size, semi, INK);
    top += event.size * 1.26;
  }

  top += 11;
  text(`on ${i.eventDate}`, top, 13, regular, INK3);

  // ── The bottom zone, PINNED to the bottom margin ──────────────────────────
  // It does not follow the block above: however long the event title runs, the
  // hours and the certificate's own identifiers sit on the same line every time.
  const zoneTop = H - 48 - 92;
  rule(zoneTop);
  const z = zoneTop + 20;

  text("HOURS", z, 8, semi, INK3);
  text(formatHours(i.hours), z + 14, 26, semi, INK);
  text("of continuing professional development", z + 48, 9.5, regular, INK3);
  if (i.cpdCategory) {
    // "Suggested" IS LOAD-BEARING and must not be dropped in a later tidy-up.
    // The Society is advising; the member's own CPD record is what they answer
    // for at re-registration, and a certificate that appears to categorise on
    // their behalf makes a claim it is not in a position to make.
    const label = CPD_CATEGORY_LABEL[i.cpdCategory];
    text(`Suggested category ${i.cpdCategory} · ${label}`, z + 65, 9.5, regular, INK3);
  }

  const colIssued = CONTENT_L + 236;
  text("ISSUED", z, 8, semi, INK3, colIssued);
  text(longDate(i.issuedOn ?? new Date()), z + 14, 12.5, regular, INK2, colIssued);
  if (i.certificateNumber) {
    text(i.certificateNumber, z + 32, 11.5, regular, INK3, colIssued);
  }

  rightText(`Issued by the ${ORG_NAME}`, z + 2, 11, regular, INK2);
  // One line: a two-line charity statement in 8.5pt caps reads as a mistake.
  // Both parts are optional (lib/org.ts); an org with neither gets no line at all.
  const statusLine = [
    ORG_CHARITY_NUMBER ? `REGISTERED CHARITY ${ORG_CHARITY_NUMBER}` : null,
    ORG_FOUNDED_YEAR ? `FOUNDED ${ORG_FOUNDED_YEAR}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  if (statusLine) rightText(statusLine, z + 21, 8.5, regular, INK3);

  return doc.save();
}

// ── Certificate numbers ──────────────────────────────────────────────────────

/** "<short name>/2026/0001". Four digits; a year that somehow passes 9999 certificates
 *  simply gets a wider number rather than wrapping. */
export const formatCertificateNumber = (year: number, seq: number): string =>
  `${ORG_SHORT_NAME}/${year}/${String(seq).padStart(4, "0")}`;

/**
 * The certificate number for (event, member) — allocated on first call and the
 * SAME on every call after (design Rev B §17).
 *
 * Stability is the whole point: the PDF is regenerated on every download, so a
 * number computed at render time would differ each time and could not be quoted
 * in an enquiry.
 *
 * Concurrency: allocation is SERIALISED on a per-year Postgres advisory lock,
 * not retried. Under contention each retry round lets exactly one winner
 * through, so N simultaneous requests need N rounds, and ten members opening
 * the same "your certificate is ready" email at once would exceed any sane
 * retry ceiling and get unnumbered certificates. The lock turns a retry storm
 * into a queue. It is held for the few milliseconds of one INSERT and released
 * when the transaction ends.
 */
export async function certificateNumberFor(eventId: string, memberId: string, now: Date = new Date()): Promise<string | null> {
  if (!UUID_RE.test(eventId) || !UUID_RE.test(memberId)) return null;
  // The year the certificate is ISSUED in, not the year the event ran — the
  // number identifies the document, and the document is made today.
  const year = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", year: "numeric" }).format(now));

  // Read outside the lock first: the overwhelmingly common call is a repeat
  // download of a certificate that already has a number, and that path should
  // not queue behind anything.
  const [existing] = await db
    .select({ number: cpdCertificateNumbers.number })
    .from(cpdCertificateNumbers)
    .where(and(eq(cpdCertificateNumbers.eventId, eventId), eq(cpdCertificateNumbers.memberId, memberId)))
    .limit(1);
  if (existing) return existing.number;

  return db.transaction(async (tx) => {
    // pg_advisory_xact_lock(classid, objid) — two int4s. CERT_LOCK_CLASS is an
    // arbitrary constant namespacing this lock against any other advisory lock
    // in the app; the year is the object being counted.
    await tx.execute(sql`select pg_advisory_xact_lock(${CERT_LOCK_CLASS}, ${year})`);

    // Re-read inside the lock: another request may have allocated for this
    // member while we waited.
    const [won] = await tx
      .select({ number: cpdCertificateNumbers.number })
      .from(cpdCertificateNumbers)
      .where(and(eq(cpdCertificateNumbers.eventId, eventId), eq(cpdCertificateNumbers.memberId, memberId)))
      .limit(1);
    if (won) return won.number;

    const [agg] = await tx
      .select({ next: sql<number>`coalesce(max(${cpdCertificateNumbers.seq}), 0) + 1` })
      .from(cpdCertificateNumbers)
      .where(eq(cpdCertificateNumbers.year, year));
    // An aggregate over an empty table still returns a row, so this is belt and
    // braces rather than a real branch — but `next` must be a number below.
    const next = Number(agg?.next ?? 1);

    const [row] = await tx
      .insert(cpdCertificateNumbers)
      .values({ eventId, memberId, year, seq: next, number: formatCertificateNumber(year, next), issuedAt: now })
      .returning({ number: cpdCertificateNumbers.number });
    return row?.number ?? null;
  });
}

/** Namespace for the certificate-number advisory lock, so it cannot collide with
 *  another advisory lock elsewhere in the app. Arbitrary but fixed. */
const CERT_LOCK_CLASS = 1397048643;

/** One person a certificate would go to.
 *
 *  🛑 TWO NAMES, AND THEY ARE NOT INTERCHANGEABLE.
 *
 *    name             what the Society CALLS them. Use it for the list; the
 *                     covering email opens with `firstName`, the first name of
 *                     the same, never of the one filed with HMRC.
 *    certificateName  what will PRINT on the PDF. The legal name where there is
 *                     one (§76): a certificate is evidence at re-registration,
 *                     so it has to match what the regulator holds.
 *
 *  One field for both would greet members by their legal name in the covering
 *  email, and show former names to staff in any list rendering `name`: the
 *  harm the split exists to prevent.
 *
 *  `printsLegalName` is the cheap test for "these differ", so the ISSUING SCREEN
 *  can name the printed one BEFORE the certificate goes out. That ordering is
 *  the whole point: a member discovering their old name on a PDF that has
 *  already been sent cannot be undone by a warning shown afterwards. */
export type CertRecipient = {
  memberId: string;
  name: string;
  firstName: string;
  certificateName: string;
  email: string | null;
  attended: boolean;
  printsLegalName: boolean;
  /** "Host", "Speaker" or "Host, Speaker" for somebody on the event's
   *  programme; null for a ticket holder who is not. */
  programme: string | null;
  /** A certificate number already allocated for this event. */
  issued: boolean;
};

/** `byTicket`: their own place decides (a decided attendance on it), so the
 *  programme tick does nothing. `stored`: the organiser's tick, null if never made. */
export type ProgrammePerson = { label: string; attended: boolean; byTicket: boolean; stored: boolean | null };

/**
 * The event's programme people who have a person record (hosts and speakers
 * picked from People; a guest speaker typed in as free text has no record and
 * is not here), each with the roles to show beside their name and whether they
 * are owed a certificate. They run the event and never book, so they carry no
 * ticket and `event_people.attended` stands in for the tick: null is attended
 * by default once the event has passed, false is left out. A live ticket with
 * a decided attendance wins over both (somebody who booked and was marked a
 * no-show is one). Empty for an event that is missing, cancelled or not
 * published: nothing was run. Live records only.
 */
export async function programmePeople(eventId: string, now: Date = new Date()): Promise<Map<string, ProgrammePerson>> {
  const out = new Map<string, ProgrammePerson>();
  if (!UUID_RE.test(eventId)) return out;
  const [ev] = await db.select({ startsAt: events.startsAt, endsAt: events.endsAt, cancelledAt: events.cancelledAt, published: events.published }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev || ev.cancelledAt || !ev.published) return out;
  const passed = eventHasPassed(ev, now);
  const rows = await db
    .select({ memberId: eventPeople.memberId, role: eventPeople.role, host: isEventHost, attended: eventPeople.attended })
    .from(eventPeople)
    .innerJoin(members, and(eq(members.id, eventPeople.memberId), isNull(members.deletedAt)))
    .where(eq(eventPeople.eventId, eventId));
  const tickets = await db
    .select({ memberId: eventTickets.memberId, attended: eventTickets.attended, attendedAt: eventTickets.attendedAt })
    .from(eventTickets)
    .where(and(eq(eventTickets.eventId, eventId), isNotNull(eventTickets.memberId), isNull(eventTickets.cancelledAt), isNotNull(eventTickets.attendedAt)));
  const decided = new Map<string, boolean>();
  for (const t of tickets) decided.set(t.memberId!, (decided.get(t.memberId!) ?? false) || t.attended);
  const roles = new Map<string, { set: Set<string>; attended: boolean | null }>();
  for (const r of rows) {
    const e = roles.get(r.memberId) ?? { set: new Set<string>(), attended: r.attended };
    if (r.host) e.set.add(EVENT_PERSON_ROLE_LABEL.host);
    if (r.role === "speaker") e.set.add(EVENT_PERSON_ROLE_LABEL.speaker);
    roles.set(r.memberId, e);
  }
  for (const [id, e] of roles) {
    const attended = passed && (decided.has(id) ? decided.get(id)! : e.attended ?? true);
    out.set(id, { label: [...e.set].join(", "), attended, byTicket: decided.has(id), stored: e.attended });
  }
  return out;
}

export type ProgrammeAttendee = { memberId: string; name: string; email: string | null; role: string; attended: boolean; byTicket: boolean; certificateIssued: boolean };

/** The programme people as the Attendees screen and `event_attendees` list
 *  them, in the programme's order. */
export async function programmeAttendees(eventId: string, now: Date = new Date()): Promise<ProgrammeAttendee[]> {
  const people = await programmePeople(eventId, now);
  if (people.size === 0) return [];
  const ids = [...people.keys()];
  const rows = await db
    .select({ id: members.id, first: members.firstName, last: members.lastName, fullName: members.fullName, email: members.email, position: eventPeople.position })
    .from(eventPeople)
    .innerJoin(members, eq(members.id, eventPeople.memberId))
    .where(and(eq(eventPeople.eventId, eventId), inArray(eventPeople.memberId, ids)))
    .orderBy(eventPeople.position);
  const issued = new Set((await db.select({ memberId: cpdCertificateNumbers.memberId }).from(cpdCertificateNumbers).where(eq(cpdCertificateNumbers.eventId, eventId))).map((r) => r.memberId));
  return rows.map((r) => {
    const p = people.get(r.id)!;
    return { memberId: r.id, name: nameOf({ fullName: r.fullName, firstName: r.first, lastName: r.last }), email: r.email, role: p.label, attended: p.attended, byTicket: p.byTicket, certificateIssued: issued.has(r.id) };
  });
}

/**
 * Tick or untick a programme person's attendance, as a ticket's tick does for
 * a place. Events write on the event; only somebody on its programme.
 */
export async function setProgrammeAttendance(actor: Actor, eventId: string, memberId: string, attended: boolean): Promise<boolean> {
  if (!UUID_RE.test(eventId) || !UUID_RE.test(memberId)) return false;
  await assertEventAccess(actor, eventId, "write");
  const done = await db.update(eventPeople).set({ attended }).where(and(eq(eventPeople.eventId, eventId), eq(eventPeople.memberId, memberId))).returning({ id: eventPeople.id });
  return done.length > 0;
}

/** Stored default: once an event has passed, every ticket-holder whose attendance
 *  was never decided (attendedAt IS NULL) defaults to attended. Idempotent, and it
 *  never overwrites an explicit tick/untick (those carry a non-null attendedAt).
 *  The WRITE half of `ticketAttended` (lib/event-attendance.ts), which every read
 *  path applies without writing: the two must say the same thing. */
/** The stamp the default puts on a place: the moment the event ended, which
 *  no tick can share, so a card can tell "attended by default" from a mark
 *  (services/agent-events-records.ts). */
export const defaultAttendedAt = (ev: { startsAt: Date; endsAt: Date | null }): Date => ev.endsAt ?? ev.startsAt;

export async function materializeAttendanceDefaults(eventId: string, now: Date = new Date()): Promise<void> {
  if (!UUID_RE.test(eventId)) return;
  const [ev] = await db.select({ startsAt: events.startsAt, endsAt: events.endsAt, zoomConnected: zoomConnectedCol() }).from(events).where(eq(events.id, eventId)).limit(1);
  // An online event with Harbour's Zoom meeting has no default: Zoom's report
  // or a staff tick is the only way a place counts (lib/event-attendance.ts).
  if (!ev || ev.zoomConnected || !eventHasPassed(ev, now)) return;
  await db
    .update(eventTickets)
    .set({ attended: true, attendedAt: defaultAttendedAt(ev) })
    .where(and(eq(eventTickets.eventId, eventId), isNull(eventTickets.attendedAt), isNull(eventTickets.cancelledAt)));
}

type CertContext = { title: string; date: string; passed: boolean; cpdHours: number | null; recipients: CertRecipient[] };

/** The event + the members who hold a ticket for it, each with their attendance
 *  flag — the pool the organiser ticks (attendance) and then certificates. Applies
 *  the default-on-pass first. Events read on the event. */
export async function getCertContext(actor: Actor, eventId: string): Promise<CertContext | null> {
  if (!UUID_RE.test(eventId)) return null;
  await assertEventAccess(actor, eventId, "read");
  await materializeAttendanceDefaults(eventId);
  const [ev] = await db.select({ title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, cpdHours: events.cpdHours }).from(events).where(eq(events.id, eventId)).limit(1);
  if (!ev) return null;
  const rows = await db
    .select({ memberId: eventTickets.memberId, attended: eventTickets.attended, first: members.firstName, last: members.lastName, fullName: members.fullName, legalName: members.legalName, email: members.email })
    .from(eventTickets)
    .innerJoin(members, eq(members.id, eventTickets.memberId))
    .where(and(eq(eventTickets.eventId, eventId), isNotNull(eventTickets.memberId), isNull(eventTickets.cancelledAt)));
  // De-dupe (a member could hold more than one ticket); attended if ANY did.
  // Each place is its own person's, so a guest somebody booked for is here as
  // themselves, never as the booker (lib/event-attendance.ts `isOwnSeat`).
  const byId = new Map<string, CertRecipient>();
  for (const r of rows) {
    if (!r.memberId) continue;
    const existing = byId.get(r.memberId);
    if (existing) existing.attended = existing.attended || r.attended;
    else {
      const parts = { fullName: r.fullName, firstName: r.first, lastName: r.last, legalName: r.legalName };
      byId.set(r.memberId, {
        memberId: r.memberId,
        name: nameOf(parts),
        firstName: r.first,
        certificateName: certificateName(parts),
        email: r.email,
        attended: r.attended,
        printsLegalName: hasDistinctLegalName(parts),
        programme: null,
        issued: false,
      });
    }
  }
  const passed = eventHasPassed(ev, new Date());
  const programme = await programmePeople(eventId);
  const missing = [...programme.keys()].filter((id) => !byId.has(id));
  if (missing.length > 0) {
    const people = await db
      .select({ id: members.id, first: members.firstName, last: members.lastName, fullName: members.fullName, legalName: members.legalName, email: members.email })
      .from(members)
      .where(inArray(members.id, missing));
    for (const r of people) {
      const parts = { fullName: r.fullName, firstName: r.first, lastName: r.last, legalName: r.legalName };
      byId.set(r.id, { memberId: r.id, name: nameOf(parts), firstName: r.first, certificateName: certificateName(parts), email: r.email, attended: false, printsLegalName: hasDistinctLegalName(parts), programme: null, issued: false });
    }
  }
  for (const [id, p] of programme) {
    const r = byId.get(id);
    if (!r) continue;
    r.programme = p.label;
    r.attended = p.attended;
  }
  const issued = await db.select({ memberId: cpdCertificateNumbers.memberId }).from(cpdCertificateNumbers).where(eq(cpdCertificateNumbers.eventId, eventId));
  for (const i of issued) {
    const r = byId.get(i.memberId);
    if (r) r.issued = true;
  }
  return { title: ev.title, date: fullDate(ev.startsAt), passed, cpdHours: ev.cpdHours, recipients: [...byId.values()] };
}

export type SendCertResult = { ok: true; sent: number } | { ok: false; reason: "not_found" | "no_recipients" | "bad_hours" };

/** Issue a CPD certificate to each chosen member of an event (its number) and
 *  email them. The PDF itself is NOT stored — it's generated on demand
 *  whenever the member or admin downloads it. Events write on the event. */
export async function sendCpdCertificates(actor: Actor, eventId: string, memberIds: string[], hours: number): Promise<SendCertResult> {
  if (!UUID_RE.test(eventId)) return { ok: false, reason: "not_found" };
  // Write, not read: this emails people.
  await assertEventAccess(actor, eventId, "write");
  if (!(hours > 0)) return { ok: false, reason: "bad_hours" };
  const ctx = await getCertContext(actor, eventId);
  if (!ctx) return { ok: false, reason: "not_found" };
  const wanted = new Set(memberIds.filter((id) => UUID_RE.test(id)));
  // Only those whose box is ticked: an unticked no-show has no certificate to
  // download, so an email offering one would lead nowhere.
  const recipients = ctx.recipients.filter((r) => wanted.has(r.memberId) && r.attended && !r.issued);
  if (recipients.length === 0) return { ok: false, reason: "no_recipients" };

  const sentBy = actor?.id ?? null;
  const vars = (firstName: string) => ({ first_name: firstName, event_title: ctx.title, event_date: ctx.date, hours: formatHours(hours) });
  // Branded email with a link to the certificate (see below). Dormant-safe:
  // while SES is off sendSystemEmail no-ops, the certificate is still issued,
  // and no timeline row is written.
  const { sendSystemEmail } = await import("./system-emails.js");
  const { baseUrl } = await import("../lib/env.js");
  // 🛑 NOT THE ACCOUNT FOR SOMEBODY WHO CANNOT SIGN IN. A non-member who
  // booked their own place is a contact with no password: an account button
  // leads them to a sign-in they have nothing to type into, and "forgot
  // password" answers nobody without one. Their button opens the certificate
  // itself, on a link signed for that person and that event
  // (`certificateLink`). Everybody who can sign in goes to their account. Not
  // a set-password link: issuing one withdraws the welcome link a member who
  // has not yet signed in is holding, and it lasts a week where a certificate
  // is wanted at renewal.
  const canSignIn = new Set(
    (await db.select({ memberId: authCredentials.memberId }).from(authCredentials).where(inArray(authCredentials.memberId, recipients.map((r) => r.memberId)))).map((c) => c.memberId),
  );
  let sent = 0;
  for (const r of recipients) {
    // Allocate the number HERE, at the moment the Society issues the
    // certificate, rather than leaving it to whenever the member happens to
    // download. Two reasons: issuing is when the document comes into existence,
    // and a member who rings the office before downloading would otherwise be
    // quoting a number nothing on this side has ever seen. Same (event, member)
    // key, so the PDF they download later carries this same number.
    const certNo = await certificateNumberFor(eventId, r.memberId);
    // 🛑 `r.firstName`, NOT `r.certificateName`. The PDF carries the registered
    // name; the email that carries it opens "Dear <first name>," like every
    // other email the Society sends a person. Addressing somebody by their
    // legal name in a covering email is the same harm as printing it where it
    // was not needed.
    // Two wordings: the account and the UKCP renewal mean nothing to somebody
    // with no account, so theirs says only that the certificate is ready.
    const account = canSignIn.has(r.memberId);
    const ctaUrl = `${baseUrl()}${account ? "/account" : certificateLink(eventId, r.memberId)}`;
    const out = r.email ? await sendSystemEmail(account ? "cpd-certificate" : "cpd-certificate-link", r.email, { vars: vars(r.firstName), ctaUrl }).catch(() => null) : null;
    // On their timeline only once SES has taken it: a row there is an email
    // somebody received. The issue itself is the number allocated above.
    if (out?.result.ok) {
      await db.insert(memberCommunications).values({
        memberId: r.memberId,
        channel: "email",
        kind: "direct",
        subject: `CPD certificate: ${ctx.title}`,
        body: `Certificate of attendance for "${ctx.title}" (${ctx.date}), ${formatHours(hours)} CPD${certNo ? `, ${certNo}` : ""}. ${account ? "Downloadable any time from the member's account." : "Sent with a link to the certificate."}`,
        sentBy,
      });
    }
    sent += 1;
  }
  return { ok: true, sent };
}

export type OwnCpdCert = { eventId: string; title: string; date: string; hours: number };

/** The signed-in member's attended Society events that carry a CPD value — each can be
 *  downloaded as a Certificate of Attendance. Self-service (actor.id). */
export async function listOwnCpdCertificates(actor: Actor, now: Date = new Date()): Promise<OwnCpdCert[]> {
  if (!actor?.id) return [];
  const rows = await db
    .select({ eventId: events.id, title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, zoomConnected: zoomConnectedCol(), cpdHours: events.cpdHours, attended: eventTickets.attended, attendedAt: eventTickets.attendedAt, cancelledAt: eventTickets.cancelledAt })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .where(eq(eventTickets.memberId, actor.id));
  const byEvent = new Map<string, OwnCpdCert>();
  for (const r of rows) {
    if (!r.cpdHours || r.cpdHours <= 0 || byEvent.has(r.eventId)) continue;
    if (!ticketAttended(r, r, now)) continue;
    byEvent.set(r.eventId, { eventId: r.eventId, title: r.title, date: fullDate(r.startsAt), hours: r.cpdHours });
  }
  // Events they ran or spoke at, on their own record, with no ticket.
  // Only those that could owe one: published, live, with hours, already over.
  const ran = (
    await db
      .select({ eventId: eventPeople.eventId, startsAt: events.startsAt, endsAt: events.endsAt })
      .from(eventPeople)
      .innerJoin(events, and(eq(events.id, eventPeople.eventId), eq(events.published, true), isNull(events.cancelledAt), isNotNull(events.cpdHours)))
      .where(eq(eventPeople.memberId, actor.id))
  ).filter((r) => eventHasPassed(r, now));
  for (const { eventId } of ran) {
    if (byEvent.has(eventId)) continue;
    const mine = (await programmePeople(eventId, now)).get(actor.id);
    if (!mine?.attended) continue;
    const [ev] = await db.select({ title: events.title, startsAt: events.startsAt, cpdHours: events.cpdHours }).from(events).where(eq(events.id, eventId)).limit(1);
    if (!ev?.cpdHours || ev.cpdHours <= 0) continue;
    byEvent.set(eventId, { eventId, title: ev.title, date: fullDate(ev.startsAt), hours: ev.cpdHours });
  }
  return [...byEvent.values()];
}

/** Generate the signed-in member's certificate for one attended CPD event, on
 *  demand (never stored). Gated to their own attendance. Self-service (actor.id). */
export async function getOwnCertFile(actor: Actor, eventId: string, now: Date = new Date()): Promise<Uint8Array | null> {
  if (!actor?.id) return null;
  return attendedCertFile(eventId, actor.id, now);
}

/** Where a certificate email sends somebody who cannot sign in: their one
 *  certificate, on a link signed for them and this event (services/unsubscribe.ts). */
export function certificateLink(eventId: string, memberId: string): string {
  return `/api/account/cpd-cert/${eventId}?m=${memberId}&t=${certificateLinkToken(memberId, eventId)}`;
}

/** The certificate a signed link opens (`certificateLink`), for whoever holds
 *  the email it was sent in. The same document their account would give them:
 *  their own attendance, and nothing for a link that was not signed for it. */
export async function getLinkedCertFile(eventId: string, memberId: string, token: string, now: Date = new Date()): Promise<Uint8Array | null> {
  if (!UUID_RE.test(eventId) || !UUID_RE.test(memberId) || !verifyCertificateLink(memberId, eventId, token)) return null;
  return attendedCertFile(eventId, memberId, now);
}

/** One person's certificate for one event they attended, or null. */
async function attendedCertFile(eventId: string, memberId: string, now: Date): Promise<Uint8Array | null> {
  if (!UUID_RE.test(eventId)) return null;
  // EVERY place they hold, not `.limit(1)`: somebody who booked twice, or
  // cancelled one place and kept another, has more than one. Attended if any
  // of them counts, as the list above decides it. Only places that are theirs:
  // a place they booked for somebody else is that person's
  // (lib/event-attendance.ts `isOwnSeat`).
  const rows = await db
    .select({ title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, zoomConnected: zoomConnectedCol(), cpdHours: events.cpdHours, cpdActivityType: events.cpdActivityType, attended: eventTickets.attended, attendedAt: eventTickets.attendedAt, cancelledAt: eventTickets.cancelledAt, first: members.firstName, last: members.lastName, fullName: members.fullName, legalName: members.legalName })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .innerJoin(members, eq(members.id, eventTickets.memberId))
    .where(and(eq(eventTickets.eventId, eventId), eq(eventTickets.memberId, memberId), isNull(members.deletedAt)));
  const row = rows.find((r) => ticketAttended(r, r, now)) ?? (await programmeCertRow(eventId, memberId, now));
  if (!row || !row.cpdHours || row.cpdHours <= 0) return null;
  return generateCpdCertificate({
    memberName: certificateName({ fullName: row.fullName, firstName: row.first, lastName: row.last, legalName: row.legalName }),
    eventName: row.title,
    eventDate: longDate(row.startsAt),
    hours: row.cpdHours,
    // From the event's own CPD setting. Null (not CPD-applicable) omits the
    // line — never defaulted to A2, because most events being A2 is not a
    // reason to assert A2 on a document somebody submits to UKCP (§21).
    cpdCategory: CPD_CATEGORY_OF_TYPE(row.cpdActivityType) ?? undefined,
    certificateNumber: (await certificateNumberFor(eventId, memberId, now)) ?? undefined,
    issuedOn: now,
  });
}

/** The same row for somebody on the event's programme who is owed one. */
async function programmeCertRow(eventId: string, memberId: string, now: Date) {
  if (!(await programmePeople(eventId, now)).get(memberId)?.attended) return undefined;
  const [row] = await db
    .select({ title: events.title, startsAt: events.startsAt, endsAt: events.endsAt, cpdHours: events.cpdHours, cpdActivityType: events.cpdActivityType, first: members.firstName, last: members.lastName, fullName: members.fullName, legalName: members.legalName })
    .from(events)
    .innerJoin(members, and(eq(members.id, memberId), isNull(members.deletedAt)))
    .where(eq(events.id, eventId))
    .limit(1);
  return row;
}

/** Generate a member's certificate on demand for the admin to download/verify
 *  (not stored). Events read on the event. */
export async function getCertFile(actor: Actor, eventId: string, memberId: string): Promise<Uint8Array | null> {
  if (!UUID_RE.test(eventId) || !UUID_RE.test(memberId)) return null;
  await assertEventAccess(actor, eventId, "read");
  const now = new Date();
  const [ticketRow] = await db
    .select({ title: events.title, startsAt: events.startsAt, cpdHours: events.cpdHours, cpdActivityType: events.cpdActivityType, first: members.firstName, last: members.lastName, fullName: members.fullName, legalName: members.legalName })
    .from(eventTickets)
    .innerJoin(events, eq(events.id, eventTickets.eventId))
    .innerJoin(members, eq(members.id, eventTickets.memberId))
    .where(and(eq(eventTickets.eventId, eventId), eq(eventTickets.memberId, memberId)))
    .limit(1);
  const row = ticketRow ?? (await programmeCertRow(eventId, memberId, now));
  if (!row || !row.cpdHours || row.cpdHours <= 0) return null;
  return generateCpdCertificate({
    memberName: certificateName({ fullName: row.fullName, firstName: row.first, lastName: row.last, legalName: row.legalName }),
    eventName: row.title,
    eventDate: longDate(row.startsAt),
    hours: row.cpdHours,
    cpdCategory: CPD_CATEGORY_OF_TYPE(row.cpdActivityType) ?? undefined,
    // The SAME number the member gets, because it is keyed by (event, member)
    // rather than by who asked — an admin checking a certificate is looking at
    // the member's certificate, not minting a second one.
    certificateNumber: (await certificateNumberFor(eventId, memberId, now)) ?? undefined,
    issuedOn: now,
  });
}
