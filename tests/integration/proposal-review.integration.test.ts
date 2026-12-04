import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load: point it at scratch first.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-review-"));

const hasDb = await testDbAvailable();

/**
 * REVIEWING PROPOSALS (docs/conference-proposals.md, PR 3): who may, and what
 * accept, decline, Add to speakers, Link, a file and the CSV do to the
 * database. The permission rule is asserted through the API route as well as
 * the service, because the route is what a member could call directly.
 */
describe.skipIf(!hasDb)("reviewing proposals (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/event-proposals.js");
  let forms: typeof import("../../src/services/forms.js");
  let events: typeof import("../../src/services/events.js");
  let listRoute: typeof import("../../src/pages/api/events/[id]/proposals.js");
  let drizzle: typeof import("drizzle-orm");
  let format: typeof import("../../src/lib/format.js");
  let caps: typeof import("../../src/lib/capabilities.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000f4", role: "events_admin" as const };
  let organiser: { id: string; role: "member" };
  let plain: { id: string; role: "member" };
  let proposer: { id: string; role: "member" };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/event-proposals.js");
    forms = await import("../../src/services/forms.js");
    events = await import("../../src/services/events.js");
    listRoute = await import("../../src/pages/api/events/[id]/proposals.js");
    drizzle = await import("drizzle-orm");
    format = await import("../../src/lib/format.js");
    caps = await import("../../src/lib/capabilities.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "events@example.org", firstName: "Eve", lastName: "Events" });
    const add = async (email: string, first: string, last: string) =>
      (await db.insert(schema.members).values({ email, firstName: first, lastName: last }).returning({ id: schema.members.id }))[0]!.id;
    organiser = { id: await add("ben@example.org", "Ben", "Organiser"), role: "member" };
    plain = { id: await add("pat@example.org", "Pat", "Plain"), role: "member" };
    proposer = { id: await add("dana@example.org", "Dana", "Whitfield"), role: "member" };
    // Ben holds the committee's Conference Organiser position and no role,
    // which grants nothing; Pat is a plain member.
    const [conf] = await db.insert(schema.committeePositions).values({ title: "Conference Organiser", grouping: "exec" }).returning({ id: schema.committeePositions.id });
    await db.insert(schema.committeeAppointments).values([{ positionId: conf!.id, memberId: organiser.id }]);
  });

  const day = (offset: number) => format.londonDayKey(new Date(Date.now() + offset * 86_400_000));

  async function arrange() {
    const ev = await events.createEvent(admin, { title: "Society Annual Conference 2027" });
    await db.update(schema.events).set({ published: true, startsAt: new Date(Date.now() + 60 * 86_400_000) }).where(drizzle.eq(schema.events.id, ev.id));
    const { formId } = await svc.ensureEventProposalForm(admin, ev.id);
    await forms.addQuestion(admin, formId, { kind: "long_text", label: "Programme biography, 150 to 200 words", required: true });
    const f = await forms.addQuestion(admin, formId, { kind: "file", label: "Supporting paper", fileTypes: ["pdf"], maxFiles: 1 });
    await svc.setProposalsCloseOn(admin, ev.id, day(7));
    const [bio, paper] = f.questions as [(typeof f.questions)[number], (typeof f.questions)[number]];
    return { eventId: ev.id, formId, bio, paper };
  }
  type Arranged = Awaited<ReturnType<typeof arrange>>;

  const pdf = () => new File([new TextEncoder().encode("%PDF-1.7\nhello")], "paper.pdf", { type: "application/pdf" });
  async function propose(a: Arranged, who: { actor?: { id: string; role: "member" }; name?: string; email?: string }, title = "The silence between us") {
    const entries: Record<string, (string | File)[]> = {
      title: [title],
      summary: ["Silence, read as a conversation of its own."],
      sessionKind: ["workshop"],
      [`q_${a.bio.id}`]: ["An existential psychotherapist in Leeds."],
      [`q_${a.paper.id}`]: [pdf()],
      ...(who.name ? { name: [who.name] } : {}),
      ...(who.email ? { email: [who.email] } : {}),
    };
    const r = await svc.submitProposal({ eventId: a.eventId, actor: who.actor ?? null, getAll: (n) => entries[n] ?? [] });
    if (!r.ok) throw new Error(JSON.stringify(r));
    return r.proposalId;
  }
  const row = async (id: string) => (await db.select().from(schema.eventProposals).where(drizzle.eq(schema.eventProposals.id, id)))[0]!;
  /** A minimal APIContext for a route: params and the signed-in actor. */
  const ctx = (params: Record<string, string>, actor: unknown) => ({ params, locals: { actor }, request: new Request("http://localhost/api") }) as never;

  it("lets a superadmin and an Events admin review, and no other staff role", async () => {
    const a = await arrange();
    const id = await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" });
    for (const role of caps.STAFF_ROLES) {
      const res = (await listRoute.GET(ctx({ id: a.eventId }, { id: admin.id, role }))) as Response;
      expect(res.status, role).toBe(role === "superadmin" || role === "events_admin" ? 200 : 403);
      if (res.status === 200) expect(((await res.json()) as { proposals: { id: string }[] }).proposals.map((p) => p.id)).toEqual([id]);
    }
  });

  it("opens a proposal with every answer from its snapshot, the core first", async () => {
    const a = await arrange();
    const id = await propose(a, { actor: proposer });
    await forms.updateQuestion(admin, a.formId, a.bio.id, { kind: "long_text", label: "Your biography", required: true });
    const p = await svc.getProposal(admin, a.eventId, id);
    expect(p.proposer).toEqual({ name: "Dana Whitfield", email: "dana@example.org", memberId: proposer.id });
    expect(p.summary).toBe("Silence, read as a conversation of its own.");
    expect(p.answers.map((x) => x.label)).toEqual(["Programme biography, 150 to 200 words", "Supporting paper"]);
    expect(p.answers[1]!.files[0]).toMatchObject({ name: "paper.pdf" });
  });

  it("accepts with a note, emails it, and sends only the latest when the decision changes before the queue runs", async () => {
    const a = await arrange();
    const id = await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" });
    const t1 = new Date(Date.now() - 60_000);
    const accepted = await svc.decideProposal(admin, a.eventId, id, { decision: "accepted", note: "  See you in March.  " }, t1);
    expect(accepted).toMatchObject({ decision: "accepted", decisionNote: "See you in March.", decidedBy: "Eve Events" });

    const first = await svc.sendProposalDecision(id, t1.toISOString());
    expect(first).toMatchObject({ key: "proposal-accepted", to: "rhea@example.org" });
    expect(first!.text).toContain("Dear Rhea,");
    expect(first!.text).toContain("See you in March.");

    const t2 = new Date();
    await svc.decideProposal(admin, a.eventId, id, { decision: "declined", note: "" }, t2);
    expect(await svc.sendProposalDecision(id, t1.toISOString()), "the overtaken accept is not sent").toBeNull();
    const second = await svc.sendProposalDecision(id, t2.toISOString());
    expect(second).toMatchObject({ key: "proposal-declined" });
    expect((await row(id)).decisionNote).toBeNull();

    await expect(svc.decideProposal(admin, a.eventId, id, { decision: "maybe" })).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.decideProposal(admin, a.eventId, id, { decision: "accepted", note: "x".repeat(4001) })).rejects.toMatchObject({ code: "invalid" });
  });

  it("decides several at once: each proposer is emailed their own, and one already so decided is left alone", async () => {
    const a = await arrange();
    const rhea = await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" }, "The silence between us");
    const tom = await propose(a, { name: "Tom Whitfield", email: "tom@example.org" }, "Freedom after Sartre");
    const dana = await propose(a, { actor: proposer }, "Boredom in the consulting room");
    const t0 = new Date(Date.now() - 60_000);
    await svc.decideProposal(admin, a.eventId, dana, { decision: "declined", note: "Earlier." }, t0);
    // Another event's proposal, its id slipped into the list.
    const b = await arrange();
    const elsewhere = await propose(b, { name: "Pat Elsewhere", email: "pat.elsewhere@example.org" });

    for (const actor of [plain, organiser]) {
      await expect(svc.decideProposals(actor, a.eventId, { ids: [rhea, tom], decision: "declined" })).rejects.toMatchObject({ code: "forbidden" });
    }
    await expect(svc.decideProposals(admin, a.eventId, { ids: [], decision: "declined" })).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.decideProposals(admin, a.eventId, { ids: [rhea], decision: "maybe" })).rejects.toMatchObject({ code: "invalid" });

    const t1 = new Date();
    const r = await svc.decideProposals(admin, a.eventId, { ids: [rhea, tom, dana, elsewhere, "not-an-id"], decision: "declined", note: "  Many more proposals than places.  " }, t1);
    expect(r.decided).toBe(2);
    expect(r.list.proposals.map((p) => [p.title, p.decision])).toEqual(
      expect.arrayContaining([
        ["The silence between us", "declined"],
        ["Freedom after Sartre", "declined"],
        ["Boredom in the consulting room", "declined"],
      ]),
    );
    for (const [id, to, first] of [
      [rhea, "rhea@example.org", "Dear Rhea,"],
      [tom, "tom@example.org", "Dear Tom,"],
    ] as const) {
      expect(await row(id)).toMatchObject({ decision: "declined", decisionNote: "Many more proposals than places.", decidedBy: admin.id });
      const sent = await svc.sendProposalDecision(id, t1.toISOString());
      expect(sent, `the email for ${to}`).toMatchObject({ key: "proposal-declined", to });
      expect(sent!.text).toContain(first);
      expect(sent!.text).toContain("Many more proposals than places.");
    }
    // Dana's was declined already: untouched, and nothing new to send.
    expect(await row(dana)).toMatchObject({ decisionNote: "Earlier." });
    expect((await row(dana)).decidedAt!.toISOString()).toBe(t0.toISOString());
    expect(await svc.sendProposalDecision(dana, t1.toISOString())).toBeNull();
    // Another event's proposal is not this event's to decide.
    expect((await row(elsewhere)).decision).toBeNull();
  });

  it("adds an accepted member to the linked people and an accepted guest as a guest speaker, once each", async () => {
    const a = await arrange();
    const mine = await propose(a, { actor: proposer }, "Anxiety as a teacher");
    const theirs = await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" });
    await expect(svc.addProposalToSpeakers(admin, a.eventId, mine)).rejects.toMatchObject({ code: "invalid" });

    for (const id of [mine, theirs]) await svc.decideProposal(admin, a.eventId, id, { decision: "accepted" });
    await db.update(schema.events).set({ speakers: [{ name: "Elske van Dijken", bio: "", imageId: null }] }).where(drizzle.eq(schema.events.id, a.eventId));
    for (let i = 0; i < 2; i++) {
      expect((await svc.addProposalToSpeakers(admin, a.eventId, mine)).inSpeakers).toBe(true);
      expect((await svc.addProposalToSpeakers(admin, a.eventId, theirs)).inSpeakers).toBe(true);
    }
    // Both on the people list: the member as herself, the guest billed as she proposed.
    const [rhea] = await db.select({ id: schema.members.id }).from(schema.members).where(drizzle.eq(schema.members.email, "rhea@example.org"));
    const people = await db.select().from(schema.eventPeople).where(drizzle.eq(schema.eventPeople.eventId, a.eventId));
    expect(people.map((p) => [p.memberId, p.role, p.name]).sort()).toEqual(
      [
        [proposer.id, "speaker", null],
        [rhea!.id, "speaker", "Rhea Adebanjo"],
      ].sort(),
    );
    // Her record is filed as made by the reviewer who added her, once.
    const added = await db.select().from(schema.auditLog).where(drizzle.eq(schema.auditLog.action, "member.created"));
    expect(added.map((r) => [r.subjectId, r.actorId])).toEqual([[rhea!.id, admin.id]]);
    const [ev] = await db.select({ speakers: schema.events.speakers }).from(schema.events).where(drizzle.eq(schema.events.id, a.eventId));
    // The guest is her row, the person her address found; the older speaker
    // stays exactly as stored, without one, the only free text.
    expect(ev!.speakers!.map((s) => [s.name, s.email])).toEqual([["Elske van Dijken", undefined]]);
  });

  it("keeps a guest added to the speakers as a speaker once Link makes the proposal a member's, and never adds them twice", async () => {
    const a = await arrange();
    const id = await propose(a, { name: "Dana W", email: "DANA@example.org" });
    await svc.decideProposal(admin, a.eventId, id, { decision: "accepted" });
    expect((await svc.addProposalToSpeakers(admin, a.eventId, id)).inSpeakers).toBe(true);

    const linked = await svc.linkProposalToMember(admin, a.eventId, id);
    expect(linked.proposer.memberId).toBe(proposer.id);
    // "Speaker" stays, so "Add to speakers" does not come back.
    expect(linked.inSpeakers).toBe(true);
    expect((await svc.listProposals(admin, a.eventId)).proposals.find((p) => p.id === id)!.inSpeakers).toBe(true);

    // A press from a screen drawn before the link adds nobody: she is on the
    // people list once, as the guest she was added as.
    await svc.addProposalToSpeakers(admin, a.eventId, id);
    const people = await db.select().from(schema.eventPeople).where(drizzle.eq(schema.eventPeople.eventId, a.eventId));
    expect(people.map((p) => [p.memberId, p.name])).toEqual([[proposer.id, "Dana W"]]);
    const [ev] = await db.select({ speakers: schema.events.speakers }).from(schema.events).where(drizzle.eq(schema.events.id, a.eventId));
    expect(ev!.speakers).toEqual([]);
  });

  it("shows a guest whose address is a member's, and Link makes it that member's proposal", async () => {
    const a = await arrange();
    const match = await propose(a, { name: "Dana W", email: "DANA@example.org" });
    const stranger = await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" }, "Another");
    const list = await svc.listProposals(admin, a.eventId);
    expect(list.proposals.find((p) => p.id === match)!.match).toEqual({ memberId: proposer.id, name: "Dana Whitfield" });
    expect(list.proposals.find((p) => p.id === stranger)!.match).toBeNull();

    await expect(svc.linkProposalToMember(admin, a.eventId, stranger)).rejects.toMatchObject({ code: "invalid" });
    const linked = await svc.linkProposalToMember(admin, a.eventId, match);
    expect(linked.proposer).toEqual({ name: "Dana Whitfield", email: "dana@example.org", memberId: proposer.id });
    expect(linked.match).toBeNull();
    expect(await row(match)).toMatchObject({ memberId: proposer.id, guestName: null, guestEmail: null });
  });

  it("marks a proposal as spam and deletes it with its answers and files, sending nothing, for the reviewers only", async () => {
    const a = await arrange();
    const spam = await propose(a, { name: "Best Prices", email: "offers@example.org" }, "Cheap watches");
    const keep = await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" });
    const key = (await svc.getProposal(admin, a.eventId, spam)).answers[1]!.files[0]!.key;
    const storage = await import("../../src/services/storage.js");
    expect(await storage.getObject(key), "arrange: the file is stored").not.toBeNull();
    // A decision already queued: the proposal going must stop its email too.
    const t1 = new Date();
    await svc.decideProposal(admin, a.eventId, spam, { decision: "declined" }, t1);

    for (const actor of [plain, organiser, null]) {
      await expect(svc.deleteSpamProposal(actor, a.eventId, spam)).rejects.toMatchObject({ code: "forbidden" });
    }
    const other = await arrange();
    await expect(svc.deleteSpamProposal(admin, other.eventId, spam), "another event's address").rejects.toMatchObject({ code: "not_found" });

    const route = await import("../../src/pages/api/events/[id]/proposals/[proposalId]/spam.js");
    const res = (await route.POST(ctx({ id: a.eventId, proposalId: spam }, admin))) as Response;
    expect(res.status).toBe(200);

    expect(await db.select().from(schema.eventProposals).where(drizzle.eq(schema.eventProposals.id, spam))).toHaveLength(0);
    expect(await storage.getObject(key), "and its file with it").toBeNull();
    expect(await svc.sendProposalDecision(spam, t1.toISOString()), "the queued decline finds nothing to send").toBeNull();
    expect((await svc.listProposals(admin, a.eventId)).proposals.map((p) => p.id)).toEqual([keep]);
    const audit = await db.select().from(schema.auditLog).where(drizzle.eq(schema.auditLog.action, "event.proposal_spam_deleted"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: admin.id, subjectLabel: "Society Annual Conference 2027" });
    expect(audit[0]!.detail).toMatchObject({ eventId: a.eventId, proposal: "Cheap watches" });
  });

  it("serves a file its answers name, and nothing else", async () => {
    const a = await arrange();
    const id = await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" });
    const other = await propose(a, { name: "Tom Whitfield", email: "tom@example.org" }, "Other");
    const key = (await svc.getProposal(admin, a.eventId, id)).answers[1]!.files[0]!.key;
    const f = await svc.proposalFile(admin, a.eventId, id, key);
    expect(new TextDecoder().decode(f.bytes)).toContain("%PDF");
    expect(f.name).toBe("paper.pdf");
    await expect(svc.proposalFile(admin, a.eventId, other, key), "another proposal's file").rejects.toMatchObject({ code: "not_found" });
  });

  it("downloads a CSV with a column per question, and records who took it", async () => {
    const a = await arrange();
    await propose(a, { name: "Rhea Adebanjo", email: "rhea@example.org" });
    const out = await svc.exportProposalsCsv(admin, a.eventId);
    expect(out.count).toBe(1);
    expect(out.csv.split("\n")[0]).toBe('Sent,Decision,Session title,Session kind,Name,Email,Member,Summary,Note,"Programme biography, 150 to 200 words",Supporting paper');
    expect(out.csv).toContain("Rhea Adebanjo,rhea@example.org,No");
    const audit = await db.select().from(schema.auditLog).where(drizzle.eq(schema.auditLog.action, "export.event_proposals"));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actorId).toBe(admin.id);
  });

  // Every guest speaker on an upcoming event has an email.
  it("refuses to save an upcoming event while ANY guest speaker lacks an email, an older one included, and never shows it publicly", async () => {
    const a = await arrange(); // sixty days out
    const older = { name: "Elske van Dijken", bio: "Founder.", imageId: null };
    await db.update(schema.events).set({ speakers: [older] }).where(drizzle.eq(schema.events.id, a.eventId));

    // The older guest, untouched, is refused: there is no excusing her now.
    await expect(events.updateEvent(admin, a.eventId, { speakers: [older] })).rejects.toMatchObject({ code: "invalid", message: "Add an email address for Elske van Dijken." });
    await expect(events.updateEvent(admin, a.eventId, { speakers: [older, { name: "Rhea Adebanjo", bio: "", imageId: null, email: "rhea@example.org" }] })).rejects.toMatchObject({
      code: "invalid",
      message: "Add an email address for Elske van Dijken.",
    });
    // Moving the dates is a save of the programme's event too, to a day still ahead.
    await expect(events.updateEvent(admin, a.eventId, { startsAtLocal: `${day(90)}T09:30` })).rejects.toMatchObject({ code: "invalid" });
    // A save that carries neither (the Tickets region, here the capacity) is not refused over it.
    await expect(events.updateEvent(admin, a.eventId, { capacity: 120 })).resolves.toBeTruthy();
    const [unchanged] = await db.select({ speakers: schema.events.speakers }).from(schema.events).where(drizzle.eq(schema.events.id, a.eventId));
    expect(unchanged!.speakers).toEqual([older]);

    const saved = await events.updateEvent(admin, a.eventId, {
      speakers: [
        { ...older, email: "elske@example.org" },
        { name: "Rhea Adebanjo", bio: "", imageId: null, email: " Rhea@Example.org " },
      ],
    });
    // Each now a person, from the address (services/events.ts, `saveGuestSpeakers`).
    expect(saved!.speakers).toEqual([
      { ...older, email: "elske@example.org", personId: expect.any(String) },
      { name: "Rhea Adebanjo", bio: "", imageId: null, email: "rhea@example.org", personId: expect.any(String) },
    ]);

    const [ev] = await db.select({ slug: schema.events.slug }).from(schema.events).where(drizzle.eq(schema.events.id, a.eventId));
    const pub = await events.getEventBySlug(ev!.slug);
    expect(pub!.speakers.map((sp) => sp.name)).toEqual(["Elske van Dijken", "Rhea Adebanjo"]);
    expect(JSON.stringify(pub)).not.toContain("rhea@example.org");
    expect(JSON.stringify(pub)).not.toContain("elske@example.org");
  });

  it("leaves a PAST event as it is: an older guest without an email still saves, a guest added or changed still needs one", async () => {
    const a = await arrange();
    const older = { name: "Elske van Dijken", bio: "Founder.", imageId: null };
    await db
      .update(schema.events)
      .set({ speakers: [older], startsAt: new Date(Date.now() - 30 * 86_400_000), endsAt: new Date(Date.now() - 30 * 86_400_000 + 3_600_000) })
      .where(drizzle.eq(schema.events.id, a.eventId));

    await expect(events.updateEvent(admin, a.eventId, { speakers: [older, { name: "Rhea Adebanjo", bio: "", imageId: null }] })).rejects.toMatchObject({
      code: "invalid",
      message: "Add an email address for Rhea Adebanjo.",
    });
    await expect(events.updateEvent(admin, a.eventId, { speakers: [{ ...older, bio: "Changed." }] })).rejects.toMatchObject({ code: "invalid" });
    const saved = await events.updateEvent(admin, a.eventId, { title: "Society Annual Conference 2025", speakers: [older, { name: "Rhea Adebanjo", bio: "", imageId: null, email: "rhea@example.org" }] });
    // The guests with a person come first, then the free text.
    expect(saved!.speakers).toEqual([{ name: "Rhea Adebanjo", bio: "", imageId: null, email: "rhea@example.org", personId: expect.any(String) }, older]);
  });

  it("gives a key the proposers' names and addresses only with Name and email", async () => {
    const a = await arrange();
    const guest = await propose(a, { name: "Dana Whitfield", email: "dana@example.org" });
    await propose(a, { actor: proposer }, "Being and time again");
    const keyed = (grants: Record<string, string>) => ({ ...admin, viaKey: { id: "k", name: "Claude", grants } });
    const bare = keyed({ events: "edit" });
    const list = await svc.listProposals(bare, a.eventId);
    for (const p of list.proposals) expect(p.proposer).toMatchObject({ name: null, email: null });
    expect(list.proposals.find((p) => p.id === guest)!.match).toMatchObject({ memberId: proposer.id, name: null });
    expect((await svc.getProposal(bare, a.eventId, guest)).proposer).toMatchObject({ name: null, email: null });
    expect((await svc.decideProposal(bare, a.eventId, guest, { decision: "accepted" })).proposer).toMatchObject({ name: null, email: null });
    const csv = (await svc.exportProposalsCsv(bare, a.eventId)).csv;
    expect(csv).not.toContain("dana@example.org");
    expect(csv).not.toContain("Whitfield");
    const named = await svc.listProposals(keyed({ events: "edit", "person.basic": "read" }), a.eventId);
    expect(named.proposals.find((p) => p.id === guest)!.proposer).toMatchObject({ name: "Dana Whitfield", email: "dana@example.org" });
  });
});
