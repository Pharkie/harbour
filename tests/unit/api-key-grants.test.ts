import { describe, expect, it } from "vitest";

import { CORE_KEY_GRANTS, forKey, KEY_CAPABILITIES, KEY_CAPABILITY_GROUPS, KEY_CAPABILITY_LABELS, parseKeyGrants, widens } from "../../src/lib/api-key-grants.js";
import { can, grantOf, readsPersonEvent, roleCan } from "../../src/lib/capabilities.js";

// A key's access is the lower of its own grants and its owner's roles
// (lib/api-key-grants.ts, `grantsOf`).
describe("API key permissions", () => {
  const key = (grants: Record<string, string>) => ({ roles: ["superadmin"] as const, viaKey: { grants: parseKeyGrants(grants) } });

  it("effective access is min(key, role) on every capability", () => {
    const boss = key({ events: "read", "person.basic": "edit" });
    expect(can(boss, "events", "read")).toBe(true);
    expect(can(boss, "events", "edit")).toBe(false);
    expect(can(boss, "person.basic", "edit")).toBe(true);
    expect(can(boss, "person.contact", "read")).toBe(false);
    expect(roleCan(boss, "events", "read")).toBe(true);
    expect(roleCan(boss, "events", "write")).toBe(false);
    // Above the role: lowered to it. The Events admin reads no membership.
    const ed = { roles: ["events_admin"] as const, viaKey: { grants: parseKeyGrants({ "person.membership": "edit", events: "edit" }) } };
    expect(can(ed, "person.membership", "read")).toBe(false);
    expect(can(ed, "events", "edit")).toBe(true);
  });

  it("a scope stays a scope, at the key's level", () => {
    const organiser = { roles: ["conference_organiser"] as const, viaKey: { grants: parseKeyGrants({ events: "read" }) } };
    expect(grantOf(organiser, "events")).toEqual({ level: "read", scope: "conferences" });
  });

  it("a key with no grants reaches nothing, attendance included", () => {
    const none = { roles: ["superadmin"] as const, viaKey: {} };
    expect(KEY_CAPABILITIES.some((c) => can(none, c, "read"))).toBe(false);
    expect(readsPersonEvent(none, { conference: false, attendance: true })).toBe(false);
  });

  it("the core set is the smallest that serves the two example requests, and offers no settings or sign-in", () => {
    expect(CORE_KEY_GRANTS).toEqual({ "person.basic": "read", "person.membership": "read", events: "read" });
    expect(KEY_CAPABILITIES).not.toContain("settings");
    expect(KEY_CAPABILITIES).not.toContain("person.signin");
  });

  it("parses only known capabilities and levels, and knows a widening", () => {
    expect(parseKeyGrants({ events: "edit", settings: "edit", "person.basic": "admin", nope: "read" })).toEqual({ events: "edit" });
    expect(widens({ events: "read" }, { events: "edit" })).toBe(true);
    expect(widens({ events: "read" }, { "person.basic": "read" })).toBe(true);
    expect(widens({ events: "edit", money: "read" }, { events: "read" })).toBe(false);
  });

  it("a keyed answer drops each person field its permissions don't cover; a session's is whole", () => {
    const rows = [{ name: "Ada", email: "a@example.com", accessNeeds: "Hearing loop", isMember: true, ticket: "Standard" }];
    const fields = { basic: ["name", "email"], private: ["accessNeeds"], membership: ["isMember"] } as const;
    const keyed = (grants: Record<string, string>) => ({ viaKey: { grants: parseKeyGrants(grants) } });
    expect(forKey(keyed({ events: "read" }), rows, fields)).toEqual([{ name: null, email: null, accessNeeds: null, isMember: null, ticket: "Standard" }]);
    expect(forKey(keyed({ events: "read", "person.basic": "read" }), rows, fields)[0]).toMatchObject({ name: "Ada", accessNeeds: null, isMember: null });
    expect(forKey(keyed({ "person.basic": "read", "person.private": "read", "person.membership": "read" }), rows, fields)).toBe(rows);
    const session: { role: string; viaKey?: undefined } = { role: "superadmin" };
    expect(forKey(session, rows, fields)).toBe(rows);
  });

  it("every permission a key can be given has a short name with no colon, in one of Staff access's sections", () => {
    for (const cap of KEY_CAPABILITIES) expect(KEY_CAPABILITY_LABELS[cap]).not.toContain(":");
    expect(KEY_CAPABILITY_GROUPS.map((g) => g.heading)).toEqual(["People", "Sections", "Reports"]);
    expect(KEY_CAPABILITY_GROUPS.flatMap((g) => g.caps).sort()).toEqual([...KEY_CAPABILITIES].sort());
  });
});
