import { describe, expect, it } from "vitest";

import { systemEmailMatches } from "../../src/admin/SystemEmails";

// The System emails filter matches a template's name, its "when" line, and the
// headings it sits under: the group, and the subsection inside it.

const proposalAccepted = { name: "Proposal accepted", when: "When a proposal is accepted", category: "events", subgroup: "conference" } as const;
const passwordReset = { name: "Password reset", when: "When someone asks to reset their password", category: "account", subgroup: null } as const;

describe("systemEmailMatches", () => {
  it("matches the subsection heading, so Conference finds a conference email", () => {
    expect(systemEmailMatches(proposalAccepted, "conference")).toBe(true);
    expect(systemEmailMatches(passwordReset, "conference")).toBe(false);
  });

  it("matches the group heading", () => {
    expect(systemEmailMatches(proposalAccepted, "events")).toBe(true);
    expect(systemEmailMatches(passwordReset, "account")).toBe(true);
    expect(systemEmailMatches(passwordReset, "events")).toBe(false);
  });

  it("still matches the name and the when line", () => {
    expect(systemEmailMatches(passwordReset, "password")).toBe(true);
    expect(systemEmailMatches(proposalAccepted, "is accepted")).toBe(true);
  });

  it("never matches across two fields run together", () => {
    expect(systemEmailMatches(passwordReset, "reset when")).toBe(false);
  });
});

import { emailShown, type SystemEmail } from "../../src/admin/SystemEmails";

const row = (over: Partial<SystemEmail>): SystemEmail => ({ key: "k", name: "n", when: "w", editable: true, category: "account", subgroup: null, alwaysSends: true, status: { sends: true }, sentBy: "member", preference: null, usage: { month: 1, year: 1, held: 0, last: "2026-12-01T00:00:00Z" }, ...over });

describe("emailShown", () => {
  const off = row({ status: { sends: false, why: "x", where: { label: "y", href: "/z" } } });
  const never = row({ usage: { month: 0, year: 0, held: 0, last: null } });
  it("shows everything when nothing is ticked, and the union when some are", () => {
    for (const e of [off, never]) expect(emailShown(e, [])).toBe(true);
    expect(emailShown(off, ["off"])).toBe(true);
    expect(emailShown(never, ["off"])).toBe(false);
    expect(emailShown(never, ["off", "never"])).toBe(true);
  });
  it("puts an email that cannot send under Not sending only, counted or not", () => {
    expect(emailShown(never, ["never"])).toBe(true);
    expect(emailShown(row({ ...off, usage: never.usage }), ["never"])).toBe(false);
  });
});
