import { describe, expect, it } from "vitest";

import {
  actionsForKinds,
  AUDIT_ACTION_KIND,
  AUDIT_ACTIONS,
  AUDIT_KIND_LABELS,
  AUDIT_KINDS,
  AUDIT_LABELS,
  isAuditKind,
} from "../../src/lib/audit-actions.js";

// The Activity rail filters by KIND rather than by the fifty-odd verbs, so the
// mapping is the thing that decides whether an entry is findable at all. A verb
// with no kind is invisible to every filtered view while still being written.

describe("audit kinds", () => {
  it("places every action, and labels every kind", () => {
    // `AUDIT_ACTION_KIND` is a total Record, so the typecheck already catches a
    // missing verb — this catches the same thing at run time for a build that
    // slipped through, and names the culprit.
    const unplaced = AUDIT_ACTIONS.filter((a) => !AUDIT_ACTION_KIND[a]);
    expect(unplaced).toEqual([]);
    expect(AUDIT_KINDS.filter((k) => !AUDIT_KIND_LABELS[k])).toEqual([]);
    expect(AUDIT_ACTIONS.filter((a) => !AUDIT_LABELS[a])).toEqual([]);
  });

  it("declares each verb in one area's file", () => {
    expect(AUDIT_ACTIONS.filter((a, i) => AUDIT_ACTIONS.indexOf(a) !== i)).toEqual([]);
  });

  it("uses every kind it declares", () => {
    // A kind nobody can reach is an option in the rail that always reads zero.
    const used = new Set(AUDIT_ACTIONS.map((a) => AUDIT_ACTION_KIND[a]));
    expect(AUDIT_KINDS.filter((k) => !used.has(k))).toEqual([]);
  });

  it("keeps the questions apart that the dotted prefix runs together", () => {
    // 🛑 The reason the mapping is written out rather than derived from the verb.
    expect(AUDIT_ACTION_KIND["member.tier_changed"]).toBe("member_records");
    expect(AUDIT_ACTION_KIND["member.role_changed"]).toBe("staff_roles");
    expect(AUDIT_ACTION_KIND["member.password_reset_link"]).toBe("passwords");
    expect(AUDIT_ACTION_KIND["member.archived"]).toBe("filing");
    // …and files the one that carries a different prefix with the rest of its kind.
    expect(AUDIT_ACTION_KIND["membership.lapsed"]).toBe("filing");
  });

  it("turns a selection into the verbs behind it, and a union for several", () => {
    expect(actionsForKinds(["staff_roles"])).toEqual(["member.role_changed"]);
    const both = actionsForKinds(["staff_roles", "payments"]);
    expect(both).toContain("member.role_changed");
    expect(both).toContain("payment.refunded");
    // The UNION, and nothing beyond it — expressed against the two kinds rather
    // than as a count. A literal length here fails every time a verb is added to
    // either kind, which says nothing about whether the union still works and
    // trains the next person to bump the number.
    expect(new Set(both)).toEqual(new Set([...actionsForKinds(["staff_roles"]), ...actionsForKinds(["payments"])]));
    expect(both.every((a) => AUDIT_ACTION_KIND[a] === "staff_roles" || AUDIT_ACTION_KIND[a] === "payments")).toBe(true);
    // Nothing ticked filters nothing — the caller checks for empty and omits the
    // WHERE clause, so this must not be mistaken for "no actions match".
    expect(actionsForKinds([])).toEqual([]);
  });

  it("drops an unknown kind from a stale link instead of failing the page", () => {
    expect(isAuditKind("exports")).toBe(true);
    expect(isAuditKind("nonsense")).toBe(false);
  });
});
