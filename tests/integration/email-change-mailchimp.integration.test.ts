import { createHash } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

type Sent = { to: string | string[]; subject: string; text: string };
const sent: Sent[] = [];

vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    isEmailConfigured: () => true,
    sendEmail: async (msg: Sent) => {
      sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

const hasDb = await testDbAvailable();

describe.skipIf(!hasDb)("Mailchimp retirement after an address change (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let members: typeof import("../../src/services/members-update.js");
  let memberId: string;

  const admin = { id: "00000000-0000-0000-0000-0000000000a1", role: "superadmin" as const };
  const viaKey = { ...admin, viaKey: { id: "k", name: "Claude", grants: { "person.basic": "edit", "person.contact": "read" } as never } };
  const OLD = "jane.hollis@example.org";
  const NEW = "jane@newmail.example";

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    members = await import("../../src/services/members-update.js");
  });

  afterAll(async () => {
    await resetDb();
  });

  const archived = vi.fn(async (_url: string, _opts: RequestInit) => new Response(null, { status: 204 }));
  const notes = async () => db.select().from(schema.memberNotes).where(eq(schema.memberNotes.memberId, memberId));
  const rows = () => db.select().from(schema.mailchimpFormerAddresses);
  const pending = async () => (await rows()).filter((r) => r.archivedFrom === null);
  const night = async (days: number) => (await import("../../src/services/mailchimp-sync.js")).archiveFormerAddresses(undefined, new Date(Date.now() + days * 24 * 60 * 60 * 1000));
  const change = () => members.updateMember(admin, memberId, { email: NEW });
  const expectedUrl = `https://us17.api.mailchimp.com/3.0/lists/office/members/${createHash("md5").update(OLD).digest("hex")}`;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    archived.mockClear();
    vi.stubEnv("HARBOUR_ENV", "test");
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    vi.stubGlobal("fetch", archived);
    await resetDb();
    sent.length = 0;
    await db.insert(schema.members).values({ id: admin.id, email: "office@example.org", firstName: "Office", lastName: "Admin", fullName: "Office Admin" });
    const [m] = await db.insert(schema.members).values({ email: OLD, firstName: "Jane", lastName: "Hollis", fullName: "Jane Hollis" }).returning();
    memberId = m!.id;
    await db.insert(schema.extensionSettings).values({ key: "mailchimp", enabled: true, settings: { audienceId: "office" }, updatedBy: admin.id });
  });

  it("archives only a committed change by staff, never a case change or rejected edit", async () => {
    await members.updateMember(admin, memberId, { email: OLD.toUpperCase() });
    await expect(members.updateMember(admin, memberId, { email: "office@example.org" })).rejects.toThrow();
    expect(archived).not.toHaveBeenCalled();
    await members.updateMember(admin, memberId, { email: NEW });
    expect(archived).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.objectContaining({ method: "DELETE" }));
    expect(await notes()).toEqual([]);
  });

  it("archives once on confirmation, never on request or link replay", async () => {
    const { requestEmailChange, confirmEmailChange } = await import("../../src/services/email-change.js");
    await db.update(schema.members).set({ emailVerifiedAt: new Date() }).where(eq(schema.members.id, memberId));
    const request = await requestEmailChange(memberId, NEW);
    if (!request.ok) throw new Error("arrange");
    const token = request.path.split("/").pop()!;
    expect(archived).not.toHaveBeenCalled();
    const actor = { id: memberId, role: "member" as const };
    expect(await confirmEmailChange(actor, token)).toMatchObject({ state: "changed" });
    await confirmEmailChange(actor, token);
    expect(archived).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.objectContaining({ method: "DELETE" }));
    expect(await notes()).toEqual([]);
  });

  it("archives a merged record's address, keeping the survivor's", async () => {
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    const [keep] = await db.insert(schema.members).values({ email: NEW, firstName: "Jane", lastName: "Hollis", fullName: "Jane Hollis" }).returning();
    await mergeMembers(admin, keep!.id, memberId);
    expect(archived).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.objectContaining({ method: "DELETE" }));
    expect(await pending()).toEqual([]);
  });

  it.each([
    ["the audience answers", 200, 0],
    ["the audience is not there", 404, 1],
  ])("takes a contact Mailchimp does not hold as done only if %s", async (_name, status, waiting) => {
    archived.mockImplementation(async (_url, opts) => new Response("{}", { status: opts.method === "DELETE" ? 404 : status }));
    await change();
    expect(await pending()).toHaveLength(waiting);
    archived.mockImplementation(async () => new Response(null, { status: 204 }));
  });

  // A record on the list, merged into one that has said yes, no, or nothing.
  it.each([
    ["said yes", { marketingOptIn: true }, 1],
    ["said no", { marketingOptIn: false, unsubscribedAt: new Date() }, 1],
    ["never been asked", { marketingOptIn: false }, 0],
  ])("merging into a record that has %s", async (_name, kept, calls) => {
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    const [keep] = await db.insert(schema.members).values({ email: NEW, firstName: "Jane", lastName: "Hollis", fullName: "Jane Hollis", ...kept }).returning();
    await mergeMembers(admin, keep!.id, memberId);
    expect(archived.mock.calls.filter(([url]) => url === expectedUrl)).toHaveLength(calls);
    expect(await rows()).toHaveLength(calls);
  });

  it("moves addresses still waiting with a merged record, and tries them for the record kept", async () => {
    archived.mockImplementation(async () => new Response("down", { status: 503 }));
    await change();
    const { mergeMembers } = await import("../../src/services/member-merge.js");
    const [keep] = await db.insert(schema.members).values({ email: "jane@third.example", firstName: "Jane", lastName: "Hollis", fullName: "Jane Hollis" }).returning();
    await mergeMembers(admin, keep!.id, memberId);
    expect((await pending()).map((r) => [r.email, r.memberId]).sort()).toEqual([[OLD, keep!.id], [NEW, keep!.id]].sort());
    archived.mockImplementation(async () => new Response(null, { status: 204 }));
    await night(1);
    expect(await pending()).toEqual([]);
  });

  it("leaves an address changed back to while it was waiting", async () => {
    archived.mockImplementation(async () => new Response("down", { status: 503 }));
    await change();
    await members.updateMember(admin, memberId, { email: OLD });
    archived.mockReset();
    archived.mockImplementation(async () => new Response(null, { status: 204 }));
    await night(1);
    expect(archived.mock.calls.map(([url]) => url)).not.toContain(expectedUrl);
    expect((await rows()).map((r) => r.email)).toEqual([NEW]);
  });

  it.each([
    ["nobody else holds", false, true],
    ["another person holds", true, false],
  ])("erasing after an archived change deletes the former address %s", async (_name, taken, deleted) => {
    await change();
    expect(await pending()).toEqual([]);
    if (taken) await db.insert(schema.members).values({ email: OLD, firstName: "New", lastName: "Holder" });
    archived.mockClear();
    const { eraseMember } = await import("../../src/services/member-erase.js");
    expect(await eraseMember(admin, memberId, "Jane Hollis")).toMatchObject({ ok: true });
    expect(archived.mock.calls.map(([url]) => url).includes(`${expectedUrl}/actions/delete-permanent`)).toBe(deleted);
    expect(await rows()).toEqual([]);
  });

  // The address moving between the read and the write refuses the change.
  it.each(["staff edit", "confirmation link"])("records nothing when the address moved under a %s", async (how) => {
    const mailingList = await import("../../src/services/mailchimp-sync.js");
    const moveIt = () =>
      vi.spyOn(mailingList, "formerAddressAudience").mockImplementationOnce(async () => {
        await db.update(schema.members).set({ email: "moved@example.org" }).where(eq(schema.members.id, memberId));
        return "office";
      });
    if (how === "staff edit") {
      moveIt();
      await expect(change()).rejects.toThrow("The sign-in email changed");
    } else {
      const { requestEmailChange, confirmEmailChange } = await import("../../src/services/email-change.js");
      await db.update(schema.members).set({ emailVerifiedAt: new Date() }).where(eq(schema.members.id, memberId));
      const request = await requestEmailChange(memberId, NEW);
      if (!request.ok) throw new Error("arrange");
      moveIt();
      expect(await confirmEmailChange({ id: memberId, role: "member" }, request.path.split("/").pop()!)).toEqual({ state: "invalid" });
    }
    vi.restoreAllMocks();
    expect(await rows()).toEqual([]);
    const [m] = await db.select().from(schema.members).where(eq(schema.members.id, memberId));
    expect(m!.email).toBe("moved@example.org");
  });

  it("keeps trying each night, and says nothing when the third works", async () => {
    archived.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await members.updateMember(viaKey, memberId, { email: NEW });
    archived.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await night(1);
    archived.mockRejectedValueOnce(new Error("timed out"));
    await night(2);
    expect(await pending()).toHaveLength(1);
    await night(3);
    expect(archived).toHaveBeenCalledTimes(4);
    expect([await pending(), await notes()]).toEqual([[], []]);
    expect(sent.map((s) => s.to)).toEqual([OLD]);
  });

  it("writes one note after a week of failures, and takes it away once it works", async () => {
    archived.mockImplementation(async () => new Response("down", { status: 503 }));
    await change();
    await night(6);
    expect(await notes()).toEqual([]);
    await night(7);
    await night(8);
    expect(await notes()).toMatchObject([{ author: "Mailchimp", body: expect.stringContaining(OLD) }]);
    archived.mockImplementation(async () => new Response(null, { status: 204 }));
    await night(9);
    expect([await pending(), await notes()]).toEqual([[], []]);
  });

  it("leaves an address somebody else has taken meanwhile", async () => {
    archived.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await change();
    await db.insert(schema.members).values({ email: OLD, firstName: "New", lastName: "Holder" });
    archived.mockClear();
    await night(8);
    expect(archived).not.toHaveBeenCalled();
    expect([await pending(), await notes()]).toEqual([[], []]);
  });

  it("deletes the former address with a person erased meanwhile, and queues nothing more", async () => {
    archived.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await change();
    archived.mockClear();
    const { eraseMember } = await import("../../src/services/member-erase.js");
    expect(await eraseMember(admin, memberId, "Jane Hollis")).toMatchObject({ ok: true });
    expect(archived.mock.calls.map(([url]) => url)).toContain(`${expectedUrl}/actions/delete-permanent`);
    archived.mockClear();
    await night(8);
    expect(archived).not.toHaveBeenCalled();
    expect(await pending()).toEqual([]);
  });

  it.each(["off", "not set up"])("records a change while Mailchimp is %s, and archives it once on", async (how) => {
    if (how === "off") await db.update(schema.extensionSettings).set({ enabled: false });
    else vi.stubEnv("MAILCHIMP_API_KEY", "");
    await change();
    await night(8);
    expect(archived).not.toHaveBeenCalled();
    expect([(await pending()).length, await notes()]).toEqual([1, []]);
    await db.update(schema.extensionSettings).set({ enabled: true });
    vi.stubEnv("MAILCHIMP_API_KEY", "testkey-us17");
    await night(9);
    expect(archived).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.objectContaining({ method: "DELETE" }));
  });

  it("records nothing with no audience ever set", async () => {
    await db.update(schema.extensionSettings).set({ settings: {} });
    await change();
    expect([await rows(), archived.mock.calls]).toEqual([[], []]);
  });

  it("waits, saying nothing, while Mailchimp is off, and tries again once it is on", async () => {
    archived.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await change();
    archived.mockClear();
    await db.update(schema.extensionSettings).set({ enabled: false });
    await night(8);
    expect(archived).not.toHaveBeenCalled();
    expect(await notes()).toEqual([]);
    await db.update(schema.extensionSettings).set({ enabled: true });
    await night(9);
    expect(archived).toHaveBeenCalledExactlyOnceWith(expectedUrl, expect.objectContaining({ method: "DELETE" }));
    expect(await pending()).toEqual([]);
  });

  it("leaves the live audience alone outside production", async () => {
    const { LIVE_AUDIENCE_ID } = await import("../../src/services/mailchimp-sync.js");
    await db.update(schema.extensionSettings).set({ settings: { audienceId: LIVE_AUDIENCE_ID } });
    await change();
    expect(archived).not.toHaveBeenCalled();
    expect([(await pending()).length, await notes()]).toEqual([1, []]);
  });
});
