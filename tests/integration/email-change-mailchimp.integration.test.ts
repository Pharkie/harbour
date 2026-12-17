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

  it.each([404, 503])("leaves an office note when the contact cannot be confirmed (%i)", async (status) => {
    archived.mockResolvedValueOnce(new Response("missing", { status }));
    await members.updateMember(viaKey, memberId, { email: NEW });
    expect(await notes()).toMatchObject([{ author: "Mailchimp", body: expect.stringContaining(OLD) }]);
    expect(sent.map((s) => s.to)).toEqual([OLD]);
  });

  it("leaves the live audience alone outside production", async () => {
    const { LIVE_AUDIENCE_ID } = await import("../../src/services/mailchimp-sync.js");
    await db.update(schema.extensionSettings).set({ settings: { audienceId: LIVE_AUDIENCE_ID } });
    await members.updateMember(admin, memberId, { email: NEW });
    expect(archived).not.toHaveBeenCalled();
    expect(await notes()).toHaveLength(1);
  });

  it("never archives a reassigned address even if the change has already committed", async () => {
    const { prepareAddressRetirement } = await import("../../src/services/mailchimp-sync.js");
    const retire = await db.transaction(async (tx) => {
      await tx.update(schema.members).set({ email: NEW }).where(eq(schema.members.id, memberId));
      return prepareAddressRetirement(tx, memberId, OLD, NEW);
    });
    await db.insert(schema.members).values({ email: OLD, firstName: "New", lastName: "Holder" });
    await retire!();
    expect(archived).not.toHaveBeenCalled();
    expect(await notes()).toHaveLength(1);
  });
});
