import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

/**
 * A CPD CERTIFICATE FOR SOMEBODY WHO CANNOT SIGN IN. A non-member who booked
 * their own place is a contact with no password, so the certificate email's
 * button opens their certificate on a signed link rather than sending them to
 * an account they cannot reach (services/cpd-certificates.ts).
 *
 * Email is live at the boundary only (`sendEmail`), so the template renders
 * for real and the assertions read what each person was sent.
 */
type Sent = { to: string | string[]; subject: string; text: string; html: string };
const sent: Sent[] = [];
/** "off" answers as email being off does. Live unless a test says otherwise. */
let transport: "live" | "off" = "live";
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: Sent) => {
      if (transport === "off") return { ok: false, reason: "not_configured" };
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text, html: msg.html });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const hasDb = await testDbAvailable();
const DAY = 86_400_000;

describe.skipIf(!hasDb)("a certificate link for somebody who cannot sign in (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let cpd: typeof import("../../src/services/cpd-certificates.js");
  let n = 0;
  const admin = { id: "00000000-0000-0000-0000-0000000000aa", role: "superadmin" as const };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    cpd = await import("../../src/services/cpd-certificates.js");
  });
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    transport = "live";
  });
  afterAll(async () => resetDb());

  const person = async (firstName: string, lastName: string, extra: Partial<typeof schema.members.$inferInsert> = {}) =>
    (await db.insert(schema.members).values({ email: `${firstName.toLowerCase()}-${n++}@example.org`, firstName, lastName, ...extra }).returning())[0]!;

  /** A past CPD event with one place on it. */
  const pastPlace = async (seat: Partial<typeof schema.eventTickets.$inferInsert> = {}) => {
    const [ev] = await db.insert(schema.events).values({ title: "Anxiety and freedom", slug: `past-${n++}`, startsAt: new Date(Date.now() - DAY), cpdHours: 3 }).returning();
    const [t] = await db.insert(schema.eventTickets).values({ eventId: ev!.id, ticketType: "Standard", ...seat }).returning();
    return { ev: ev!, ticket: t! };
  };
  const to = (email: string) => sent.filter((m) => m.to === email);

  /** The link the certificate email's button carries, as the reader clicks it. */
  const buttonIn = (m: Sent) => {
    const hrefs = [...m.html.matchAll(/href="([^"]+)"/g)].map((x) => x[1]!.replace(/&amp;/g, "&"));
    return hrefs.find((h) => h.includes("/account")) ?? null;
  };

  it("🛑 somebody who cannot sign in is sent a link that opens their certificate; a member who can is sent to their account", async () => {
    const guest = await person("Gus", "Guest", { filingState: "contact" });
    const member = await person("Mia", "Member");
    await db.insert(schema.authCredentials).values({ memberId: member.id, type: "password", hashedPassword: "x" });
    const { ev } = await pastPlace({ memberId: guest.id, attendeeEmail: guest.email });
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: member.id, attendeeEmail: member.email, ticketType: "Member" });

    expect(await cpd.sendCpdCertificates(admin, ev.id, [guest.id, member.id], 3)).toEqual({ ok: true, sent: 2 });

    const guestLink = buttonIn(to(guest.email)[0]!);
    expect(guestLink).toContain(`/api/account/cpd-cert/${ev.id}?m=${guest.id}&t=`);
    const memberLink = buttonIn(to(member.email)[0]!);
    expect(memberLink).toMatch(/\/account$/);
    // The account and the UKCP renewal are the member's; the guest has neither.
    expect(to(member.email)[0]!.text).toContain("ready to download from your account");
    expect(to(guest.email)[0]!.text).toContain("ready to download.");
    expect(to(guest.email)[0]!.text).not.toMatch(/your account|UKCP/);

    // The link opens the guest's own certificate, signed out, through the route.
    const route = await import("../../src/pages/api/account/cpd-cert/[eventId].js");
    const url = new URL(guestLink!);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test double for APIContext
    const res = await route.GET({ params: { eventId: ev.id }, locals: { actor: null }, url } as any);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 5))).toBe("%PDF-");

    // Signed for Gus and this event, and for nothing else.
    const token = url.searchParams.get("t")!;
    expect(await cpd.getLinkedCertFile(ev.id, member.id, token)).toBeNull();
    // A different last character, always: one in 64 tokens already ends in "x".
    expect(await cpd.getLinkedCertFile(ev.id, guest.id, `${token.slice(0, -1)}${token.endsWith("x") ? "y" : "x"}`)).toBeNull();
    const { ev: other } = await pastPlace({ memberId: guest.id });
    expect(await cpd.getLinkedCertFile(other.id, guest.id, token)).toBeNull();
  });

  it("🛑 sends nothing to somebody unticked after the event: their box decides, not the list sent", async () => {
    const came = await person("Cleo", "Came");
    const stayed = await person("Nell", "Noshow");
    const { ev } = await pastPlace({ memberId: came.id, attendeeEmail: came.email });
    const [noShow] = await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: stayed.id, attendeeEmail: stayed.email, ticketType: "Standard" }).returning();
    const attendees = await import("../../src/services/event-attendees.js");
    await attendees.setTicketAttendance(admin, noShow!.id, false);

    expect(await cpd.sendCpdCertificates(admin, ev.id, [came.id, stayed.id], 3)).toEqual({ ok: true, sent: 1 });
    expect(to(came.email)).toHaveLength(1);
    expect(to(stayed.email)).toHaveLength(0);
  });

  it("opens with the first name, never the title, the whole name or the legal name", async () => {
    const ada = await person("Ada", "Nkemelu", { fullName: "Dr Ada Nkemelu", legalName: "Adaeze Nkemelu" });
    const { ev } = await pastPlace({ memberId: ada.id, attendeeEmail: ada.email });

    expect(await cpd.sendCpdCertificates(admin, ev.id, [ada.id], 3)).toEqual({ ok: true, sent: 1 });
    const [mail] = to(ada.email);
    expect(mail!.text).toContain("Dear Ada,\n\nThank you for attending Anxiety and freedom.");
    expect(mail!.text).not.toContain("Nkemelu");
  });

  // A row on the timeline is an email somebody received; the certificate is
  // issued (its number allocated) whether or not the email went.
  it("🛑 issues the certificate either way, and puts the email on the timeline only once it has gone", async () => {
    const ada = await person("Ada", "Nkemelu");
    const ben = await person("Ben", "Okafor");
    const { ev } = await pastPlace({ memberId: ada.id, attendeeEmail: ada.email });
    await db.insert(schema.eventTickets).values({ eventId: ev.id, memberId: ben.id, attendeeEmail: ben.email, ticketType: "Standard" });
    const timeline = async (memberId: string) => db.select().from(schema.memberCommunications).where(eq(schema.memberCommunications.memberId, memberId));
    const numbered = async (memberId: string) => db.select().from(schema.cpdCertificateNumbers).where(eq(schema.cpdCertificateNumbers.memberId, memberId));

    transport = "off";
    await cpd.sendCpdCertificates(admin, ev.id, [ada.id], 3);
    expect(await numbered(ada.id)).toHaveLength(1);
    expect(await timeline(ada.id)).toEqual([]);

    transport = "live";
    await cpd.sendCpdCertificates(admin, ev.id, [ben.id], 3);
    expect(await numbered(ben.id)).toHaveLength(1);
    expect(await timeline(ben.id)).toHaveLength(1);
  });
});
