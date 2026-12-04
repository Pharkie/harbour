import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { dropSnapshot, restoreSnapshot, takeSnapshot, type DbSnapshot } from "./db-snapshot.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load: point it at scratch first.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-conf-org-"));

const hasDb = await testDbAvailable();

/**
 * THE CONFERENCE ORGANISER (docs/roles.md): an Events admin on events whose
 * category is Conference, and on nothing else.
 *
 * 🛑 THE MATRIX IS THE POINT. Every staff Events action is run twice as a
 * Conference organiser, once on a conference (not refused) and once on a
 * workshop (refused, `forbidden`), through the service and again through its
 * API route. "Not refused" is deliberately weaker than "succeeds": some of these
 * end in `invalid` or `not_found` on a thin fixture, and what is asserted here
 * is the gate, not the feature. Every other role, and the classification of
 * every action, is tests/integration/staff-actions.integration.test.ts.
 */
describe.skipIf(!hasDb)("Conference organiser: conferences only (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let drizzle: typeof import("drizzle-orm");
  let format: typeof import("../../src/lib/format.js");
  let events: typeof import("../../src/services/events.js");
  let attendees: typeof import("../../src/services/event-attendees.js");
  let messages: typeof import("../../src/services/event-messages.js");
  let money: typeof import("../../src/services/event-money.js");
  let reminders: typeof import("../../src/services/event-reminders.js");
  let recordings: typeof import("../../src/services/event-recordings.js");
  let cpd: typeof import("../../src/services/cpd-certificates.js");
  let proposals: typeof import("../../src/services/event-proposals.js");
  let forms: typeof import("../../src/services/forms.js");
  let venues: typeof import("../../src/services/venues.js");
  let media: typeof import("../../src/services/site-media.js");
  let campaigns: typeof import("../../src/services/campaigns.js");
  let settings: typeof import("../../src/services/settings.js");
  let reports: typeof import("../../src/services/reports.js");
  let members: typeof import("../../src/services/members.js");
  let calls: typeof import("../../src/services/conference-calls.js");

  const admin = { id: "00000000-0000-0000-0000-00000000c0a1", role: "events_admin" as const };
  const org = { id: "00000000-0000-0000-0000-00000000c0a2", role: "conference_organiser" as const };
  const superadmin = { id: "00000000-0000-0000-0000-00000000c0a3", role: "superadmin" as const };
  let bookerId: string;

  type Fixture = { eventId: string; ticketId: string; reminderId: string; recordingId: string; formId: string; questionId: string; proposalId: string; venueId: string; pictureId: string };
  let conf: Fixture;
  let other: Fixture;
  let world: DbSnapshot;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    drizzle = await import("drizzle-orm");
    format = await import("../../src/lib/format.js");
    events = await import("../../src/services/events.js");
    attendees = await import("../../src/services/event-attendees.js");
    messages = await import("../../src/services/event-messages.js");
    money = await import("../../src/services/event-money.js");
    reminders = await import("../../src/services/event-reminders.js");
    recordings = await import("../../src/services/event-recordings.js");
    cpd = await import("../../src/services/cpd-certificates.js");
    proposals = await import("../../src/services/event-proposals.js");
    forms = await import("../../src/services/forms.js");
    venues = await import("../../src/services/venues.js");
    media = await import("../../src/services/site-media.js");
    campaigns = await import("../../src/services/campaigns.js");
    settings = await import("../../src/services/settings.js");
    reports = await import("../../src/services/reports.js");
    members = await import("../../src/services/members.js");
    calls = await import("../../src/services/conference-calls.js");

    await resetDb();
    await db.insert(schema.members).values([
      { id: admin.id, email: "events@example.org", firstName: "Eve", lastName: "Events" },
      { id: org.id, email: "connie@example.org", firstName: "Connie", lastName: "Farrow" },
      { id: superadmin.id, email: "super@example.org", firstName: "Sue", lastName: "Per" },
    ]);
    bookerId = (await db.insert(schema.members).values({ email: "booker@example.org", firstName: "Bo", lastName: "Oker" }).returning({ id: schema.members.id }))[0]!.id;
    conf = await arrange("conference", "Annual Conference 2027");
    other = await arrange("workshop", "Spring Workshop");
    world = await takeSnapshot();
  });
  afterAll(async () => {
    await dropSnapshot();
    await resetDb();
  });

  const day = (offset: number) => format.londonDayKey(new Date(Date.now() + offset * 86_400_000));

  /** One event of `category`, with a booking, a reminder, a recording, a call
   *  for proposals holding one question and one proposal, its own venue and its
   *  own picture. Built by the Events admin, the way the Society would. */
  async function arrange(category: string, title: string): Promise<Fixture> {
    const [venue] = await db.insert(schema.venues).values({ name: `${title} hall` }).returning({ id: schema.venues.id });
    const [folder] = await db.select({ id: schema.siteFolders.id }).from(schema.siteFolders).where(drizzle.eq(schema.siteFolders.name, "Events")).limit(1);
    const folderId = folder?.id ?? (await db.insert(schema.siteFolders).values({ name: "Events" }).returning({ id: schema.siteFolders.id }))[0]!.id;
    const [picture] = await db
      .insert(schema.siteFiles)
      .values({ folderId, title: `${title} picture`, storageKey: `x/${title}.png`, filename: `${title}.png`, contentType: "image/png", sizeBytes: 1 })
      .returning({ id: schema.siteFiles.id });
    const { id: eventId } = await events.createEvent(admin, { title, category, startsAtLocal: "2027-06-01T10:00" } as never);
    await db
      .update(schema.events)
      .set({ published: true, startsAt: new Date(Date.now() + 60 * 86_400_000), venueId: venue!.id, imageId: picture!.id })
      .where(drizzle.eq(schema.events.id, eventId));
    const [ticket] = await db.insert(schema.eventTickets).values({ eventId, memberId: bookerId, ticketType: "Free" }).returning({ id: schema.eventTickets.id });
    const [reminder] = await db.select({ id: schema.eventReminders.id }).from(schema.eventReminders).where(drizzle.eq(schema.eventReminders.eventId, eventId)).limit(1);
    const recording = await recordings.addRecording(admin, eventId, { label: "Keynote", url: "https://example.org/keynote", visibility: "members" });
    const { formId } = await proposals.ensureEventProposalForm(admin, eventId);
    const built = await forms.addQuestion(admin, formId, { kind: "short_text", label: "Your institution", required: false });
    await proposals.setProposalsCloseOn(admin, eventId, day(7));
    const entries: Record<string, string[]> = { title: ["On silence"], summary: ["A summary."], sessionKind: ["talk"], name: ["Ruth Adebayo"], email: [`ruth-${category}@example.org`] };
    const submitted = await proposals.submitProposal({ eventId, actor: null, getAll: (n) => entries[n] ?? [] });
    if (!submitted.ok) throw new Error(JSON.stringify(submitted));
    return {
      eventId,
      ticketId: ticket!.id,
      reminderId: reminder!.id,
      recordingId: recording.id,
      formId,
      questionId: built.questions[0]!.id,
      proposalId: submitted.proposalId,
      venueId: venue!.id,
      pictureId: picture!.id,
    };
  }

  // The two events are built once, through the services, and every test
  // starts from a copy of them (tests/integration/db-snapshot.ts): most of the
  // matrix's calls change or delete what they act on.
  beforeEach(async () => restoreSnapshot(world));

  /** A scheduled call-for-proposals email on the event, for the actions that
   *  take one row (services/conference-calls.ts). Inserted, not scheduled: the
   *  fixture's call closes inside every offset. */
  const callOn = async (f: Fixture): Promise<string> => {
    const [row] = await db
      .insert(schema.eventProposalCalls)
      .values({ eventId: f.eventId, kind: "call", offsetDays: 7, sendAt: new Date(Date.now() + 3 * 86_400_000) })
      .returning({ id: schema.eventProposalCalls.id });
    return row!.id;
  };

  /** Refused, and with the code the route maps to 403. */
  const refused = async (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ code: "forbidden" });
  /** Passed the gate: resolved, or failed for a reason that is not permission. */
  const passed = async (p: Promise<unknown>) => {
    const outcome = await p.then(
      () => "ok",
      (e: { code?: string }) => e?.code ?? "threw",
    );
    expect(outcome).not.toBe("forbidden");
  };

  // ── The service matrix ────────────────────────────────────────────────────
  //
  // Every staff Events action that acts on ONE event (or on a row of one).
  const SERVICE: [string, (f: Fixture) => Promise<unknown>][] = [
    ["events.getEventForAdmin", (f) => events.getEventForAdmin(org, f.eventId)],
    ["events.updateEvent", (f) => events.updateEvent(org, f.eventId, { title: "Renamed" })],
    ["events.duplicateEvent", (f) => events.duplicateEvent(org, f.eventId)],
    ["events.uploadEventAttachment", (f) => events.uploadEventAttachment(org, f.eventId, new TextEncoder().encode("%PDF-1.7"), "application/pdf", "a.pdf")],
    ["events.cancelTicket", (f) => events.cancelTicket(org, f.ticketId)],
    ["events.deleteEvent", (f) => events.deleteEvent(org, f.eventId)],
    ["events.cancelEvent", (f) => events.cancelEvent(org, f.eventId)],
    ["event-attendees.listAttendees", (f) => attendees.listAttendees(org, f.eventId)],
    ["event-attendees.setTicketAttendance", (f) => attendees.setTicketAttendance(org, f.ticketId, true)],
    ["event-attendees.exportEventAttendees", (f) => attendees.exportEventAttendees(org, f.eventId)],
    ["event-messages.listEventMessages", (f) => messages.listEventMessages(org, f.eventId)],
    ["event-messages.sendEventMessage", (f) => messages.sendEventMessage(org, f.eventId, "Hello", "A note to everyone booked.")],
    ["event-messages.listSpeakerNoteRecipients", (f) => messages.listSpeakerNoteRecipients(org, f.eventId)],
    ["event-messages.eventAttendeeAudience", (f) => messages.eventAttendeeAudience(org, f.eventId)],
    ["event-messages.sendSpeakerNote", (f) => messages.sendSpeakerNote(org, f.eventId, "Programme timings", "Please arrive by 9:30.")],
    ["event-money.getEventMoney", (f) => money.getEventMoney(org, f.eventId)],
    ["event-reminders.listEventReminders", (f) => reminders.listEventReminders(org, f.eventId)],
    ["event-reminders.getEventReminderState", (f) => reminders.getEventReminderState(org, f.eventId)],
    ["event-reminders.setAttendReminder", (f) => reminders.setAttendReminder(org, f.eventId, false)],
    ["event-reminders.removeEventReminder", (f) => reminders.removeEventReminder(org, f.reminderId)],
    ["event-recordings.listRecordingsForAdmin", (f) => recordings.listRecordingsForAdmin(org, f.eventId)],
    ["event-recordings.addRecording", (f) => recordings.addRecording(org, f.eventId, { label: "Panel", url: "https://example.org/panel", visibility: "members" })],
    ["event-recordings.updateRecording", (f) => recordings.updateRecording(org, f.recordingId, { label: "Keynote, edited" })],
    ["event-recordings.removeRecording", (f) => recordings.removeRecording(org, f.recordingId)],
    ["cpd-certificates.getCertContext", (f) => cpd.getCertContext(org, f.eventId)],
    ["cpd-certificates.sendCpdCertificates", (f) => cpd.sendCpdCertificates(org, f.eventId, [bookerId], 2)],
    ["cpd-certificates.getCertFile", (f) => cpd.getCertFile(org, f.eventId, bookerId)],
    ["event-proposals.getEventProposalForm", (f) => proposals.getEventProposalForm(org, f.eventId)],
    ["event-proposals.ensureEventProposalForm", (f) => proposals.ensureEventProposalForm(org, f.eventId)],
    ["event-proposals.setProposalsCloseOn", (f) => proposals.setProposalsCloseOn(org, f.eventId, day(14))],
    ["event-proposals.listProposals", (f) => proposals.listProposals(org, f.eventId)],
    ["event-proposals.getProposal", (f) => proposals.getProposal(org, f.eventId, f.proposalId)],
    ["event-proposals.decideProposal", (f) => proposals.decideProposal(org, f.eventId, f.proposalId, { decision: "accepted" })],
    ["event-proposals.decideProposals", (f) => proposals.decideProposals(org, f.eventId, { ids: [f.proposalId], decision: "declined" })],
    ["event-proposals.addProposalToSpeakers", (f) => proposals.addProposalToSpeakers(org, f.eventId, f.proposalId)],
    ["event-proposals.linkProposalToMember", (f) => proposals.linkProposalToMember(org, f.eventId, f.proposalId)],
    ["event-proposals.proposalFile", (f) => proposals.proposalFile(org, f.eventId, f.proposalId, "no-such-key")],
    ["event-proposals.exportProposalsCsv", (f) => proposals.exportProposalsCsv(org, f.eventId)],
    ["event-proposals.deleteProposal", (f) => proposals.deleteProposal(org, f.eventId, f.proposalId)],
    ["event-proposals.deleteSpamProposal", (f) => proposals.deleteSpamProposal(org, f.eventId, f.proposalId)],
    ["conference-calls.listConferenceCalls", (f) => calls.listConferenceCalls(org, f.eventId)],
    ["conference-calls.addConferenceCall", (f) => calls.addConferenceCall(org, f.eventId, 7, "call")],
    ["conference-calls.updateConferenceCall", async (f) => calls.updateConferenceCall(org, await callOn(f), { template: "reminder" })],
    ["conference-calls.removeConferenceCall", async (f) => calls.removeConferenceCall(org, await callOn(f))],
    ["forms.getFormForBuilder", (f) => forms.getFormForBuilder(org, f.formId)],
    ["forms.addQuestion", (f) => forms.addQuestion(org, f.formId, { kind: "long_text", label: "Biography", required: true })],
    ["forms.updateQuestion", (f) => forms.updateQuestion(org, f.formId, f.questionId, { kind: "short_text", label: "Institution", required: false })],
    ["forms.reorderQuestions", (f) => forms.reorderQuestions(org, f.formId, [f.questionId])],
    ["forms.removeQuestion", (f) => forms.removeQuestion(org, f.formId, f.questionId)],
    ["venues.updateVenue", (f) => venues.updateVenue(org, f.venueId, { name: "Renamed hall" })],
    ["venues.deleteVenue", (f) => venues.deleteVenue(org, f.venueId)],
    ["site-media.describePicture", (f) => media.describePicture(org, "events", f.pictureId, "A room of people")],
  ];

  it.each(SERVICE)("%s: allowed on a conference, refused on a workshop", async (_name, run) => {
    await refused(run(other));
    await passed(run(conf));
  });

  // What the event's write does not cover. A reminder to book goes to a saved
  // view, which takes the Emails section: the organiser emails its
  // conference's own people, and is refused this on its own conference as on
  // a workshop. tests/integration/event-email-scope covers the other roles.
  const EMAILS_SECTION: [string, (f: Fixture) => Promise<unknown>][] = [
    ["event-reminders.addEventReminder", (f) => reminders.addEventReminder(org, f.eventId, "view:none", 3)],
  ];

  it.each(EMAILS_SECTION)("%s: refused on a conference as on a workshop", async (_name, run) => {
    await refused(run(other));
    await refused(run(conf));
  });

  // The same rule by name, for a caller already holding the event (sync).
  type HeldEvent = { id: string; title: string; slug: string; category: string | null };
  const RULES: [string, (e: HeldEvent) => boolean][] = [
    ["event-proposals.canReviewProposals", (e) => proposals.canReviewProposals(org, e)],
  ];

  it.each(RULES)("%s: yes on a conference, no on a workshop", (_name, rule) => {
    expect(rule({ id: conf.eventId, title: "Conference", slug: "conference", category: "conference" })).toBe(true);
    expect(rule({ id: other.eventId, title: "Workshop", slug: "workshop", category: "workshop" })).toBe(false);
  });

  it("a refused write leaves the workshop exactly as it was", async () => {
    const before = await events.getEventForAdmin(admin, other.eventId);
    await refused(events.updateEvent(org, other.eventId, { title: "Taken over", category: "conference" }));
    await refused(events.cancelEvent(org, other.eventId));
    const after = await events.getEventForAdmin(admin, other.eventId);
    expect(after!.title).toBe(before!.title);
    expect(after!.category).toBe("workshop");
    expect(after!.cancelled).toBe(false);
  });

  // ── The section-wide actions ──────────────────────────────────────────────

  it("lists the conferences and nothing else, where an Events admin sees both", async () => {
    expect((await events.listEventsForAdmin(org)).map((e) => e.id)).toEqual([conf.eventId]);
    expect((await events.listEventsForAdmin(admin)).map((e) => e.id).sort()).toEqual([conf.eventId, other.eventId].sort());
  });

  it("creates a conference whatever it is sent, and refuses any other category", async () => {
    const { id } = await events.createEvent(org, { title: "Annual Conference 2028", startsAtLocal: "2028-06-01T10:00" } as never);
    expect((await events.getEventForAdmin(org, id))!.category).toBe("conference");
    await refused(events.createEvent(org, { title: "Sneaky workshop", category: "workshop" } as never));
    const titles = (await db.select({ title: schema.events.title }).from(schema.events)).map((r) => r.title);
    expect(titles).not.toContain("Sneaky workshop");
  });

  it("cannot re-file a conference, even as uncategorised", async () => {
    await refused(events.updateEvent(org, conf.eventId, { category: "workshop" }));
    await refused(events.updateEvent(org, conf.eventId, { category: "" }));
    expect((await events.getEventForAdmin(admin, conf.eventId))!.category).toBe("conference");
    // Sending its own category back, as the editor does on every save, is fine.
    expect((await events.updateEvent(org, conf.eventId, { category: "conference", title: "Renamed" }))!.title).toBe("Renamed");
  });

  it("duplicates a conference as a conference", async () => {
    const copy = await events.duplicateEvent(org, conf.eventId);
    expect((await events.getEventForAdmin(org, copy!.id))!.category).toBe("conference");
  });

  it("reaches the shared lookups: form defaults, venues, pictures; not the reminder audiences", async () => {
    await passed(events.eventFormDefaults(org));
    await passed(media.listPictures(org, "events"));
    // Every one a saved view: the Emails section's.
    await refused(campaigns.listReminderAudiences(org));
  });

  it("is offered a picture's description only where no other kind of event shows it", async () => {
    const mine = new Map((await media.listPictures(org, "events")).map((i) => [i.id, i.describable]));
    expect(mine.get(conf.pictureId)).toBe(true);
    expect(mine.get(other.pictureId)).toBe(false);
    // The Events admin describes either.
    const theirs = new Map((await media.listPictures(admin, "events")).map((i) => [i.id, i.describable]));
    expect([theirs.get(conf.pictureId), theirs.get(other.pictureId)]).toEqual([true, true]);
    // And the service still refuses what the admin does not offer.
    await refused(media.describePicture(org, "events", other.pictureId, "A room"));
  });

  it("picks and adds any venue, and edits only one no other kind of event uses", async () => {
    const listed = await venues.listVenuesForAdmin(org);
    expect(listed.find((v) => v.id === conf.venueId)?.editable).toBe(true);
    expect(listed.find((v) => v.id === other.venueId)?.editable).toBe(false);
    expect((await venues.listVenuesForAdmin(admin)).every((v) => v.editable)).toBe(true);
    const made = await venues.createVenue(org, { name: "New hall" });
    expect(made.editable).toBe(true);
    await passed(venues.updateVenue(org, made.id, { name: "Newer hall" }));
    // Picking the workshop's venue for the conference is a pick, not an edit.
    await passed(events.updateEvent(org, conf.eventId, { venueId: other.venueId }));
  });

  it("keeps Event settings, every report but its own, and every other section shut", async () => {
    await refused(settings.updateSettings(org, { events: { committeeTicketScope: "all_events" } }));
    // Its Reports tab is the conference counts, and only those.
    expect((await reports.visibleReports(org)).map((r) => r.key)).toEqual(["conference-tickets"]);
    expect(reports.visibleExternalReports(org)).toEqual([]);
    await passed(reports.runReport(org, "conference-tickets"));
    await refused(reports.runReport(org, "membership-breakdown"));
    await refused(reports.runReport(org, "events"));
  });

  it("reads no person's record or History: its people are the conference's own", async () => {
    // No People tab, and so no History on a person record either.
    await refused(members.getMemberHistory(org, bookerId));
    await refused(members.getMemberForAdmin(org, bookerId));
    await refused(members.listMembers(org));
    // An Events admin still reads it, workshops and all.
    const theirs = await members.getMemberHistory(admin, bookerId);
    expect(theirs.map((r) => r.detail).join("|")).toContain("Spring Workshop");
  });

  it("is granted by a superadmin only, and at creation only by a superadmin", async () => {
    const [target] = await db.insert(schema.members).values({ email: "target@example.org", firstName: "Tara", lastName: "Get" }).returning({ id: schema.members.id });
    await refused(members.setMemberRole(admin, target!.id, "conference_organiser"));
    await refused(members.setMemberRole(org, target!.id, "conference_organiser"));
    expect((await members.setMemberRole(superadmin, target!.id, "conference_organiser"))!.role).toBe("conference_organiser");
    const registrar = { id: superadmin.id, role: "registration_admin" as const };
    await refused(members.createMember(registrar, { name: "Nia Newby", email: "nia@example.org", roles: ["conference_organiser"] }));
  });

  // ── The same, through HTTP ────────────────────────────────────────────────

  type Route = { name: string; mod: () => Promise<unknown>; method: string; params: (f: Fixture) => Record<string, string>; body?: (f: Fixture) => unknown; search?: string };
  const ev = (f: Fixture) => ({ id: f.eventId });
  const ROUTES: Route[] = [
    { name: "GET event", mod: () => import("../../src/pages/api/events/[id].ts"), method: "GET", params: ev },
    { name: "PATCH event", mod: () => import("../../src/pages/api/events/[id].ts"), method: "PATCH", params: ev, body: () => ({ title: "Renamed" }) },
    { name: "DELETE event", mod: () => import("../../src/pages/api/events/[id].ts"), method: "DELETE", params: ev },
    { name: "GET attendees", mod: () => import("../../src/pages/api/events/[id]/attendees.ts"), method: "GET", params: ev },
    { name: "POST attendance tick", mod: () => import("../../src/pages/api/events/[id]/attendees.ts"), method: "POST", params: ev, body: (f) => ({ ticketId: f.ticketId, attended: true }) },
    { name: "POST attendees export", mod: () => import("../../src/pages/api/events/[id]/attendees/export.ts"), method: "POST", params: ev },
    { name: "POST cancel booking", mod: () => import("../../src/pages/api/bookings/[id]/cancel.ts"), method: "POST", params: (f) => ({ id: f.ticketId }), body: () => ({}) },
    { name: "POST cancel event", mod: () => import("../../src/pages/api/events/[id]/cancel.ts"), method: "POST", params: ev, body: () => ({}) },
    { name: "POST duplicate", mod: () => import("../../src/pages/api/events/[id]/duplicate.ts"), method: "POST", params: ev },
    { name: "GET messages", mod: () => import("../../src/pages/api/events/[id]/messages.ts"), method: "GET", params: ev },
    { name: "POST message (the quick note)", mod: () => import("../../src/pages/api/events/[id]/messages.ts"), method: "POST", params: ev, body: () => ({ subject: "Hello", body: "A note." }) },
    { name: "GET attendee audience", mod: () => import("../../src/pages/api/events/[id]/messages/attendees.ts"), method: "GET", params: ev },
    { name: "GET speaker note recipients", mod: () => import("../../src/pages/api/events/[id]/messages/speakers.ts"), method: "GET", params: ev },
    { name: "POST speaker note", mod: () => import("../../src/pages/api/events/[id]/messages/speakers.ts"), method: "POST", params: ev, body: () => ({ subject: "Programme timings", body: "Please arrive by 9:30." }) },
    { name: "GET money", mod: () => import("../../src/pages/api/events/[id]/money.ts"), method: "GET", params: ev },
    { name: "GET reminders", mod: () => import("../../src/pages/api/events/[id]/reminders.ts"), method: "GET", params: ev },
    { name: "DELETE reminder", mod: () => import("../../src/pages/api/events/[id]/reminders/[reminderId].ts"), method: "DELETE", params: (f) => ({ id: f.eventId, reminderId: f.reminderId }) },
    { name: "PUT attend reminder", mod: () => import("../../src/pages/api/events/[id]/attend-reminder.ts"), method: "PUT", params: ev, body: () => ({ enabled: false }) },
    { name: "GET recordings", mod: () => import("../../src/pages/api/events/[id]/recordings.ts"), method: "GET", params: ev },
    { name: "POST recording", mod: () => import("../../src/pages/api/events/[id]/recordings.ts"), method: "POST", params: ev, body: () => ({ label: "Panel", url: "https://example.org/p", visibility: "members" }) },
    { name: "PATCH recording", mod: () => import("../../src/pages/api/events/[id]/recordings/[recordingId].ts"), method: "PATCH", params: (f) => ({ id: f.eventId, recordingId: f.recordingId }), body: () => ({ label: "Edited" }) },
    { name: "DELETE recording", mod: () => import("../../src/pages/api/events/[id]/recordings/[recordingId].ts"), method: "DELETE", params: (f) => ({ id: f.eventId, recordingId: f.recordingId }) },
    { name: "GET CPD certificates", mod: () => import("../../src/pages/api/events/[id]/cpd-certificates.ts"), method: "GET", params: ev },
    { name: "POST CPD certificates", mod: () => import("../../src/pages/api/events/[id]/cpd-certificates.ts"), method: "POST", params: ev, body: () => ({ memberIds: [bookerId], hours: 2 }) },
    { name: "GET a certificate", mod: () => import("../../src/pages/api/events/[id]/cpd-cert/[memberId].ts"), method: "GET", params: (f) => ({ id: f.eventId, memberId: bookerId }) },
    { name: "GET proposal form", mod: () => import("../../src/pages/api/events/[id]/proposal-form.ts"), method: "GET", params: ev },
    { name: "POST proposal form", mod: () => import("../../src/pages/api/events/[id]/proposal-form.ts"), method: "POST", params: ev },
    { name: "PATCH proposals close", mod: () => import("../../src/pages/api/events/[id]/proposal-form.ts"), method: "PATCH", params: ev, body: () => ({ closeOn: day(14) }) },
    { name: "GET proposals", mod: () => import("../../src/pages/api/events/[id]/proposals.ts"), method: "GET", params: ev },
    { name: "GET a proposal", mod: () => import("../../src/pages/api/events/[id]/proposals/[proposalId].ts"), method: "GET", params: (f) => ({ id: f.eventId, proposalId: f.proposalId }) },
    { name: "DELETE a proposal", mod: () => import("../../src/pages/api/events/[id]/proposals/[proposalId].ts"), method: "DELETE", params: (f) => ({ id: f.eventId, proposalId: f.proposalId }) },
    { name: "POST decision", mod: () => import("../../src/pages/api/events/[id]/proposals/[proposalId]/decision.ts"), method: "POST", params: (f) => ({ id: f.eventId, proposalId: f.proposalId }), body: () => ({ decision: "declined" }) },
    { name: "POST decisions", mod: () => import("../../src/pages/api/events/[id]/proposals/decision.ts"), method: "POST", params: ev, body: (f) => ({ ids: [f.proposalId], decision: "declined" }) },
    { name: "POST add to speakers", mod: () => import("../../src/pages/api/events/[id]/proposals/[proposalId]/speakers.ts"), method: "POST", params: (f) => ({ id: f.eventId, proposalId: f.proposalId }) },
    { name: "POST link", mod: () => import("../../src/pages/api/events/[id]/proposals/[proposalId]/link.ts"), method: "POST", params: (f) => ({ id: f.eventId, proposalId: f.proposalId }) },
    { name: "GET proposal file", mod: () => import("../../src/pages/api/events/[id]/proposals/[proposalId]/file.ts"), method: "GET", params: (f) => ({ id: f.eventId, proposalId: f.proposalId }), search: "?key=none" },
    { name: "POST proposals CSV", mod: () => import("../../src/pages/api/events/[id]/proposals/export.ts"), method: "POST", params: ev },
    { name: "GET call emails", mod: () => import("../../src/pages/api/events/[id]/proposal-calls.ts"), method: "GET", params: ev },
    { name: "POST call email", mod: () => import("../../src/pages/api/events/[id]/proposal-calls.ts"), method: "POST", params: ev, body: () => ({ offsetDays: 7, template: "call" }) },
    { name: "GET form", mod: () => import("../../src/pages/api/forms/[id].ts"), method: "GET", params: (f) => ({ id: f.formId }) },
    { name: "POST question", mod: () => import("../../src/pages/api/forms/[id]/questions.ts"), method: "POST", params: (f) => ({ id: f.formId }), body: () => ({ kind: "long_text", label: "Biography" }) },
    { name: "PUT question order", mod: () => import("../../src/pages/api/forms/[id]/questions.ts"), method: "PUT", params: (f) => ({ id: f.formId }), body: (f) => ({ ids: [f.questionId] }) },
    { name: "PATCH question", mod: () => import("../../src/pages/api/forms/[id]/questions/[questionId].ts"), method: "PATCH", params: (f) => ({ id: f.formId, questionId: f.questionId }), body: () => ({ kind: "short_text", label: "Institution" }) },
    { name: "DELETE question", mod: () => import("../../src/pages/api/forms/[id]/questions/[questionId].ts"), method: "DELETE", params: (f) => ({ id: f.formId, questionId: f.questionId }) },
    { name: "PATCH venue", mod: () => import("../../src/pages/api/venues/[id].ts"), method: "PATCH", params: (f) => ({ id: f.venueId }), body: () => ({ name: "Renamed hall" }) },
    { name: "DELETE venue", mod: () => import("../../src/pages/api/venues/[id].ts"), method: "DELETE", params: (f) => ({ id: f.venueId }) },
    { name: "PATCH picture description", mod: () => import("../../src/pages/api/events/images.ts"), method: "PATCH", params: () => ({}), body: (f) => ({ id: f.pictureId, alt: "A room" }) },
  ];

  async function status(r: Route, f: Fixture, actor: unknown): Promise<number> {
    const handler = ((await r.mod()) as Record<string, unknown>)[r.method] as (ctx: unknown) => Promise<Response>;
    const url = new URL(`http://localhost/api${r.search ?? ""}`);
    const body = r.body?.(f);
    const request = new Request(url, { method: r.method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    try {
      return (await handler({ params: r.params(f), locals: { actor }, request, url })).status;
    } catch {
      return 500;
    }
  }

  it.each(ROUTES.map((r) => [r.name, r] as const))("%s: 403 on a workshop, not on a conference", async (_name, r) => {
    expect(await status(r, other, org)).toBe(403);
    expect(await status(r, conf, org)).not.toBe(403);
  });

  it("POST reminder (a reminder to book): 403 on a conference as on a workshop", async () => {
    const r: Route = { name: "POST reminder", mod: () => import("../../src/pages/api/events/[id]/reminders.ts"), method: "POST", params: ev, body: () => ({ audienceKey: "view:none", offsetDays: 3 }) };
    expect(await status(r, other, org)).toBe(403);
    expect(await status(r, conf, org)).toBe(403);
  });

  it("uploads an attachment to a conference and is refused on a workshop before the body is read", async () => {
    const route = (await import("../../src/pages/api/events/[id]/attachments.ts")) as { POST: (ctx: unknown) => Promise<Response> };
    const post = async (eventId: string) => {
      const body = new FormData();
      body.set("file", new File([new TextEncoder().encode("%PDF-1.7\nhello")], "programme.pdf", { type: "application/pdf" }));
      return (await route.POST({ params: { id: eventId }, locals: { actor: org }, request: new Request("http://localhost/api", { method: "POST", body }) })).status;
    };
    expect(await post(other.eventId)).toBe(403);
    expect(await post(conf.eventId)).toBe(200);
  });

  it("GET /api/events carries the conferences only", async () => {
    const list = (await import("../../src/pages/api/events.ts")) as { GET: (ctx: unknown) => Promise<Response> };
    const listed = (await (await list.GET({ locals: { actor: org }, request: new Request("http://localhost/api/events") })).json()) as { events: { id: string }[] };
    expect(listed.events.map((e) => e.id)).toEqual([conf.eventId]);
  });

  it("POST /api/events makes a conference, and a workshop in the body is a 403 with nothing left behind", async () => {
    const route = (await import("../../src/pages/api/events.ts")) as { POST: (ctx: unknown) => Promise<Response> };
    const post = (body: unknown) => route.POST({ locals: { actor: org }, request: new Request("http://localhost/api/events", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
    expect((await post({ title: "Sneaky workshop", category: "workshop" })).status).toBe(403);
    const made = await post({ title: "Annual Conference 2029" });
    expect(made.status).toBe(200);
    const { id } = (await made.json()) as { id: string };
    expect((await events.getEventForAdmin(admin, id))!.category).toBe("conference");
  });

  it("every report route but its own stays shut", async () => {
    const reportRoute = (await import("../../src/pages/api/reports/[key].ts")) as { GET: (ctx: unknown) => Promise<Response> };
    const ask = async (key: string) => {
      const url = new URL(`http://localhost/api/reports/${key}`);
      return (await reportRoute.GET({ locals: { actor: org }, params: { key }, url, request: new Request(url) })).status;
    };
    expect(await ask("membership-breakdown")).toBe(403);
    expect(await ask("events")).toBe(403);
    expect(await ask("conference-tickets")).toBe(200);
  });
});
