import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";
import { ORG_NAME } from "../../src/lib/org.js";

// 🛑 Set BEFORE services/storage.ts is imported: it reads STORAGE_DIR once, at
// load. The letter test uploads a file.
process.env.STORAGE_DIR = mkdtempSync(join(tmpdir(), "harbour-supervisor-link-"));

const hasDb = await testDbAvailable();

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];
let emailLive = true;
/** SES answers, and refuses: email is on, this one send did not go. */
let sendRefused = false;

// The real services above the SES boundary; only the send is replaced, so the
// "was it actually emailed" decision in issueSupervisorConfirmation runs for real.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => emailLive,
    sendEmail: async (msg: Sent) => {
      if (!emailLive) return { ok: false, reason: "not_configured" };
      if (sendRefused) return { ok: false, reason: "send_failed" };
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

// A supervisor's confirmation, linked to the supervisor's own member record.
// The link is made when the supervisor confirms from the
// link EMAILED to an address that is a member's current email, never from the
// typed address alone; the officer sees a link only when it could not be
// emailed, and a confirmation through it names nobody; editing a confirmed
// supervision's hours, dates or email puts it back to awaiting and asks again;
// it shows at both ends to People-write staff only; it travels in both members'
// exports; and erasing either member removes it.
describe.skipIf(!hasDb)("supervision confirmed by a member (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/accreditation.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let exporter: typeof import("../../src/services/member-export.js");
  let eraser: typeof import("../../src/services/member-erase.js");
  let eq: typeof import("drizzle-orm").eq;

  const BASE = "https://harbour.test";

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/accreditation.js");
    schema = await import("../../src/db/schema/index.js");
    exporter = await import("../../src/services/member-export.js");
    eraser = await import("../../src/services/member-erase.js");
    ({ eq } = await import("drizzle-orm"));
  });
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
    emailLive = true;
    sendRefused = false;
  });
  afterAll(async () => resetDb());

  async function person(email: string, firstName: string, lastName: string, role: "member" | "registration_admin" | "registration_officer" | "superadmin" | "events_admin" | "emails_admin" = "member") {
    const [m] = await db.insert(schema.members).values({ email, firstName, lastName, fullName: `${firstName} ${lastName}` }).returning();
    return { id: m!.id, role, name: `${firstName} ${lastName}` };
  }

  /** A supervisee with a draft renewal naming one supervisor at `typed`. */
  async function supervisee(email: string, typed: string | null, supervisorName = "Dr Sup") {
    const me = await person(email, "Sue", email.split("@")[0]!);
    const [sub] = await db.insert(schema.accreditationSubmissions).values({ memberId: me.id, year: 2026, status: "draft", feeAmountPennies: 5500 }).returning();
    const [arr] = await db
      .insert(schema.supervisionArrangements)
      .values({ submissionId: sub!.id, setting: "private", supervisorName, supervisorEmail: typed, fromDate: "2025-06-01", toDate: "2026-05-31", totalHours: 30, frequency: "fortnightly" })
      .returning();
    return { ...me, actor: { id: me.id, role: "member" as const }, submissionId: sub!.id, arrangementId: arr!.id };
  }

  const row = async (id: string) => (await db.select().from(schema.supervisionArrangements).where(eq(schema.supervisionArrangements.id, id)))[0]!;
  const tokenOf = async (id: string) => (await row(id)).confirmationToken!;

  it("links the confirmation to the member whose address the link was emailed to, ignoring case", async () => {
    const sup = await person("frances@example.org", "Frances", "Whitlock");
    const s = await supervisee("ada@example.org", "  Frances@Example.ORG ");
    const res = await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
    expect(res?.emailed).toBe(true);
    expect(sent).toHaveLength(1);
    expect((await row(s.arrangementId)).confirmationSentTo).toBe("Frances@Example.ORG");

    expect(await svc.confirmByToken(await tokenOf(s.arrangementId))).toBe(true);
    const after = await row(s.arrangementId);
    expect(after.confirmedAt).not.toBeNull();
    expect(after.confirmedByMemberId).toBe(sup.id);
    expect(after.confirmedByLinkedAt?.getTime()).toBe(after.confirmedAt?.getTime());
    // Spent with the token: nothing about the send outlives the confirmation.
    expect(after.confirmationSentTo).toBeNull();
    expect(after.confirmationToken).toBeNull();
  });

  describe("the officer's Email for approval", () => {
    const officerActor = async () => ({ id: (await person("officer@example.org", "Reg", "Officer", "registration_officer")).id, role: "registration_officer" as const });

    it("gives the officer no link when it was emailed", async () => {
      await person("frances@example.org", "Frances", "Whitlock");
      const s = await supervisee("ada@example.org", "frances@example.org");
      const res = await svc.requestSupervisorConfirmation(await officerActor(), s.arrangementId, { baseUrl: BASE });
      expect(res).toEqual({ emailed: true });
      expect(sent).toHaveLength(1);
      // The link went to the inbox and nowhere else.
      expect(JSON.stringify(res)).not.toContain(await tokenOf(s.arrangementId));
    });

    it("gives the link only when it could not be emailed, and a confirmation through it names nobody", async () => {
      await person("frances@example.org", "Frances", "Whitlock");
      const s = await supervisee("ada@example.org", "frances@example.org");
      sendRefused = true; // the send is refused: nothing reached the inbox
      const res = await svc.requestSupervisorConfirmation(await officerActor(), s.arrangementId, { baseUrl: BASE });
      expect(res).toMatchObject({ emailed: false, reason: "not_sent" });
      const path = (res && !res.emailed ? res.path : "") ?? "";
      expect(path).toBe(`/confirm-supervision/${await tokenOf(s.arrangementId)}`);

      // The officer's link, followed: confirmed, and linked to nobody, although
      // the typed address is a member's.
      expect(await svc.confirmByToken(path.split("/").pop()!)).toBe(true);
      const after = await row(s.arrangementId);
      expect(after.confirmedAt).not.toBeNull();
      expect(after.confirmedByMemberId).toBeNull();
    });

    it("says there is no address when there is none, and still gives the link", async () => {
      const s = await supervisee("ada@example.org", null);
      const res = await svc.requestSupervisorConfirmation(await officerActor(), s.arrangementId, { baseUrl: BASE });
      expect(res).toEqual({ emailed: false, reason: "no_address", path: `/confirm-supervision/${await tokenOf(s.arrangementId)}` });
      expect(sent).toHaveLength(0);
    });

    it("never gives the link to an API key: the route is refused to keys", async () => {
      const { classifyKeyRequest } = await import("../../src/lib/api-key-limits.js");
      expect(classifyKeyRequest("POST", "/api/accreditation/supervision/00000000-0000-4000-8000-000000000000/request", {}).refused).toBe(true);
    });
  });

  describe("the member's card knows whether the request went", () => {
    const card = async (s: Awaited<ReturnType<typeof supervisee>>) => (await svc.getOwnAccreditation(s.actor, 2026))!.supervision[0]!;

    it("sent: the email went, naming the member who listed them", async () => {
      const s = await supervisee("ada@example.org", "frances@example.org");
      expect(await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE })).toEqual({ emailed: true, hasEmail: true });
      expect(await card(s)).toMatchObject({ hasToken: true, requestSent: true });
      expect(sent.at(-1)?.text).toContain(`Sue ada, a member of the ${ORG_NAME}, has listed you as a supervisor`);
    });

    it("not sent: a link exists but the send was refused, and trying again sends it", async () => {
      const s = await supervisee("ada@example.org", "frances@example.org");
      sendRefused = true;
      expect(await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE })).toEqual({ emailed: false, hasEmail: true });
      expect(await card(s)).toMatchObject({ hasToken: true, requestSent: false });

      sendRefused = false;
      await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
      expect(await card(s)).toMatchObject({ hasToken: true, requestSent: true });
      expect(sent.map((m) => m.to)).toEqual(["frances@example.org"]);
    });
  });

  it("does not link when the typed address was changed after the email went", async () => {
    await person("frances@example.org", "Frances", "Whitlock");
    await person("someone.else@example.org", "Some", "One");
    const s = await supervisee("ada@example.org", "frances@example.org");
    await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
    await db.update(schema.supervisionArrangements).set({ supervisorEmail: "someone.else@example.org" }).where(eq(schema.supervisionArrangements.id, s.arrangementId));

    expect(await svc.confirmByToken(await tokenOf(s.arrangementId))).toBe(true);
    expect((await row(s.arrangementId)).confirmedByMemberId).toBeNull();
  });

  it("does not link a supervisor who is not a member", async () => {
    const s = await supervisee("ada@example.org", "outsider@example.org");
    await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
    expect(await svc.confirmByToken(await tokenOf(s.arrangementId))).toBe(true);
    const after = await row(s.arrangementId);
    expect(after.confirmedAt).not.toBeNull();
    expect(after.confirmedByMemberId).toBeNull();
  });

  it("does not guess between two records that share the address in different case", async () => {
    await person("frances@example.org", "Frances", "Whitlock");
    await person("Frances@example.org", "Frances", "Duplicate");
    const s = await supervisee("ada@example.org", "frances@example.org");
    await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
    expect(await svc.confirmByToken(await tokenOf(s.arrangementId))).toBe(true);
    expect((await row(s.arrangementId)).confirmedByMemberId).toBeNull();
  });

  it("a fresh request, or a letter in its place, takes the link away", async () => {
    await person("frances@example.org", "Frances", "Whitlock");
    const s = await supervisee("ada@example.org", "frances@example.org");
    await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
    await svc.confirmByToken(await tokenOf(s.arrangementId));
    expect((await row(s.arrangementId)).confirmedByMemberId).not.toBeNull();

    // Re-requested: back to awaiting, and the old confirmer is not this one's.
    await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
    const reissued = await row(s.arrangementId);
    expect(reissued.confirmedAt).toBeNull();
    expect(reissued.confirmedByMemberId).toBeNull();

    // Confirmed again from the link, then replaced by an uploaded letter.
    await svc.confirmByToken(await tokenOf(s.arrangementId));
    expect((await row(s.arrangementId)).confirmedByMemberId).not.toBeNull();
    const up = await svc.uploadOwnSupervisionConfirmation(s.actor, s.submissionId, s.arrangementId, new Uint8Array([37, 80, 68, 70]), "application/pdf", "letter.pdf");
    expect(up.ok).toBe(true);
    expect((await row(s.arrangementId)).confirmedByMemberId).toBeNull();
  });

  /** A supervisor member who has confirmed two supervisees' renewals. */
  async function supervisorWithTwo() {
    const sup = await person("frances@example.org", "Frances", "Whitlock");
    const a = await supervisee("ada@example.org", "frances@example.org");
    const b = await supervisee("bo@example.org", "FRANCES@example.org");
    for (const s of [a, b]) {
      await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
      await svc.confirmByToken(await tokenOf(s.arrangementId));
    }
    return { sup, a, b };
  }

  it("shows at both ends to the UKCP file's holders, and to nobody else", async () => {
    const { sup, a, b } = await supervisorWithTwo();
    const officer = { id: (await person("officer@example.org", "Reg", "Officer", "registration_officer")).id, role: "registration_officer" as const };
    const superadmin = { id: (await person("root@example.org", "Su", "Per", "superadmin")).id, role: "superadmin" as const };

    // The supervisee's renewal names the supervisor's record.
    const view = await svc.getSubmissionForMemberYear(officer, a.id, 2026);
    expect(view?.supervision[0]?.confirmedBy).toEqual({ id: sup.id, name: "Frances Whitlock" });

    // The supervisor's record lists both confirmations.
    for (const staff of [officer, superadmin]) {
      const list = await svc.listSupervisionConfirmationsGiven(staff, sup.id);
      expect(list.map((c) => c.memberId).sort()).toEqual([a.id, b.id].sort());
      expect(list[0]).toMatchObject({ year: 2026, totalHours: 30, fromDate: "2025-06-01", toDate: "2026-05-31" });
    }

    // The supervisee's own view does not carry it.
    const own = await svc.getOwnAccreditation(a.actor, 2026);
    expect(own?.supervision[0]?.confirmed).toBe(true);
    expect(own?.supervision[0]?.confirmedBy).toBeNull();
  });

  it("each member's export carries their side of the link", async () => {
    const { sup, a, b } = await supervisorWithTwo();
    // The UKCP file is the superadmin's and the Registration officer's; only a
    // superadmin of the two may take a copy of a record (People at Edit).
    const registrar = { id: (await person("reg@example.org", "Reg", "Istrar", "superadmin")).id, role: "superadmin" as const };

    const supFile = JSON.parse((await exporter.exportMemberRecord(registrar, sup.id))!.json);
    expect(supFile.supervisionConfirmationsGiven).toHaveLength(2);
    expect(supFile.supervisionConfirmationsGiven.map((c: { memberId: string }) => c.memberId).sort()).toEqual([a.id, b.id].sort());
    expect(supFile.supervisionConfirmationsGiven[0]).toMatchObject({ year: 2026, totalHours: 30, fromDate: "2025-06-01", toDate: "2026-05-31", memberName: expect.any(String) });
    expect(supFile.supervisionConfirmationsGiven[0].confirmedAt).toEqual(expect.any(String));
    // Framed as sign-offs given, not as a list of supervisees.
    expect(supFile).not.toHaveProperty("supervisionConfirmed");
    expect(supFile.supervisionConfirmationsGiven[0]).not.toHaveProperty("superviseeId");

    const aFile = JSON.parse((await exporter.exportMemberRecord(registrar, a.id))!.json);
    const arr = aFile.accreditationRenewals[0].supervisionArrangements[0];
    expect(arr.confirmedBy).toMatchObject({ memberId: sup.id, name: "Frances Whitlock" });
    // Nothing the send used travels: it is a credential's shadow, not a fact.
    expect(arr).not.toHaveProperty("confirmationSentTo");
  });

  it("erasing the supervisor removes the link and leaves the confirmation as it was", async () => {
    const { sup, a } = await supervisorWithTwo();
    // The UKCP file is the superadmin's and the Registration officer's; only a
    // superadmin of the two may take a copy of a record (People at Edit).
    const registrar = { id: (await person("reg@example.org", "Reg", "Istrar", "superadmin")).id, role: "superadmin" as const };
    const before = await row(a.arrangementId);

    expect(await eraser.eraseMember(registrar, sup.id, sup.name)).toEqual({ ok: true });
    const after = await row(a.arrangementId);
    expect(after.confirmedByMemberId).toBeNull();
    expect(after.confirmedAt?.getTime()).toBe(before.confirmedAt?.getTime());
    expect(after.supervisorName).toBe(before.supervisorName);
    expect(after.supervisorEmail).toBe(before.supervisorEmail);
    const officer = { id: (await person("officer@example.org", "Reg", "Officer", "registration_officer")).id, role: "registration_officer" as const };
    const view = await svc.getSubmissionForMemberYear(officer, a.id, 2026);
    expect(view?.supervision[0]?.confirmed).toBe(true);
    expect(view?.supervision[0]?.confirmedBy).toBeNull();
  });

  it("erasing a supervisee takes their confirmation off the supervisor's record", async () => {
    const { sup, a, b } = await supervisorWithTwo();
    // The UKCP file is the superadmin's and the Registration officer's; only a
    // superadmin of the two may take a copy of a record (People at Edit).
    const registrar = { id: (await person("reg@example.org", "Reg", "Istrar", "superadmin")).id, role: "superadmin" as const };
    expect(await eraser.eraseMember(registrar, a.id, a.name)).toEqual({ ok: true });
    const officer = { id: (await person("officer@example.org", "Reg", "Officer", "registration_officer")).id, role: "registration_officer" as const };
    const list = await svc.listSupervisionConfirmationsGiven(officer, sup.id);
    expect(list.map((c) => c.memberId)).toEqual([b.id]);
  });


  describe("editing a confirmed supervision", () => {
    type Edit = Parameters<typeof svc.updateOwnSupervision>[3];
    /** The arrangement as the wizard would post it back unchanged. */
    const asTyped = async (id: string): Promise<Edit> => {
      const r = await row(id);
      return { setting: r.setting, supervisorName: r.supervisorName, supervisorEmail: r.supervisorEmail, supervisorPhone: r.supervisorPhone, fromDate: r.fromDate, toDate: r.toDate, totalHours: r.totalHours, frequency: r.frequency };
    };
    /** A supervisee whose member supervisor has confirmed from the emailed link. */
    async function confirmedByMember() {
      const sup = await person("frances@example.org", "Frances", "Whitlock");
      const s = await supervisee("ada@example.org", "frances@example.org");
      await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
      await svc.confirmByToken(await tokenOf(s.arrangementId));
      expect((await row(s.arrangementId)).confirmedByMemberId).toBe(sup.id);
      sent.length = 0;
      return { sup, s };
    }
    const officer = async () => ({ id: (await person("officer@example.org", "Reg", "Officer", "registration_officer")).id, role: "registration_officer" as const });

    it("a change to the hours: back to awaiting, and the supervisor is asked again", async () => {
      const { sup, s } = await confirmedByMember();
      const view = await svc.updateOwnSupervision(s.actor, s.submissionId, s.arrangementId, { ...(await asTyped(s.arrangementId)), totalHours: 240 }, { baseUrl: BASE });

      expect(view?.supervision[0]?.confirmed).toBe(false);
      const after = await row(s.arrangementId);
      expect(after.confirmedAt).toBeNull();
      expect(after.confirmedByMemberId).toBeNull();
      expect(after.confirmedByLinkedAt).toBeNull();
      // Asked again: one fresh email, to the address on the arrangement, with a live link.
      expect(sent.map((m) => m.to)).toEqual(["frances@example.org"]);
      expect(after.confirmationToken).not.toBeNull();
      expect(after.confirmationSentTo).toBe("frances@example.org");
      // And the old sign-off is not on the supervisor's record any more.
      expect(await svc.listSupervisionConfirmationsGiven(await officer(), sup.id)).toEqual([]);

      // Confirming the new figures links the record again.
      expect(await svc.confirmByToken(after.confirmationToken!)).toBe(true);
      expect((await row(s.arrangementId)).confirmedByMemberId).toBe(sup.id);
    });

    it("the supervisor's email: back to awaiting, and the new address is asked", async () => {
      const { s } = await confirmedByMember();
      const other = await person("f.whitlock@newpractice.example.org", "Frances", "Whitlock-New");
      await svc.updateOwnSupervision(s.actor, s.submissionId, s.arrangementId, { ...(await asTyped(s.arrangementId)), supervisorEmail: "f.whitlock@newpractice.example.org" }, { baseUrl: BASE });
      const after = await row(s.arrangementId);
      expect(after.confirmedAt).toBeNull();
      expect(after.confirmedByMemberId).toBeNull();
      expect(sent.map((m) => m.to)).toEqual(["f.whitlock@newpractice.example.org"]);
      expect(after.confirmationSentTo).toBe("f.whitlock@newpractice.example.org");
      await svc.confirmByToken(after.confirmationToken!);
      expect((await row(s.arrangementId)).confirmedByMemberId).toBe(other.id);
    });

    it("the name, phone, setting or frequency, or the email's case: stays confirmed, nobody is asked", async () => {
      const { sup, s } = await confirmedByMember();
      const before = await row(s.arrangementId);
      await svc.updateOwnSupervision(
        s.actor,
        s.submissionId,
        s.arrangementId,
        { ...(await asTyped(s.arrangementId)), supervisorName: "Dr Frances Whitlock", supervisorPhone: "020 7946 0000", setting: "institutional", frequency: "weekly", supervisorEmail: " Frances@Example.org " },
        { baseUrl: BASE },
      );
      const after = await row(s.arrangementId);
      expect(after.confirmedAt?.getTime()).toBe(before.confirmedAt?.getTime());
      expect(after.confirmedByMemberId).toBe(sup.id);
      expect(sent).toHaveLength(0);
    });

    it("a letter goes with the figures it confirmed; with no address, nobody can be asked", async () => {
      const s = await supervisee("ada@example.org", null);
      const up = await svc.uploadOwnSupervisionConfirmation(s.actor, s.submissionId, s.arrangementId, new Uint8Array([37, 80, 68, 70]), "application/pdf", "letter.pdf");
      expect(up.ok).toBe(true);
      expect((await row(s.arrangementId)).confirmationKey).not.toBeNull();

      const view = await svc.updateOwnSupervision(s.actor, s.submissionId, s.arrangementId, { ...(await asTyped(s.arrangementId)), totalHours: 45 }, { baseUrl: BASE });
      const after = await row(s.arrangementId);
      expect(after.confirmedAt).toBeNull();
      expect(after.confirmationKey).toBeNull();
      expect(after.confirmationName).toBeNull();
      expect(after.confirmationToken).toBeNull();
      expect(view?.supervision[0]).toMatchObject({ confirmed: false, hasToken: false, confirmationFile: null });
      expect(sent).toHaveLength(0);
    });

    it("a request still out follows a changed email: the old link dies, the new address is asked", async () => {
      await person("frances@example.org", "Frances", "Whitlock");
      const s = await supervisee("ada@example.org", "frances@example.org");
      await svc.requestOwnSupervisorConfirmation(s.actor, s.submissionId, s.arrangementId, { baseUrl: BASE });
      const oldToken = await tokenOf(s.arrangementId);
      sent.length = 0;

      // Hours on a request still out: the link reads the claim live, so no second email.
      await svc.updateOwnSupervision(s.actor, s.submissionId, s.arrangementId, { ...(await asTyped(s.arrangementId)), totalHours: 31 }, { baseUrl: BASE });
      expect(sent).toHaveLength(0);
      expect(await tokenOf(s.arrangementId)).toBe(oldToken);

      await svc.updateOwnSupervision(s.actor, s.submissionId, s.arrangementId, { ...(await asTyped(s.arrangementId)), supervisorEmail: "f.whitlock@newpractice.example.org" }, { baseUrl: BASE });
      expect(sent.map((m) => m.to)).toEqual(["f.whitlock@newpractice.example.org"]);
      expect(await tokenOf(s.arrangementId)).not.toBe(oldToken);
      expect(await svc.confirmByToken(oldToken)).toBe(false);
    });

    it("when the new request cannot be sent, it still goes back to awaiting, and does not claim it went", async () => {
      const { s } = await confirmedByMember();
      emailLive = false;
      const view = await svc.updateOwnSupervision(s.actor, s.submissionId, s.arrangementId, { ...(await asTyped(s.arrangementId)), totalHours: 12 }, { baseUrl: BASE });
      expect(view?.supervision[0]).toMatchObject({ confirmed: false, hasToken: true, requestSent: false });
      expect((await row(s.arrangementId)).confirmationSentTo).toBeNull();
      expect(sent).toHaveLength(0);
    });
  });
});
