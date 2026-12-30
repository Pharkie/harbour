import { describe, expect, it } from "vitest";

import { auditDetailLine, readableDetail } from "../../src/lib/audit-detail.js";

describe("readableDetail", () => {
  it("leaves out what only an undo reads, and keeps the rest", () => {
    expect(readableDetail({ what: "fields", before: [{ a: 1 }], stamp: "x" })).toEqual({ what: "fields" });
    expect(readableDetail(null)).toBeNull();
  });
});

describe("auditDetailLine", () => {
  it("draws a key's grants as words and its expiry as a date", () => {
    const line = auditDetailLine(
      { key: "Claude", prefix: "hk_ab12", expiresAt: "2027-01-26T19:26:38.395Z", grants: { "person.basic": "edit", "person.contact": "edit" } },
      "Alan Knowles",
    );
    expect(line).toBe("key: Claude · prefix: hk_ab12 · expires at: 26 Jan 2027, 19:26 · grants: Name and email: Edit, Home address and phone: Edit");
  });

  it("draws a permissions change's from and to as reach lines", () => {
    const line = auditDetailLine({ key: "Claude", from: { events: "read" }, to: {}, widened: false }, "Alan Knowles");
    expect(line).toBe("key: Claude · from: Events: View · to: No permissions · widened: no");
  });

  it("says the key once when the actor already names it", () => {
    const line = auditDetailLine({ key: "Claude", route: "GET /api/**", viaKey: "Claude" }, "Alan Knowles via key Claude");
    expect(line).toBe("route: GET /api/**");
  });

  it("keeps a key field naming a different key than the actor's", () => {
    expect(auditDetailLine({ key: "Old", viaKey: "Claude" }, "Alan Knowles via key Claude")).toBe("key: Old");
  });

  it("draws a calendar day and a scheduled instant as dates", () => {
    expect(auditDetailLine({ from: "2026-11-01", to: "2026-11-15" }, "Jo via key Claude")).toBe("from: 1 Nov 2026 · to: 15 Nov 2026");
    expect(auditDetailLine({ scheduledAt: "2026-11-02T09:00:00.000Z" }, "Jo")).toBe("scheduled at: 2 Nov 2026, 09:00");
  });

  it("returns null for an empty or key-only blob", () => {
    expect(auditDetailLine(null, "Jo")).toBeNull();
    expect(auditDetailLine({ viaKey: "Claude", key: "Claude" }, "Jo via key Claude")).toBeNull();
  });
  it("names each person in a list of ids, and says deleted for one erased", () => {
    const [there, gone] = ["f0000000-0000-4000-8000-000000000001", "f0000000-0000-4000-8000-000000000002"];
    const line = auditDetailLine({ emailsNotSentTo: [there, gone] }, "Jo", { action: "event.cancelled", names: { [there!]: "Dan Test" } });
    expect(line).toBe("emails not sent to: Dan Test, deleted");
  });

  it("names an id's record where the row does not already", () => {
    const names = { "f0000000-0000-4000-8000-000000000001": "Accounts" };
    const line = auditDetailLine({ folderId: "f0000000-0000-4000-8000-000000000002", parentId: "f0000000-0000-4000-8000-000000000001" }, "Jo", {
      action: "website.folder_created",
      subjectLabel: "2024",
      names,
    });
    expect(line).toBe("in folder: Accounts");
  });

  it("says a record is deleted when it is gone and the entry recorded no name", () => {
    expect(auditDetailLine({ campaignId: "c0000000-0000-4000-8000-000000000001", key: "Old" }, "System", { action: "campaign.scheduled_send_refused" })).toBe(
      "email: deleted · key: Old",
    );
  });

  it("keeps the name the entry recorded at the time over the id", () => {
    const detail = { eventId: "e0000000-0000-4000-8000-000000000001", event: "Spring seminar" };
    expect(auditDetailLine(detail, "Jo", { action: "event.waiting_list_removed", subjectLabel: "Sub Ject" })).toBe("event: Spring seminar");
    expect(auditDetailLine({ mergedId: "a1", mergedName: "J. Smith" }, "Jo", { action: "journal.author_merged", subjectLabel: "J. Smith → Jane Smith" })).toBe(
      "merged name: J. Smith",
    );
  });

  it("drops an id with no name, and a request path's id", () => {
    expect(auditDetailLine({ buildId: "b1", issueId: "i1" }, "Jo", { action: "journal.issue.build.publish", subjectLabel: "38", names: { i1: "Existential Analysis 38.1" } })).toBe(
      "issue: Existential Analysis 38.1",
    );
    expect(auditDetailLine({ request: "POST /api/mcp/tools/send_campaign/c0000000-0000-4000-8000-000000000001" }, "Jo")).toBe(
      "request: POST /api/mcp/tools/send_campaign/[id]",
    );
  });
});
