import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

const sent: string[] = [];
/** Every message, as it was handed to the sender: who, the subject, any files. */
const messages: { to: string; subject: string; attachments?: { filename: string; content: Uint8Array }[] }[] = [];
// Spread the real module and replace only the boundary, so the recipient set,
// bulkSend and the comms rows all run for real.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: { to: string | string[]; subject: string; attachments?: { filename: string; content: Uint8Array }[] }) => {
      sent.push(String(msg.to));
      messages.push({ to: String(msg.to), subject: msg.subject, ...(msg.attachments ? { attachments: msg.attachments } : {}) });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});
vi.mock("../../src/services/ses.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/ses.js")>();
  return { ...actual, isSesConfigured: () => true, sesSendRate: async () => 1000 };
});

/**
 * FEEDBACK ON AN EVENT (services/event-feedback.ts): only the people who
 * booked answer, once; each of the three settings stores what the form told
 * the respondent (a fully anonymous answer keeps no link to its writer); the
 * email goes to the right people, once, on its day.
 */
describe.skipIf(!hasDb)("event feedback (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/event-feedback.js");
  let forms: typeof import("../../src/services/forms.js");
  let events: typeof import("../../src/services/events.js");
  let drizzle: typeof import("drizzle-orm");
  let unsub: typeof import("../../src/services/unsubscribe.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000f3", role: "events_admin" as const };
  const superadmin = { id: "00000000-0000-0000-0000-0000000000f4", role: "superadmin" as const };
  const people: Record<"ruth" | "tom" | "ann" | "max" | "kit", string> = { ruth: "", tom: "", ann: "", max: "", kit: "" };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/event-feedback.js");
    forms = await import("../../src/services/forms.js");
    events = await import("../../src/services/events.js");
    drizzle = await import("drizzle-orm");
    unsub = await import("../../src/services/unsubscribe.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    messages.length = 0;
    await db.insert(schema.members).values([
      { id: admin.id, email: "events@example.org", firstName: "Ben", lastName: "Organiser" },
      { id: superadmin.id, email: "office@example.org", firstName: "Ada", lastName: "Office" },
    ]);
    for (const [key, first] of [["ruth", "Ruth"], ["tom", "Tom"], ["ann", "Ann"], ["max", "Max"], ["kit", "Kit"]] as const) {
      const [m] = await db.insert(schema.members).values({ email: `${key}@example.org`, firstName: first, lastName: "Tester" }).returning({ id: schema.members.id });
      people[key] = m!.id;
    }
  });

  const DAY = 86_400_000;

  /**
   * A published event that ended `endedDaysAgo` days ago. Ruth and Tom came,
   * Ann was marked absent, Max cancelled; Kit never booked.
   */
  async function arrange(endedDaysAgo = 1) {
    const ev = await events.createEvent(admin, { title: "Anxiety and freedom" });
    const ends = new Date(Date.now() - endedDaysAgo * DAY);
    await db
      .update(schema.events)
      .set({ published: true, startsAt: new Date(ends.getTime() - 3 * 3600_000), endsAt: ends })
      .where(drizzle.eq(schema.events.id, ev.id));
    await db.insert(schema.eventTickets).values([
      { eventId: ev.id, memberId: people.ruth },
      { eventId: ev.id, memberId: people.tom, attended: true, attendedAt: new Date() },
      { eventId: ev.id, memberId: people.ann, attended: false, attendedAt: new Date() },
      { eventId: ev.id, memberId: people.max, cancelledAt: new Date() },
    ]);
    const [row] = await db.select({ slug: schema.events.slug }).from(schema.events).where(drizzle.eq(schema.events.id, ev.id));
    return { eventId: ev.id, slug: row!.slug };
  }

  const link = (eventId: string, memberId: string) => ({ m: memberId, t: unsub.feedbackLinkToken(memberId, eventId) });

  async function answers(eventId: string, rating = "4", recommend = "9", comment = "A good day.") {
    await svc.ensureFeedbackFormFor(eventId);
    const qs = await svc.feedbackQuestionsOf(eventId);
    const [how, rec, any] = qs as [(typeof qs)[number], (typeof qs)[number], (typeof qs)[number]];
    return { answers: { [how.id]: rating, [rec.id]: recommend, [any.id]: comment }, attended: [] as string[], sessions: {} };
  }

  it("starts every event's form from the three default questions", async () => {
    const a = await arrange();
    const formId = await svc.ensureFeedbackFormFor(a.eventId);
    const qs = await forms.activeQuestions(formId);
    expect(qs.map((q) => [q.kind, q.ratingMax])).toEqual([
      ["rating", 5],
      ["rating", 10],
      ["long_text", null],
    ]);
    // Asked again, the same form.
    expect(await svc.ensureFeedbackFormFor(a.eventId)).toBe(formId);
  });

  it("opens the form only to somebody who booked and was not marked absent, by their own link or signed in", async () => {
    const a = await arrange();
    expect((await svc.feedbackFormFor(a.slug, link(a.eventId, people.ruth)))?.state).toBe("open");
    expect((await svc.feedbackFormFor(a.slug, { sessionMemberId: people.tom }))?.state).toBe("open");
    expect((await svc.feedbackFormFor(a.slug, link(a.eventId, people.ann)))?.state).toBe("not_booked");
    expect((await svc.feedbackFormFor(a.slug, link(a.eventId, people.max)))?.state).toBe("not_booked");
    expect((await svc.feedbackFormFor(a.slug, { sessionMemberId: people.kit }))?.state).toBe("not_booked");
    // A link signed for somebody else, or no link at all, opens nothing.
    expect(await svc.feedbackFormFor(a.slug, { m: people.kit, t: unsub.feedbackLinkToken(people.ruth, a.eventId) })).toBeNull();
    expect(await svc.feedbackFormFor(a.slug, {})).toBeNull();

    expect(await svc.submitFeedback(a.eventId, link(a.eventId, people.ann), await answers(a.eventId), undefined)).toEqual({ ok: false, reason: "refused" });
    expect(await svc.submitFeedback(a.eventId, { sessionMemberId: people.kit }, await answers(a.eventId), undefined)).toEqual({ ok: false, reason: "refused" });
  });

  it("for an online event on Harbour's Zoom meeting, once Zoom's report is read only a place Zoom saw or staff ticked is asked", async () => {
    const a = await arrange();
    await db
      .update(schema.events)
      .set({ format: "online", onlinePlatform: "zoom", zoomMeetingId: "123" })
      .where(drizzle.eq(schema.events.id, a.eventId));
    // Zoom saw Kit (the read ticks them); Tom was ticked by staff; Ruth's place was never decided.
    await db.insert(schema.eventTickets).values({ eventId: a.eventId, memberId: people.kit, attended: true, attendedAt: new Date() });
    const state = async (m: string) => (await svc.feedbackFormFor(a.slug, link(a.eventId, m)))?.state;
    const asked = async () => (await svc.feedbackRecipients(a.eventId)).map((r) => r.id).sort();

    // Report not read yet: the default applies, so Ruth (undecided) is asked; Ann (marked absent) is not.
    expect(await state(people.ruth)).toBe("open");
    expect(await state(people.ann)).toBe("not_booked");
    expect(await asked()).toEqual([people.ruth, people.tom, people.kit].sort());

    await db.update(schema.events).set({ zoomReportReadAt: new Date() }).where(drizzle.eq(schema.events.id, a.eventId));
    expect(await state(people.kit)).toBe("open");
    expect(await state(people.tom)).toBe("open");
    expect(await state(people.ruth)).toBe("not_booked");
    expect(await state(people.ann)).toBe("not_booked");
    expect(await asked()).toEqual([people.tom, people.kit].sort());
    expect(await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId), undefined)).toEqual({ ok: false, reason: "refused" });
  });

  it("takes one answer from each person", async () => {
    const a = await arrange();
    expect(await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId), undefined)).toEqual({ ok: true });
    expect(await svc.submitFeedback(a.eventId, { sessionMemberId: people.ruth }, await answers(a.eventId, "1"), undefined)).toEqual({ ok: false, reason: "answered" });
    expect((await svc.feedbackFormFor(a.slug, link(a.eventId, people.ruth)))?.state).toBe("answered");
    const rows = await db.select().from(schema.eventFeedbackResponses).where(drizzle.eq(schema.eventFeedbackResponses.eventId, a.eventId));
    expect(rows).toHaveLength(1);
  });

  it("refuses an answer that leaves a required question blank, and keeps the person free to answer", async () => {
    const a = await arrange();
    const out = await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId, ""), undefined);
    expect(out.ok).toBe(false);
    expect("errors" in out).toBe(true);
    expect((await svc.feedbackFormFor(a.slug, link(a.eventId, people.ruth)))?.state).toBe("open");
  });

  it("named: the organisers see who wrote it", async () => {
    const a = await arrange();
    await svc.updateFeedbackSettings(admin, a.eventId, { anonymity: "named" });
    await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId), undefined);
    const [row] = await db.select().from(schema.eventFeedbackResponses);
    expect(row).toMatchObject({ anonymity: "named", memberId: people.ruth });
    const r = await svc.getFeedbackResults(admin, a.eventId);
    expect(r.responses[0]!.name).toBe("Ruth Tester");
    expect((await svc.exportFeedbackCsv(admin, a.eventId)).csv).toContain("Ruth Tester");
  });

  it("hidden: the organisers see no name, and a superadmin can find the writer, on the audit trail", async () => {
    const a = await arrange();
    await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId, "1", "0", "Abusive words."), undefined);
    const [row] = await db.select().from(schema.eventFeedbackResponses);
    expect(row).toMatchObject({ anonymity: "hidden", memberId: people.ruth });
    const r = await svc.getFeedbackResults(admin, a.eventId);
    expect(r.responses[0]!.name).toBeNull();
    expect(r.canFindWriter).toBe(false);
    const csv = (await svc.exportFeedbackCsv(admin, a.eventId)).csv;
    expect(csv).not.toContain("Ruth");
    await expect(svc.findFeedbackWriter(admin, a.eventId, row!.submissionId)).rejects.toThrow();
    expect((await svc.getFeedbackResults(superadmin, a.eventId)).canFindWriter).toBe(true);
    expect(await svc.findFeedbackWriter(superadmin, a.eventId, row!.submissionId)).toMatchObject({ name: "Ruth Tester" });
    const audit = await db.select().from(schema.auditLog).where(drizzle.eq(schema.auditLog.action, "event.feedback_writer_found"));
    expect(audit).toHaveLength(1);
  });

  it("fully anonymous: no link to the person is stored, and the time is kept to the day", async () => {
    const a = await arrange();
    await svc.updateFeedbackSettings(admin, a.eventId, { anonymity: "anonymous" });
    await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId), undefined);
    const [row] = await db.select().from(schema.eventFeedbackResponses);
    expect(row).toMatchObject({ anonymity: "anonymous", memberId: null });
    const [sub] = await db.select().from(schema.formSubmissions).where(drizzle.eq(schema.formSubmissions.id, row!.submissionId));
    expect(sub!.createdAt.getUTCHours() + sub!.createdAt.getUTCMinutes() + sub!.createdAt.getUTCSeconds()).toBe(0);
    // Nothing on the person's side names the submission either: who has
    // answered is a row with the event and the person, and no more.
    const respondents = await db.select().from(schema.eventFeedbackRespondents);
    expect(Object.keys(respondents[0]!).sort()).toEqual(["eventId", "memberId"]);
    await expect(svc.findFeedbackWriter(superadmin, a.eventId, row!.submissionId)).rejects.toThrow(/anonymous/);
    // And the database refuses a person on an anonymous answer.
    await expect(db.update(schema.eventFeedbackResponses).set({ memberId: people.ruth })).rejects.toThrow();
  });

  it("lets a person choose more privacy, never less", async () => {
    const a = await arrange();
    await svc.updateFeedbackSettings(admin, a.eventId, { anonymity: "hidden", letChoose: true });
    const view = await svc.feedbackFormFor(a.slug, link(a.eventId, people.ruth));
    expect(view?.state === "open" && view.options).toEqual(["hidden", "anonymous"]);
    await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId), "named");
    await svc.submitFeedback(a.eventId, link(a.eventId, people.tom), await answers(a.eventId), "anonymous");
    const rows = await db.select().from(schema.eventFeedbackResponses);
    expect(rows.map((r) => [r.memberId, r.anonymity]).sort()).toEqual(
      [
        [people.ruth, "hidden"],
        [null, "anonymous"],
      ].sort(),
    );
  });

  it("adds up the results", async () => {
    const a = await arrange();
    await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId, "5", "10", "Wonderful."), undefined);
    await svc.submitFeedback(a.eventId, link(a.eventId, people.tom), await answers(a.eventId, "2", "6", ""), undefined);
    const r = await svc.getFeedbackResults(admin, a.eventId);
    expect(r.total).toBe(2);
    expect(r.eligible).toBe(2);
    const [how, rec, comments] = r.questions;
    expect(how).toMatchObject({ kind: "rating", average: 3.5, answered: 2 });
    expect(rec).toMatchObject({ kind: "rating", recommendScore: 0 });
    expect(comments).toMatchObject({ kind: "text", answered: 1, comments: [{ text: "Wonderful.", name: null }] });
  });

  it("emails the people who came, once, on the day after", async () => {
    const a = await arrange(1);
    // Tom has already answered (signed in): he is not asked again.
    await svc.submitFeedback(a.eventId, { sessionMemberId: people.tom }, await answers(a.eventId), undefined);
    const first = await svc.runFeedbackEmails();
    expect(first.sent).toBe(1);
    expect(sent).toEqual(["ruth@example.org"]);
    // The next morning's run sends nothing more.
    await svc.runFeedbackEmails(new Date(Date.now() + DAY));
    expect(sent).toHaveLength(1);
    const admin_ = await svc.getFeedbackAdmin(admin, a.eventId);
    expect(admin_).toMatchObject({ emailStatus: "sent", recipientCount: 1 });
  });

  it("waits for the organiser's day, and sends nothing when switched off", async () => {
    const a = await arrange(1);
    await svc.updateFeedbackSettings(admin, a.eventId, { sendAfterDays: 2 });
    await svc.runFeedbackEmails();
    expect(sent).toHaveLength(0);
    await svc.runFeedbackEmails(new Date(Date.now() + DAY));
    expect(sent).toHaveLength(2);

    const b = await arrange(1);
    await svc.updateFeedbackSettings(admin, b.eventId, { emailEnabled: false });
    sent.length = 0;
    await svc.runFeedbackEmails();
    expect(sent).toHaveLength(0);
  });

  it("asks the per-session questions once for each session the person went to, and no other", async () => {
    const a = await arrange();
    const formId = await svc.ensureFeedbackFormFor(a.eventId);
    const added = await forms.addQuestion(admin, formId, { kind: "rating", label: "How was this session?", required: true, ratingMax: 5, perSession: true });
    const perQ = added.questions.find((q) => q.perSession)!;
    const after = await svc.setFeedbackSessions(admin, a.eventId, [{ label: "Workshop A: Dread" }, { label: "Workshop B: Wonder" }, { label: "Closing panel" }]);
    const [wa, wb, panel] = after.sessions as [{ id: string; label: string }, { id: string; label: string }, { id: string; label: string }];

    const view = await svc.feedbackFormFor(a.slug, link(a.eventId, people.ruth));
    expect(view?.state).toBe("open");
    if (view?.state !== "open") return;
    // The per-session question is not among the form's own, and every session is offered.
    expect(view.questions.map((q) => q.id)).not.toContain(perQ.id);
    expect(view.perSession.map((q) => q.id)).toEqual([perQ.id]);
    expect(view.sessions.map((s) => s.label)).toEqual(["Workshop A: Dread", "Workshop B: Wonder", "Closing panel"]);

    // Ruth went to A and the panel. A session she did not tick needs no answer;
    // one she ticked does.
    const base = await answers(a.eventId);
    const missing = await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), { ...base, attended: [wa.id, panel.id], sessions: { [wa.id]: { [perQ.id]: "4" } } }, undefined);
    expect(missing.ok).toBe(false);
    expect("errors" in missing && Object.keys(missing.errors)).toEqual([`s_${panel.id}_${perQ.id}`]);

    const ok = await svc.submitFeedback(
      a.eventId,
      link(a.eventId, people.ruth),
      // An answer posted for a session she did not tick is not stored.
      { ...base, attended: [wa.id, panel.id, "notasession"], sessions: { [wa.id]: { [perQ.id]: "4" }, [panel.id]: { [perQ.id]: "2" }, [wb.id]: { [perQ.id]: "5" } } },
      undefined,
    );
    expect(ok).toEqual({ ok: true });
    const children = await db.select().from(schema.eventFeedbackSessionAnswers);
    expect(children.map((c) => c.sessionLabel).sort()).toEqual(["Closing panel", "Workshop A: Dread"]);

    const r = await svc.getFeedbackResults(admin, a.eventId);
    expect(r.questions.map((q) => q.label)).not.toContain("How was this session?");
    expect(r.sessions.map((s) => [s.label, s.answered, s.questions[0]?.kind === "rating" ? s.questions[0].average : null])).toEqual([
      ["Workshop A: Dread", 1, 4],
      ["Closing panel", 1, 2],
    ]);
    const csv = (await svc.exportFeedbackCsv(admin, a.eventId)).csv;
    expect(csv.split("\n")[0]).toContain("Workshop A: Dread: How was this session?");
  });

  it("closes a week after the email: the form says so, and an answer is refused", async () => {
    const a = await arrange(1);
    const now = Date.now();
    await svc.runFeedbackEmails(new Date(now));
    const open = await svc.feedbackFormFor(a.slug, link(a.eventId, people.ruth), new Date(now + 7 * DAY));
    expect(open?.state).toBe("open");
    expect(open?.state === "open" && open.replyBy).toMatch(/^[A-Z][a-z]+day \d{1,2} [A-Z][a-z]+$/);

    const later = new Date(now + 8 * DAY);
    const closed = await svc.feedbackFormFor(a.slug, link(a.eventId, people.ruth), later);
    expect(closed?.state).toBe("closed");
    expect(await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId), undefined, later)).toEqual({ ok: false, reason: "closed" });
    expect(await db.select().from(schema.eventFeedbackResponses)).toHaveLength(0);
    expect((await svc.getFeedbackAdmin(admin, a.eventId, later)).closed).toBe(true);
  });

  it("lets the organiser choose two weeks until the email goes, then holds it", async () => {
    const a = await arrange(1);
    const before = await svc.getFeedbackAdmin(admin, a.eventId);
    const after = await svc.updateFeedbackSettings(admin, a.eventId, { openDays: 14 });
    expect(after.closesOn > before.closesOn).toBe(true);
    await expect(svc.updateFeedbackSettings(admin, a.eventId, { openDays: 10 })).rejects.toThrow();
    await svc.runFeedbackEmails();
    await expect(svc.updateFeedbackSettings(admin, a.eventId, { openDays: 7 })).rejects.toThrow(/already gone/);
  });

  it("reminds once, two days before it closes, and only those who have not answered", async () => {
    const a = await arrange(1);
    const now = Date.now();
    await svc.runFeedbackEmails(new Date(now));
    expect(sent.sort()).toEqual(["ruth@example.org", "tom@example.org"]);
    await svc.submitFeedback(a.eventId, link(a.eventId, people.tom), await answers(a.eventId), "anonymous");
    sent.length = 0;
    // Day 4: too early. Day 5 (two days before day 7): Ruth alone. Day 6: nothing more.
    await svc.runFeedbackEmails(new Date(now + 4 * DAY));
    expect(sent).toEqual([]);
    const r = await svc.runFeedbackEmails(new Date(now + 5 * DAY));
    expect(r.reminders).toBe(1);
    expect(sent).toEqual(["ruth@example.org"]);
    expect(messages.at(-1)!.subject).toContain("closes soon");
    await svc.runFeedbackEmails(new Date(now + 6 * DAY));
    expect(sent).toEqual(["ruth@example.org"]);
  });

  it("sends the organisers one report when it closes, naming only the named", async () => {
    const a = await arrange(1);
    await db.insert(schema.eventPeople).values({ role: "host" as const, eventId: a.eventId, memberId: admin.id });
    await db.insert(schema.eventTickets).values({ eventId: a.eventId, memberId: people.kit });
    await svc.updateFeedbackSettings(admin, a.eventId, { anonymity: "named", letChoose: true });
    const now = Date.now();
    await svc.runFeedbackEmails(new Date(now));
    await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId, "5", "10", "Ruth says it was wonderful."), "named");
    await svc.submitFeedback(a.eventId, link(a.eventId, people.tom), await answers(a.eventId, "3", "7", "Tom found it long."), "hidden");
    await svc.submitFeedback(a.eventId, link(a.eventId, people.kit), await answers(a.eventId, "1", "0", "Kit was unhappy."), "anonymous");
    messages.length = 0;

    // Still open on day 7: no report.
    expect((await svc.runFeedbackEmails(new Date(now + 7 * DAY))).reports).toBe(0);
    expect((await svc.runFeedbackEmails(new Date(now + 8 * DAY))).reports).toBe(1);
    const report = messages.filter((m) => m.attachments?.length);
    expect(report.map((m) => m.to)).toEqual(["events@example.org"]);
    const { allText, extractPdfText } = await import("../../src/services/pdf-text.js");
    const text = allText(await extractPdfText(report[0]!.attachments![0]!.content));
    expect(text).toContain("Ruth says it was wonderful.");
    expect(text).toContain("Ruth Tester");
    expect(text).toContain("Tom found it long.");
    expect(text).toContain("Kit was unhappy.");
    expect(text).not.toContain("Tom Tester");
    expect(text).not.toContain("Kit Tester");
    expect(text).toContain("Name hidden");
    expect(text).toContain("Anonymous");

    // Once: the next run sends nothing.
    expect((await svc.runFeedbackEmails(new Date(now + 9 * DAY))).reports).toBe(0);
    expect(messages.filter((m) => m.attachments?.length)).toHaveLength(1);
  });

  it("sends the report to the Events admins when the event has no organiser", async () => {
    const a = await arrange(1);
    await db.insert(schema.memberRoles).values({ memberId: admin.id, role: "events_admin" });
    const now = Date.now();
    await svc.runFeedbackEmails(new Date(now));
    await svc.submitFeedback(a.eventId, link(a.eventId, people.ruth), await answers(a.eventId), undefined);
    messages.length = 0;
    await svc.runFeedbackEmails(new Date(now + 8 * DAY));
    expect(messages.filter((m) => m.attachments?.length).map((m) => m.to)).toEqual(["events@example.org"]);
  });

  it("does not email about an event that ended long ago", async () => {
    await arrange(10);
    await svc.runFeedbackEmails();
    expect(sent).toHaveLength(0);
  });
});
