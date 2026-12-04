import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

const sent: { to: string | string[]; subject: string; text: string }[] = [];

// Only the boundary is replaced: the catalogue, the link and the rate limit run for real.
vi.mock("../../src/services/email.js", async (importActual) => {
  const actual = await importActual<typeof import("../../src/services/email.js")>();
  return {
    ...actual,
    sendEmail: async (msg: { to: string | string[]; subject: string; text: string }) => {
      sent.push(msg);
      return { ok: true, id: `ses_${sent.length}` };
    },
  };
});

describe.skipIf(!hasDb)("mailing-list sign-up (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let svc: typeof import("../../src/services/mailing-list.js");
  let schema: typeof import("../../src/db/schema/index.js");
  let eq: typeof import("drizzle-orm").eq;

  beforeAll(async () => {
    db = await getTestDb();
    svc = await import("../../src/services/mailing-list.js");
    schema = await import("../../src/db/schema/index.js");
    ({ eq } = await import("drizzle-orm"));
  });
  afterAll(async () => resetDb());
  beforeEach(async () => {
    await resetDb();
    sent.length = 0;
  });

  const personByEmail = async (email: string) =>
    (await db.select().from(schema.members).where(eq(schema.members.email, email)))[0];

  /** The token in the last confirmation link sent. */
  const lastLinkToken = (): string => {
    const m = /\/subscribe\/([A-Za-z0-9_-]+)/.exec(sent.at(-1)?.text ?? "");
    expect(m, "a confirmation link in the email").toBeTruthy();
    return m![1]!;
  };

  const signUp = async (email: string, firstName: string, lastName: string, source = "mailing-list:home") => {
    await svc.subscribeToMailingList({ email, firstName, lastName, source });
    return svc.confirmMailingListSignup(lastLinkToken());
  };

  it("changes nothing until they confirm from the link, then files a CONTACT with WHERE the consent came from", async () => {
    const r = await svc.subscribeToMailingList({ email: "New.Person@Example.org", firstName: "New", lastName: "Person", source: "mailing-list:home" });
    expect(r).toEqual({ ok: true });
    // Nobody is created by typing an address.
    expect(await personByEmail("new.person@example.org")).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("new.person@example.org");

    expect(await svc.confirmMailingListSignup(lastLinkToken())).toEqual({ ok: true });
    const p = await personByEmail("new.person@example.org");
    expect(p!.marketingOptIn).toBe(true);
    expect(p!.marketingOptInAt).toBeInstanceOf(Date);
    expect(p!.marketingOptInSource).toBe("mailing-list:home");
    expect(p!.filingState).toBe("contact");
  });

  it("leaves an unsubscribe standing until the person opens the link, then records the fresh consent", async () => {
    const [p] = await db
      .insert(schema.members)
      .values({ email: "left@example.org", firstName: "Samantha", lastName: "Mensah", marketingOptIn: false, unsubscribedAt: new Date("2026-01-01"), filingState: "member" })
      .returning();
    await svc.subscribeToMailingList({ email: "left@example.org", firstName: "Sam", lastName: "M", source: "mailing-list:journal" });
    const before = await personByEmail("left@example.org");
    expect(before!.marketingOptIn).toBe(false);
    expect(before!.unsubscribedAt).toEqual(p!.unsubscribedAt);

    await svc.confirmMailingListSignup(lastLinkToken());
    const after = await personByEmail("left@example.org");
    expect(after!.marketingOptIn).toBe(true);
    expect(after!.unsubscribedAt).toBeNull();
    expect(after!.marketingOptInSource).toBe("mailing-list:journal");
    // The newsletter box renames nobody and refiles nobody.
    expect(after!.firstName).toBe("Samantha");
    expect(after!.filingState).toBe("member");
  });

  it("sends nothing to an address already on the list, changes nothing, and answers the same", async () => {
    expect(await signUp("twice@example.org", "Twice", "Over")).toEqual({ ok: true });
    const first = await personByEmail("twice@example.org");
    sent.length = 0;

    expect(await svc.subscribeToMailingList({ email: "twice@example.org", firstName: "Twice", lastName: "Over", source: "mailing-list:events" })).toEqual({ ok: true });
    expect(sent).toHaveLength(0);
    const again = await personByEmail("twice@example.org");
    expect(again!.marketingOptInAt).toEqual(first!.marketingOptInAt);
    expect(again!.marketingOptInSource).toBe("mailing-list:home");
  });

  it("refuses an edited or expired link, a junk address or a missing name, without creating anything", async () => {
    await svc.subscribeToMailingList({ email: "ok@example.org", firstName: "O", lastName: "K", source: "x" });
    const token = lastLinkToken();
    // A character well inside the sealed part, so the change reaches real bits.
    const edited = token.slice(0, 40) + (token[40] === "A" ? "B" : "A") + token.slice(41);
    expect(await svc.confirmMailingListSignup(edited)).toEqual({ ok: false, reason: "invalid" });
    const later = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
    expect(await svc.confirmMailingListSignup(token, later)).toEqual({ ok: false, reason: "expired" });
    expect(await personByEmail("ok@example.org")).toBeUndefined();

    expect(await svc.subscribeToMailingList({ email: "not-an-email", firstName: "A", lastName: "B", source: "x" })).toMatchObject({ ok: false, reason: "invalid_email" });
    expect(await svc.subscribeToMailingList({ email: "ok2@example.org", firstName: " ", lastName: "B", source: "x" })).toMatchObject({ ok: false, reason: "name_required" });
  });

  it("makes a confirmed subscriber a Newsletter subscriber and part of the campaign audience", async () => {
    await signUp("reachable@example.org", "Reach", "Able");
    const p = await personByEmail("reachable@example.org");
    const { queryPeople } = await import("../../src/services/members.js");
    expect((await queryPeople()).find((r) => r.id === p!.id)?.newsletter).toBe(true);
    const { consentingPeople } = await import("../../src/services/campaigns.js");
    expect((await consentingPeople()).map((c) => c.email)).toContain("reachable@example.org");
  });

  it("stops one address being mailed more than three times a day, and one connection signing up more than ten an hour", async () => {
    for (let i = 0; i < 4; i++) await svc.subscribeToMailingList({ email: "flood@example.org", firstName: "F", lastName: "L", source: "x" });
    expect(sent).toHaveLength(3);

    const { POST } = await import("../../src/pages/api/subscribe.js");
    const post = (n: number) => {
      const form = new FormData();
      form.set("first_name", "A");
      form.set("last_name", "B");
      form.set("email", `ip${n}@example.org`);
      const request = new Request("http://localhost/api/subscribe", { method: "POST", body: form, headers: { "x-forwarded-for": "2001:db8::9" } });
      // Signed out: the handler reads `locals.member` for a member's own details.
      return POST({ request, clientAddress: "2001:db8::9", locals: { member: null } } as never) as Promise<Response>;
    };
    for (let n = 0; n < 10; n++) expect((await post(n)).headers.get("location")).toContain("subscribed=1");
    expect((await post(10)).headers.get("location")).toContain("subscribe=rate");
  });
});
