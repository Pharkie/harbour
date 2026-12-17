import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

// Storage reads STORAGE_DIR once, at module load: point it at scratch before
// any service is imported, so stored files can be looked for (and missed).
const STORAGE = mkdtempSync(join(tmpdir(), "harbour-proposals-"));
process.env.STORAGE_DIR = STORAGE;

const hasDb = await testDbAvailable();

/**
 * PROPOSING A SESSION (docs/conference-proposals.md): what the database
 * keeps when somebody proposes, what the receipt says, who can add a guest
 * proposal to a membership, and that an erasure and an export both reach a
 * proposal whose answers hold no member id.
 */
describe.skipIf(!hasDb)("proposing a session (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let svc: typeof import("../../src/services/event-proposals.js");
  let forms: typeof import("../../src/services/forms.js");
  let events: typeof import("../../src/services/events.js");
  let drizzle: typeof import("drizzle-orm");
  let format: typeof import("../../src/lib/format.js");

  const admin = { id: "00000000-0000-0000-0000-0000000000f3", role: "events_admin" as const };
  let member: { id: string; role: "member" };
  let other: { id: string; role: "member" };

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    svc = await import("../../src/services/event-proposals.js");
    forms = await import("../../src/services/forms.js");
    events = await import("../../src/services/events.js");
    drizzle = await import("drizzle-orm");
    format = await import("../../src/lib/format.js");
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    await db.insert(schema.members).values({ id: admin.id, email: "events@example.org", firstName: "Ben", lastName: "Organiser" });
    const [m] = await db.insert(schema.members).values({ email: "ruth@example.org", firstName: "Ruth", lastName: "Adebayo" }).returning({ id: schema.members.id });
    const [o] = await db.insert(schema.members).values({ email: "tom@example.org", firstName: "Tom", lastName: "Whitfield" }).returning({ id: schema.members.id });
    member = { id: m!.id, role: "member" };
    other = { id: o!.id, role: "member" };
  });

  const day = (offset: number, from = new Date()) => format.londonDayKey(new Date(from.getTime() + offset * 86_400_000));

  /** A published conference with a call open for a week, and three questions. */
  async function arrange() {
    const ev = await events.createEvent(admin, { title: "Annual Conference 2027" });
    await db.update(schema.events).set({ published: true, startsAt: new Date(Date.now() + 60 * 86_400_000) }).where(drizzle.eq(schema.events.id, ev.id));
    const { formId } = await svc.ensureEventProposalForm(admin, ev.id);
    await forms.addQuestion(admin, formId, { kind: "long_text", label: "Programme biography", required: true });
    await forms.addQuestion(admin, formId, { kind: "one_choice", label: "Ideal format", required: true, choices: [{ label: "45 minutes" }, { label: "90 minutes" }] });
    const f = await forms.addQuestion(admin, formId, { kind: "file", label: "Supporting paper", fileTypes: ["pdf"], maxFiles: 2 });
    await svc.setProposalsCloseOn(admin, ev.id, day(7));
    const [bio, format_, paper] = f.questions as [(typeof f.questions)[number], (typeof f.questions)[number], (typeof f.questions)[number]];
    const [slug] = await db.select({ slug: schema.events.slug }).from(schema.events).where(drizzle.eq(schema.events.id, ev.id));
    return { eventId: ev.id, slug: slug!.slug, formId, bio, format: format_, paper };
  }

  const pdf = (name = "paper.pdf") => new File([new TextEncoder().encode("%PDF-1.7\nhello")], name, { type: "application/pdf" });

  type Arranged = Awaited<ReturnType<typeof arrange>>;
  /** The post a filled form makes, as FormData would give it. */
  function post(a: Arranged, over: Record<string, (string | File)[]> = {}) {
    const entries: Record<string, (string | File)[]> = {
      title: ["The silence between us"],
      summary: ["Silence, read as a conversation of its own."],
      sessionKind: ["workshop"],
      [`q_${a.bio.id}`]: ["Ruth is an existential psychotherapist in Leeds."],
      [`q_${a.format.id}`]: [a.format.choices[0]!.id],
      [`q_${a.paper.id}`]: [pdf()],
      ...over,
    };
    return (name: string) => entries[name] ?? [];
  }
  const guest = { name: ["Ruth Adebayo"], email: ["Ruth.Adebayo@Example.org"] };

  /** Files stored for one form. Storage outlives resetDb, so a test looks
   *  only at its own form's folder. */
  const stored = (formId: string) => (existsSync(join(STORAGE, "forms", formId)) ? readdirSync(join(STORAGE, "forms", formId)) : []);
  const proposalRow = async (id: string) => (await db.select().from(schema.eventProposals).where(drizzle.eq(schema.eventProposals.id, id)))[0];

  it("keeps a guest's core on the proposal and their answers, file and all, in the submission", async () => {
    const a = await arrange();
    const r = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, guest) });
    if (!r.ok) throw new Error(JSON.stringify(r));

    const p = await proposalRow(r.proposalId);
    expect(p).toMatchObject({ memberId: null, guestName: "Ruth Adebayo", guestEmail: "ruth.adebayo@example.org", title: "The silence between us", sessionKind: "workshop" });
    const answers = await forms.readSubmission(p!.submissionId);
    expect(answers.map((x) => x.label)).toEqual(["Programme biography", "Ideal format", "Supporting paper"]);
    const file = answers[2]!.value as { files: { key: string; name: string; type: string }[] };
    expect(file.files).toEqual([expect.objectContaining({ name: "paper.pdf", type: "application/pdf" })]);
    expect(file.files[0]!.key).toMatch(new RegExp(`^forms/${a.formId}/[0-9a-f-]{36}\\.pdf$`));
    expect(existsSync(join(STORAGE, file.files[0]!.key)), "the file is in storage").toBe(true);
  });

  it("proposes a signed-in member as their own record, never as what they typed", async () => {
    const a = await arrange();
    const r = await svc.submitProposal({ eventId: a.eventId, actor: member, getAll: post(a, { name: ["Somebody Else"], email: ["else@example.org"] }) });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(await proposalRow(r.proposalId)).toMatchObject({ memberId: member.id, guestName: null, guestEmail: null });
  });

  it("refuses the whole post, field by field, and stores nothing, when anything is wrong", async () => {
    const a = await arrange();
    const disguised = new File([new TextEncoder().encode("<html><script>alert(1)</script>")], "paper.pdf", { type: "application/pdf" });
    const r = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, { ...guest, email: ["not-an-address"], [`q_${a.bio.id}`]: [""], [`q_${a.paper.id}`]: [disguised] }) });
    expect(r).toEqual({
      ok: false,
      reason: "invalid",
      errors: { email: "That doesn’t look like an email address.", [`q_${a.bio.id}`]: "Answer this question.", [`q_${a.paper.id}`]: "Upload PDF only." },
    });
    expect(await db.select().from(schema.eventProposals)).toHaveLength(0);
    expect(await db.select().from(schema.formSubmissions)).toHaveLength(0);
    expect(stored(a.formId), "no file kept from a refused post").toEqual([]);
  });

  it("closes itself after its last day, and shows nothing before it has one", async () => {
    const a = await arrange();
    // Two days on from the closing day's 7, not one: across the autumn clock
    // change, 24 hours from just after midnight is still the same London day.
    const after = new Date(Date.now() + 9 * 86_400_000);
    expect(await svc.submitProposal({ eventId: a.eventId, actor: member, getAll: post(a) }, after)).toEqual({ ok: false, reason: "closed" });
    expect((await svc.publicCall(a.slug, after))?.state).toBe("closed");
    expect((await svc.publicCall(a.slug))?.state).toBe("open");
    expect((await svc.proposalPostGate(a.eventId))?.maxBytes).toBe(2 * 30 * 1024 * 1024 + 1024 * 1024);

    await svc.setProposalsCloseOn(admin, a.eventId, null);
    expect(await svc.publicCall(a.slug), "no closing day, no call").toBeNull();
    await expect(svc.setProposalsCloseOn(admin, a.eventId, "2027-02-30")).rejects.toThrow("Choose a date.");
    await expect(svc.setProposalsCloseOn(other, a.eventId, day(3))).rejects.toThrow();
  });

  it("tells a guest from an address that is nobody's only that it arrived", async () => {
    const a = await arrange();
    const stranger = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, { name: ["Anya Kowalczyk"], email: ["anya@example.org"] }) });
    if (!stranger.ok) throw new Error(JSON.stringify(stranger));
    const plain = await svc.sendProposalReceipt(stranger.proposalId);
    expect(plain).toMatchObject({ key: "proposal-received-guest", to: "anya@example.org", sent: false, subject: "Your proposal for Annual Conference 2027" });
    expect(plain!.claimUrl).toBeUndefined();
    expect(plain!.text).toContain("We’ve received your proposal for Annual Conference 2027.");
    // 🛑 Nothing the guest typed: the form is public and the address is typed,
    // so a copy would be the Society sending anybody's words to anybody.
    for (const typed of ["Anya", "The silence between us", "Silence, read as", "Ruth is an existential", "45 minutes", "paper.pdf", "Programme biography"]) {
      expect(plain!.text, typed).not.toContain(typed);
      expect(plain!.html, typed).not.toContain(typed);
    }
    // The service footer names no account, because a guest has none.
    expect(plain!.text, "a guest's receipt mentions no account").not.toMatch(/account/i);
    expect(await db.select().from(schema.eventProposalClaims), "no link for an address nobody holds").toHaveLength(0);
  });

  it("sends a member a copy of every answer", async () => {
    const a = await arrange();
    const mine = await svc.submitProposal({ eventId: a.eventId, actor: member, getAll: post(a) });
    if (!mine.ok) throw new Error(JSON.stringify(mine));
    const receipt = await svc.sendProposalReceipt(mine.proposalId);
    expect(receipt).toMatchObject({ key: "proposal-received", to: "ruth@example.org" });
    expect(receipt!.text).toContain("Dear Ruth,\n\nHere is a copy of your proposal.");
    for (const line of ["Summary\nSilence, read as a conversation of its own.", "Programme biography\nRuth is an existential psychotherapist in Leeds.", "Ideal format\n45 minutes", "Supporting paper\npaper.pdf"]) {
      expect(receipt!.text).toContain(line);
    }
  });

  it("greets a guest from a member's address who types a title by the first name after it", async () => {
    const a = await arrange();
    const dr = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, { name: ["Dr Ruth Adebayo"], email: ["ruth@example.org"] }) });
    if (!dr.ok) throw new Error(JSON.stringify(dr));
    const receipt = await svc.sendProposalReceipt(dr.proposalId);
    expect(receipt!.key).toBe("proposal-received-claim");
    expect(receipt!.text).toContain("Dear Ruth,\n\n");
  });

  it("adds a guest proposal to a membership only for the member signed in, through the receipt's link, once", async () => {
    const a = await arrange();
    const r = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, { name: ["Ruth A"], email: ["RUTH@example.org"] }) });
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(await proposalRow(r.proposalId), "the address alone links nothing").toMatchObject({ memberId: null, guestEmail: "ruth@example.org" });

    const receipt = await svc.sendProposalReceipt(r.proposalId);
    expect(receipt!.key).toBe("proposal-received-claim");
    expect(receipt!.text).toContain("Add this proposal to my membership: ");
    const token = receipt!.claimUrl!.split("/proposals/claim/")[1]!;

    expect(await svc.claimProposal(null, token)).toMatchObject({ state: "sign_in", title: "The silence between us" });
    expect(await svc.claimProposal(other, token)).toMatchObject({ state: "other_account" });
    expect(await proposalRow(r.proposalId), "a different account links nothing").toMatchObject({ memberId: null });

    expect(await svc.claimProposal(member, token)).toMatchObject({ state: "claimed", eventTitle: "Annual Conference 2027" });
    expect(await proposalRow(r.proposalId)).toMatchObject({ memberId: member.id, guestName: null, guestEmail: null });
    expect(await svc.claimProposal(member, token), "their own second visit").toMatchObject({ state: "claimed" });
    expect(await svc.claimProposal(other, token), "spent for anybody else").toEqual({ state: "invalid" });
    expect(await svc.claimProposal(member, "not-a-token")).toEqual({ state: "invalid" });
  });

  it("lets a receipt's link expire", async () => {
    const a = await arrange();
    const r = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, { name: ["Ruth"], email: ["ruth@example.org"] }) });
    if (!r.ok) throw new Error(JSON.stringify(r));
    const token = (await svc.sendProposalReceipt(r.proposalId))!.claimUrl!.split("/proposals/claim/")[1]!;
    expect(await svc.claimProposal(member, token, new Date(Date.now() + svc.CLAIM_TTL_MS + 60_000))).toEqual({ state: "invalid" });
    expect(await proposalRow(r.proposalId)).toMatchObject({ memberId: null });
  });

  it("an erasure takes a member's proposals, their answers and their files, and leaves a guest's alone", async () => {
    const a = await arrange();
    const mine = await svc.submitProposal({ eventId: a.eventId, actor: member, getAll: post(a) });
    const theirs = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, guest) });
    if (!mine.ok || !theirs.ok) throw new Error("arrange");
    const { submissionId } = (await proposalRow(mine.proposalId))!;
    const [myFile] = (await forms.readSubmission(submissionId)).flatMap((x) => ("files" in x.value ? x.value.files : []));

    const erase = await import("../../src/services/member-erase.js");
    const superadmin = { id: admin.id, role: "superadmin" as const };
    const inventory = await erase.eraseInventory(superadmin, member.id);
    expect(inventory!.deleted).toContainEqual({ label: "1 conference proposal", count: 1 });
    expect(inventory!.deleted).toContainEqual({ label: "1 uploaded file", count: 1 });

    expect(await erase.eraseMember(superadmin, member.id, "Ruth Adebayo")).toEqual({ ok: true });
    expect(await proposalRow(mine.proposalId)).toBeUndefined();
    expect(await forms.readSubmission(submissionId), "the answers went with it").toEqual([]);
    expect(existsSync(join(STORAGE, myFile!.key)), "and the file").toBe(false);
    expect(await proposalRow(theirs.proposalId), "a guest's proposal from another address is nobody's record to erase").toBeDefined();
  });

  it("🛑 an erasure and an export also take a proposal sent signed-out under the person's own address", async () => {
    const a = await arrange();
    const own = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, { name: ["Ruth A"], email: [" Ruth@Example.org "] }) });
    if (!own.ok) throw new Error("arrange");
    const { submissionId } = (await proposalRow(own.proposalId))!;
    const [file] = (await forms.readSubmission(submissionId)).flatMap((x) => ("files" in x.value ? x.value.files : []));

    const superadmin = { id: admin.id, role: "superadmin" as const };
    const { exportMemberRecord } = await import("../../src/services/member-export.js");
    const exported = JSON.parse((await exportMemberRecord(superadmin, member.id))!.json) as { proposals: { title: string; sentSignedOutAs?: string }[] };
    expect(exported.proposals.map((p) => p.title)).toEqual(["The silence between us"]);
    expect(exported.proposals[0]).toMatchObject({ sentSignedOutAs: "Ruth A" });

    const erase = await import("../../src/services/member-erase.js");
    const deleted = (await erase.eraseInventory(superadmin, member.id))!.deleted;
    expect(deleted).toContainEqual({ label: "1 conference proposal", count: 1 });
    expect(deleted).toContainEqual({ label: 'Sent signed-out under their address: "The silence between us" by Ruth A', count: null });
    expect(await erase.eraseMember(superadmin, member.id, "Ruth Adebayo")).toEqual({ ok: true });
    expect(await proposalRow(own.proposalId)).toBeUndefined();
    expect(await forms.readSubmission(submissionId)).toEqual([]);
    expect(existsSync(join(STORAGE, file!.key))).toBe(false);
  });

  const staff = { id: admin.id, role: "superadmin" as const };

  async function guestProposal(a: Arranged, email = " Ruth@Example.org ", title = "Before the change") {
    const r = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, { name: ["Ruth A"], email: [email], title: [title] }) });
    if (!r.ok) throw new Error("arrange");
    return r.proposalId;
  }

  it("keeps unclaimed proposals, answers and files with the survivor through two merges, even before the receipt runs", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    const { submissionId } = (await proposalRow(id))!;
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    const [middle] = await db.insert(schema.members).values({ email: "middle@example.org", firstName: "R", lastName: "A" }).returning();
    await mergeMembers(staff, middle!.id, member.id);
    await mergeMembers(staff, other.id, middle!.id);
    expect(await proposalRow(id)).toMatchObject({ guestRecordId: other.id, memberId: null, guestName: "Ruth A" });
    expect(await svc.memberProposalHistory(staff, other.id)).toEqual([]);
    expect(await svc.proposalsForExport(other.id)).toMatchObject([{ title: "Before the change", sentSignedOutAs: "Ruth A" }]);
    const erase = await import("../../src/services/member-erase.js");
    const inventory = await erase.eraseInventory(staff, other.id);
    expect(inventory!.deleted).toContainEqual({ label: 'Sent signed-out under their address: "Before the change" by Ruth A', count: null });
    const [next] = await db.insert(schema.members).values({ email: "ruth@example.org", firstName: "Someone", lastName: "Else" }).returning();
    const later = await guestProposal(a, "ruth@example.org", "After the change");
    expect(await svc.proposalsForExport(next!.id)).toMatchObject([{ title: "After the change" }]);
    expect(stored(a.formId)).toHaveLength(2);
    expect(await erase.eraseMember(staff, other.id, "Tom Whitfield")).toEqual({ ok: true });
    expect(await proposalRow(id)).toBeUndefined();
    expect(await forms.readSubmission(submissionId)).toEqual([]);
    expect(stored(a.formId)).toHaveLength(1);
    expect(await proposalRow(later)).toBeDefined();
  });

  it("a staff correction cannot give the next holder a proposal, a claim, or its queued emails", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    const token = (await svc.sendProposalReceipt(id))!.claimUrl!.split("/proposals/claim/")[1]!;
    const { decidedAt } = await svc.decideProposal(admin, a.eventId, id, { decision: "accepted" });
    const { updateMember } = await import("../../src/services/members-update.js");
    await updateMember(staff, member.id, { email: "new@example.org" });
    await updateMember(staff, other.id, { email: "ruth@example.org" });
    expect(await svc.proposalsForExport(other.id)).toEqual([]);
    expect(await svc.memberProposalHoldings(other.id)).toMatchObject({ count: 0 });
    expect(await svc.claimProposal(other, token)).toEqual({ state: "invalid" });
    expect(await svc.sendProposalReceipt(id)).toBeNull();
    expect(await svc.sendProposalDecision(id, decidedAt!)).toBeNull();
    const fresh = await guestProposal(a, "tom@example.org", "Another proposal");
    await expect(svc.decideProposal(admin, a.eventId, id, { decision: "declined" })).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.decideProposals(admin, a.eventId, { ids: [id, fresh], decision: "declined" })).rejects.toMatchObject({ code: "invalid" });
    expect((await proposalRow(fresh))!.decision).toBeNull();
    expect((await svc.getProposal(admin, a.eventId, id)).match).toBeNull();
    await expect(svc.linkProposalToMember(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.addProposalToSpeakers(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await updateMember(staff, other.id, { email: "elsewhere@example.org" });
    expect(await proposalRow(id)).toMatchObject({ memberId: null, guestRecordId: member.id });
    expect(await svc.claimProposal(member, token)).toMatchObject({ state: "claimed" });
    expect(await proposalRow(id)).toMatchObject({ memberId: member.id, guestRecordId: null });
  });

  async function privacySelection(memberId: string, reference = "1234") {
    const { peopleByIds } = await import("../../src/services/people-lookup.js");
    const [person] = await peopleByIds(staff, [memberId]);
    if (!person) throw new Error("arrange");
    return { memberId: person.id, name: person.name, email: person.email, verified: true, reference };
  }

  const putOnPrivacyHold = (id: string) =>
    db.update(schema.eventProposals).set({ guestReviewRequired: true, guestManualOnly: true }).where(drizzle.eq(schema.eventProposals.id, id));

  const privacyAudits = () =>
    db.select().from(schema.auditLog).where(drizzle.eq(schema.auditLog.action, "event.proposal_privacy_resolved"));

  it("resolves a held proposal for the verified person's export and erasure without giving them authorship or contact", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    const fresh = await guestProposal(a, "guest@example.org", "Another proposal");
    const token = (await svc.sendProposalReceipt(id))!.claimUrl!.split("/proposals/claim/")[1]!;
    const { decidedAt } = await svc.decideProposal(admin, a.eventId, id, { decision: "accepted" });
    await putOnPrivacyHold(id);
    const { submissionId } = (await proposalRow(id))!;
    const [file] = (await forms.readSubmission(submissionId)).flatMap((x) => ("files" in x.value ? x.value.files : []));
    const selection = await privacySelection(other.id);
    const bulkDecline = { ids: [fresh, id], decision: "declined" };

    expect(await svc.getProposal(staff, a.eventId, id)).toMatchObject({ privacyReview: "held", canResolvePrivacy: true, match: null });
    expect(await svc.getProposal(admin, a.eventId, id)).toMatchObject({ privacyReview: "held", canResolvePrivacy: false, match: null });
    expect((await svc.listProposals(admin, a.eventId)).proposals).toContainEqual(expect.objectContaining({ id, privacyReview: "held" }));
    expect(await svc.proposalsForExport(member.id)).toEqual([]);
    expect(await svc.proposalsForExport(other.id)).toEqual([]);
    expect(await svc.memberProposalHoldings(other.id)).toMatchObject({ count: 0 });
    await expect(svc.deleteSpamProposal(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.deleteProposal(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.decideProposals(admin, a.eventId, bulkDecline)).rejects.toMatchObject({ code: "invalid" });
    expect(await proposalRow(fresh)).toMatchObject({ decision: null });

    expect(await svc.resolveProposalPrivacy(staff, a.eventId, id, selection)).toMatchObject({
      privacyReview: "resolved",
      canResolvePrivacy: false,
      match: null,
      proposer: { memberId: null, name: "Ruth A", email: "ruth@example.org" },
    });
    expect((await svc.listProposals(admin, a.eventId)).proposals).toContainEqual(expect.objectContaining({ id, privacyReview: "resolved" }));
    expect(await proposalRow(id)).toMatchObject({ memberId: null, guestRecordId: other.id, guestReviewRequired: false, guestManualOnly: false });
    expect(await svc.memberProposalHistory(staff, other.id)).toEqual([]);
    expect(await svc.proposalsForExport(member.id)).toEqual([]);
    expect(await svc.proposalsForExport(other.id)).toMatchObject([{ title: "Before the change", sentSignedOutAs: "Ruth A" }]);
    expect(await svc.memberProposalHoldings(other.id)).toMatchObject({ count: 1, submissionIds: [submissionId], fileKeys: [file!.key] });

    expect(await svc.claimProposal(member, token)).toEqual({ state: "invalid" });
    expect(await svc.sendProposalReceipt(id)).toBeNull();
    expect(await svc.sendProposalDecision(id, decidedAt!)).toBeNull();
    await expect(svc.linkProposalToMember(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.addProposalToSpeakers(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.decideProposal(admin, a.eventId, id, { decision: "declined" })).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.deleteSpamProposal(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.deleteProposal(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.decideProposals(admin, a.eventId, bulkDecline)).rejects.toMatchObject({ code: "invalid" });
    expect(await proposalRow(fresh)).toMatchObject({ decision: null });
    expect(await proposalRow(id)).toMatchObject({ decision: "accepted" });
    expect(await db.select().from(schema.eventPeople)).toEqual([]);

    const audits = await privacyAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actorId: staff.id });
    expect(audits[0]!.detail).toEqual({ eventId: a.eventId, proposalId: id, memberId: other.id, reference: selection.reference });
    expect(audits[0]!.subjectLabel ?? "").not.toMatch(/Ruth A|Tom Whitfield|@|Before the change/);

    const { eraseMember } = await import("../../src/services/member-erase.js");
    expect(await eraseMember(staff, other.id, selection.name)).toEqual({ ok: true });
    expect(await proposalRow(id)).toBeUndefined();
    expect(await forms.readSubmission(submissionId)).toEqual([]);
    expect(existsSync(join(STORAGE, file!.key))).toBe(false);
    expect(await proposalRow(fresh)).toBeDefined();
  });

  it("excludes competing reviews and erasure while the same inventory is in use", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    await putOnPrivacyHold(id);
    const selection = await privacySelection(other.id);
    const { eraseMember } = await import("../../src/services/member-erase.js");
    await svc.withProposalPrivacyLock(other.id.toUpperCase(), async () => {
      await expect(svc.resolveProposalPrivacy(staff, a.eventId, id, selection)).rejects.toMatchObject({ code: "invalid" });
      await expect(eraseMember(staff, other.id, selection.name)).rejects.toMatchObject({ code: "invalid" });
      expect(await proposalRow(id)).toMatchObject({ guestReviewRequired: true, guestRecordId: null });
      expect(await privacyAudits()).toEqual([]);
    });
    await svc.resolveProposalPrivacy(staff, a.eventId, id, selection);
    expect(await eraseMember(staff, other.id, selection.name)).toEqual({ ok: true });
    expect(await proposalRow(id)).toBeUndefined();
  });

  it("requires a signed-in reviewer with People write and the current verified details of a live target", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    const selection = await privacySelection(other.id);
    const { SECTION_COVERS } = await import("../../src/lib/capabilities.js");
    const key = { ...staff, viaKey: { id: staff.id, name: "Office integration", grants: { ...SECTION_COVERS.people.write, events: "edit" as const } } };
    const secretary = { id: staff.id, role: "registration_admin" as const };
    await expect(svc.resolveProposalPrivacy(staff, a.eventId, id, selection)).rejects.toMatchObject({ code: "invalid" });
    await putOnPrivacyHold(id);

    expect(await svc.getProposal(key, a.eventId, id)).toMatchObject({ privacyReview: "held", canResolvePrivacy: false });
    for (const actor of [null, admin, secretary, other, key, { role: staff.role }]) {
      await expect(svc.resolveProposalPrivacy(actor, a.eventId, id, selection)).rejects.toMatchObject({ code: "forbidden" });
    }
    for (const incorrect of [
      { verified: false },
      { reference: "" },
      { reference: "0" },
      { reference: "1234567890123" },
      { name: "Another person" },
      { email: "another@example.org" },
      { memberId: member.id },
    ]) {
      await expect(svc.resolveProposalPrivacy(staff, a.eventId, id, { ...selection, ...incorrect })).rejects.toMatchObject({ code: "invalid" });
    }

    const target = drizzle.eq(schema.members.id, other.id);
    await db.update(schema.members).set({ email: "changed@example.org" }).where(target);
    await expect(svc.resolveProposalPrivacy(staff, a.eventId, id, selection)).rejects.toMatchObject({ code: "invalid" });
    await db.update(schema.members).set({ filingState: "archived" }).where(target);
    await expect(svc.resolveProposalPrivacy(staff, a.eventId, id, await privacySelection(other.id))).rejects.toMatchObject({ code: "invalid" });

    expect(await proposalRow(id)).toMatchObject({ guestReviewRequired: true, guestRecordId: null, memberId: null });
    expect(await privacyAudits()).toEqual([]);
  });

  it("accepts only one competing resolution and revokes an old receipt even for the selected person", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    const token = (await svc.sendProposalReceipt(id))!.claimUrl!.split("/proposals/claim/")[1]!;
    await putOnPrivacyHold(id);

    const [selection, competing] = await Promise.all([privacySelection(member.id), privacySelection(other.id, "5678")]);
    const results = await Promise.allSettled([
      svc.resolveProposalPrivacy(staff, a.eventId, id, selection),
      svc.resolveProposalPrivacy(staff, a.eventId, id, competing),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: "invalid" }) })]);
    const chosen = results[0]?.status === "fulfilled" ? selection : competing;
    expect(await proposalRow(id)).toMatchObject({ guestRecordId: chosen.memberId, memberId: null });
    await expect(svc.resolveProposalPrivacy(staff, a.eventId, id, chosen)).rejects.toMatchObject({ code: "invalid" });

    // Force a second scenario to choose the very person named by the old token.
    const sameTargetId = await guestProposal(a);
    const sameTargetToken = (await svc.sendProposalReceipt(sameTargetId))!.claimUrl!.split("/proposals/claim/")[1]!;
    await putOnPrivacyHold(sameTargetId);
    await svc.resolveProposalPrivacy(staff, a.eventId, sameTargetId, selection);
    expect(await svc.claimProposal(member, token)).toEqual({ state: "invalid" });
    expect(await svc.claimProposal(member, sameTargetToken)).toEqual({ state: "invalid" });
    expect(await db.select().from(schema.eventProposalClaims)).toEqual([]);
    expect(await privacyAudits()).toHaveLength(2);
  });

  it("retains a guest match at confirmation, never on an unconfirmed email request", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    await db.update(schema.members).set({ emailVerifiedAt: new Date() }).where(drizzle.eq(schema.members.id, member.id));
    const { requestEmailChange, confirmEmailChange } = await import("../../src/services/email-change.js");
    const request = await requestEmailChange(member.id, "new@example.org");
    if (!request.ok) throw new Error("arrange");
    expect((await proposalRow(id))!.guestRecordId).toBeNull();
    expect(await confirmEmailChange(member, request.path.split("/confirm-email/")[1]!)).toMatchObject({ state: "changed" });
    expect(await svc.proposalsForExport(member.id)).toMatchObject([{ sentSignedOutAs: "Ruth A" }]);
    expect(await svc.memberProposalHoldings(member.id)).toMatchObject({ count: 1 });
  });

  async function replayDataStep(migration: string) {
    const file = readFileSync(join(import.meta.dirname, "../../src/db/migrations", migration), "utf8");
    await db.execute(drizzle.sql.raw(file.split("--> statement-breakpoint").at(-1)!));
  }

  it("holds an old guest proposal with only a genuine merge note, even when the next holder changes address", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    await mergeMembers(staff, other.id, member.id);
    // A legacy merge, before the trigger, with no receipt and no new holder yet.
    await db.update(schema.eventProposals).set({ guestRecordId: null });
    const later = await guestProposal(a, "ruth@example.org", "After the merge");
    await replayDataStep("20261216T231951_proposal_guest_review.sql");
    expect(await proposalRow(id)).toMatchObject({ guestReviewRequired: true, guestRecordId: null, memberId: null });
    expect((await proposalRow(later))!.guestReviewRequired).toBe(false);
    expect(await svc.proposalsForExport(other.id)).toEqual([]);
    const [next] = await db.insert(schema.members).values({ email: "ruth@example.org", firstName: "Another", lastName: "Person" }).returning();
    expect(await svc.proposalsForExport(next!.id)).toEqual([]);
    expect(await svc.sendProposalReceipt(id)).toBeNull();
    await expect(svc.linkProposalToMember(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    await db.update(schema.members).set({ email: "another@example.org" }).where(drizzle.eq(schema.members.id, next!.id));
    expect((await proposalRow(id))!.guestRecordId).toBeNull();
    const { eraseMember } = await import("../../src/services/member-erase.js");
    expect(await eraseMember(staff, next!.id, "Another Person")).toEqual({ ok: true });
    expect(await proposalRow(id)).toBeDefined();
    expect(await proposalRow(later)).toBeDefined();
  });

  it("taking a vacant address later cannot inherit a guest submission, even through another email change", async () => {
    const a = await arrange();
    const id = await guestProposal(a, "vacant@example.org");
    const { decidedAt } = await svc.decideProposal(admin, a.eventId, id, { decision: "accepted", note: "For the proposer only" });
    const [next] = await db.insert(schema.members).values({ email: "vacant@example.org", firstName: "Another", lastName: "Person" }).returning();
    expect(await svc.proposalsForExport(next!.id)).toEqual([]);
    expect(await svc.memberProposalHoldings(next!.id)).toMatchObject({ count: 0 });
    expect((await svc.sendProposalReceipt(id))!.key).toBe("proposal-received-guest");
    expect(await svc.sendProposalDecision(id, decidedAt!)).toBeNull();
    await expect(svc.decideProposal(admin, a.eventId, id, { decision: "declined" })).rejects.toMatchObject({ code: "invalid" });
    await expect(svc.addProposalToSpeakers(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    expect(await db.select().from(schema.eventPeople)).toEqual([]);
    await db.update(schema.members).set({ email: "changed@example.org" }).where(drizzle.eq(schema.members.id, next!.id));
    await db.update(schema.members).set({ email: "vacant@example.org" }).where(drizzle.eq(schema.members.id, other.id));
    expect(await svc.proposalsForExport(next!.id)).toEqual([]);
    expect(await svc.proposalsForExport(other.id)).toEqual([]);
    // A reviewer who saw the first match cannot link its replacement.
    expect(await proposalRow(id)).toMatchObject({ guestReviewRequired: true, guestRecordId: null, memberId: null });
    await expect(svc.linkProposalToMember(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    expect(await svc.memberProposalHoldings(other.id)).toMatchObject({ count: 0 });
  });

  it("erasing the first later account prevents a stale review linking its replacement", async () => {
    const a = await arrange();
    const id = await guestProposal(a, "vacant@example.org");
    const [next] = await db.insert(schema.members).values({ email: "vacant@example.org", firstName: "Another", lastName: "Person" }).returning();
    const { eraseMember } = await import("../../src/services/member-erase.js");
    expect(await eraseMember(staff, next!.id, "Another Person")).toEqual({ ok: true });
    await db.update(schema.members).set({ email: "vacant@example.org" }).where(drizzle.eq(schema.members.id, other.id));
    expect(await proposalRow(id)).toMatchObject({ guestReviewRequired: true, guestRecordId: null, memberId: null });
    await expect(svc.linkProposalToMember(admin, a.eventId, id)).rejects.toMatchObject({ code: "invalid" });
    expect(await svc.proposalsForExport(other.id)).toEqual([]);
  });

  it("a reviewer can still link a guest who joins and keeps the address", async () => {
    const a = await arrange();
    const id = await guestProposal(a, "joining@example.org");
    await db.update(schema.members).set({ email: "joining@example.org" }).where(drizzle.eq(schema.members.id, other.id));
    expect((await svc.linkProposalToMember(admin, a.eventId, id)).proposer.memberId).toBe(other.id);
    expect(await svc.memberProposalHoldings(other.id)).toMatchObject({ count: 1 });
  });

  it("creating a speaker contact from the proposal preserves only that guest’s queued decision", async () => {
    const a = await arrange();
    const id = await guestProposal(a, "speaker@example.org");
    const unrelated = await guestProposal(a, "speaker@example.org", "Unrelated submission");
    const { decidedAt } = await svc.decideProposal(admin, a.eventId, id, { decision: "accepted" });
    await svc.addProposalToSpeakers(admin, a.eventId, id);
    expect(await svc.sendProposalDecision(id, decidedAt!)).toMatchObject({ key: "proposal-accepted", to: "speaker@example.org" });
    expect((await proposalRow(id))!.memberId).toBeNull();
    expect((await proposalRow(unrelated))!.guestManualOnly).toBe(true);
  });

  it("an older app linking the proposal clears the guest reference before an unrelated cascade", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    await db.update(schema.members).set({ email: "new@example.org" }).where(drizzle.eq(schema.members.id, member.id));
    expect((await proposalRow(id))!.guestRecordId).toBe(member.id);
    // The previous version knows nothing about guest_record_id.
    await db.update(schema.eventProposals).set({ memberId: other.id, guestName: null, guestEmail: null }).where(drizzle.eq(schema.eventProposals.id, id));
    expect((await proposalRow(id))!.guestRecordId).toBeNull();
    await db.delete(schema.members).where(drizzle.eq(schema.members.id, member.id));
    expect(await proposalRow(id)).toMatchObject({ memberId: other.id });
    expect(await svc.proposalsForExport(other.id)).toMatchObject([{ title: "Before the change" }]);
  });

  it("recovers a former address from an unambiguous receipt, never a merge note or the next person with that address", async () => {
    const a = await arrange();
    const id = await guestProposal(a);
    await svc.sendProposalReceipt(id);
    const withoutReceipt = await guestProposal(a, "unknown@example.org");
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    await mergeMembers(staff, other.id, member.id);
    await db.insert(schema.memberNotes).values({ memberId: other.id, author: "Merge", body: `Merged in duplicate record: Ruth A <unknown@example.org> (was id ${member.id}).` });
    const [next] = await db.insert(schema.members).values({ email: "ruth@example.org", firstName: "Another", lastName: "Person" }).returning();
    // Replay just the data step against the state before the trigger existed.
    await db.update(schema.eventProposals).set({ guestRecordId: null });
    await replayDataStep("20261216T223834_proposal_guest_record.sql");
    await replayDataStep("20261216T231951_proposal_guest_review.sql");
    expect((await proposalRow(id))!.guestRecordId).toBe(other.id);
    expect(await proposalRow(withoutReceipt)).toMatchObject({ guestRecordId: null, guestReviewRequired: false });
    expect(await svc.proposalsForExport(next!.id)).toEqual([]);
    expect(await svc.memberProposalHoldings(other.id)).toMatchObject({ count: 1 });
  });

  it("a member's export carries each proposal with every answer as it was given", async () => {
    const a = await arrange();
    const r = await svc.submitProposal({ eventId: a.eventId, actor: member, getAll: post(a) });
    if (!r.ok) throw new Error(JSON.stringify(r));
    // A later reword does not change what they answered.
    await forms.updateQuestion(admin, a.formId, a.bio.id, { kind: "long_text", label: "Your biography", required: true });

    const { exportMemberRecord } = await import("../../src/services/member-export.js");
    const file = await exportMemberRecord({ id: admin.id, role: "superadmin" }, member.id);
    const data = JSON.parse(file!.json) as { proposals: { event: string; title: string; sessionKind: string; answers: { question: string; answer: string }[] }[] };
    expect(data.proposals).toEqual([
      expect.objectContaining({
        event: "Annual Conference 2027",
        title: "The silence between us",
        sessionKind: "workshop",
        answers: [
          { question: "Programme biography", kind: "long_text", answer: "Ruth is an existential psychotherapist in Leeds." },
          { question: "Ideal format", kind: "one_choice", answer: "45 minutes" },
          { question: "Supporting paper", kind: "file", answer: "paper.pdf" },
        ],
      }),
    ]);
  });

  it("an event with proposals cannot be deleted, and deleting the proposal takes its answers and files", async () => {
    const a = await arrange();
    const r = await svc.submitProposal({ eventId: a.eventId, actor: null, getAll: post(a, guest) });
    if (!r.ok) throw new Error(JSON.stringify(r));
    await db.update(schema.events).set({ published: false }).where(drizzle.eq(schema.events.id, a.eventId));
    expect(await events.deleteEvent(admin, a.eventId)).toEqual({ ok: false, reason: "has_proposals" });

    await expect(svc.deleteProposal(other, a.eventId, r.proposalId)).rejects.toThrow();
    expect(stored(a.formId)).toHaveLength(1);
    expect(await svc.deleteProposal(admin, a.eventId, r.proposalId)).toBe(true);
    expect(stored(a.formId)).toEqual([]);
    expect(await db.select().from(schema.formSubmissions)).toHaveLength(0);
    expect(await events.deleteEvent(admin, a.eventId)).toEqual({ ok: true });
  });
});
