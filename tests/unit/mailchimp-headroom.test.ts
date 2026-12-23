import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/services/extensions.js", () => ({ extensionSecret: async () => "abc-us21" }));

import { accountBillableContacts, billableAcrossAudiences, listAudienceEmails, planHeadroom } from "../../src/services/mailchimp.js";

// 1 Dec 2026: three audiences, 1,398 billable; a demo sync adding 723 is over.
const lists = [
  { stats: { member_count: 1154, unsubscribe_count: 7 } },
  { stats: { member_count: 234, unsubscribe_count: 0 } },
  { stats: { member_count: 3, unsubscribe_count: 0 } },
];

describe("Mailchimp headroom is account-wide", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sums subscribed + unsubscribed over every audience", () => {
    expect(billableAcrossAudiences(lists)).toBe(1398);
  });

  it("counts adds against the whole account, not the target audience", () => {
    expect(planHeadroom(1398, 723, 0)).toBe(-621);
    expect(planHeadroom(1398, 0, 0)).toBe(102);
    expect(planHeadroom(1398, 10, 4)).toBe(96);
  });

  it("reads the account total through the client", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ lists, total_items: 3 })));
    expect(await accountBillableContacts()).toEqual({ ok: true, billable: 1398, audiences: 3 });
  });

  it("refuses a truncated target audience even if the request succeeds", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ members: [{ email_address: "someone@example.com", status: "subscribed" }], total_items: 2 }));
    expect((await listAudienceEmails("target")).ok).toBe(false);
  });

  it("refuses when the audience list is incomplete or unreadable", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ lists: lists.slice(0, 2), total_items: 3 })));
    expect((await accountBillableContacts()).ok).toBe(false);
    vi.stubGlobal("fetch", async () => Response.json({ lists: [{ stats: { member_count: 50 } }], total_items: 1 }));
    expect((await accountBillableContacts()).ok).toBe(false);
    vi.stubGlobal("fetch", async () => new Response("no", { status: 500 }));
    expect((await accountBillableContacts()).ok).toBe(false);
  });
});
