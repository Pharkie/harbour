import { describe, expect, it } from "vitest";

import { assertSection, type Actor } from "../../src/services/authz.js";
import { assertSavedViewsAccess } from "../../src/services/saved-views.js";

// Saved views and the institutions list belong to People: a role with no People
// list (the Circular editor, the Website editor) is refused; a People-section
// role is let in; the Emails admin keeps its audience views.
const as = (role: NonNullable<Actor>["role"]): Actor => ({ id: "00000000-0000-4000-8000-000000000001", role, roles: [role as never] });

describe("saved views and institutions are People's", () => {
  for (const role of ["circular_editor", "website_editor"] as const) {
    it(`refuses a ${role}`, () => {
      expect(() => assertSavedViewsAccess(as(role))).toThrow("You don't have access to this area");
      expect(() => assertSection(as(role), "people", "read")).toThrow("You don't have access to this area");
    });
  }

  for (const role of ["registration_admin", "superadmin"] as const) {
    it(`lets a ${role} in`, () => {
      expect(() => assertSavedViewsAccess(as(role))).not.toThrow();
      expect(() => assertSection(as(role), "people", "read")).not.toThrow();
    });
  }

  it("keeps the Emails admin's audience views", () => {
    expect(() => assertSavedViewsAccess(as("emails_admin"))).not.toThrow();
  });
});
