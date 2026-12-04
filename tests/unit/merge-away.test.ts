import { describe, expect, it } from "vitest";

import { MERGE_AWAY, movedRefs } from "../../src/services/agent-people-changes.js";
import { MEMBER_LINKS } from "../../src/services/member-links.js";

// 🛑 A KEY MERGES AWAY ONLY A RECORD NOBODY USES. Whether a
// record is in use is read from every column the merge moves
// (services/member-links.ts), so a table added there must say here whether a
// row in it is use, or the merge would carry it across unasked.
describe("merging away an unused record", () => {
  it("classifies every column the merge moves or regroups, and nothing else", () => {
    const moved = movedRefs(MEMBER_LINKS).sort();
    expect(moved.filter((r) => !(r in MERGE_AWAY))).toEqual([]);
    expect(Object.keys(MERGE_AWAY).filter((r) => !moved.includes(r))).toEqual([]);
  });

  it("counts only the statistics as no use", () => {
    expect(Object.entries(MERGE_AWAY).filter(([, r]) => r === "counted").map(([ref]) => ref).sort()).toEqual(["email_recipients.member_id", "member_communications.member_id", "member_email_prefs.member_id"]);
  });
});
