import { describe, expect, it } from "vitest";

import { routeEdgeRedirect } from "../../src/lib/admin-route-edges";
import { can, opensRecord, STAFF_ROLES } from "../../src/lib/capabilities";

describe("routeEdgeRedirect", () => {
  it("sends a report address the catalogue does not hold to the index", () => {
    expect(routeEdgeRedirect("superadmin", "/reports/postal-list")).toBe("/reports");
    expect(routeEdgeRedirect("superadmin", "/reports/no-such-report/")).toBe("/reports");
  });

  it("leaves catalogued reports, uniform and bespoke, to their own guard", () => {
    for (const path of ["/reports/sales", "/reports/journal-readership", "/reports/broken-links", "/reports", "/reports/"]) {
      expect(routeEdgeRedirect("superadmin", path), path).toBeNull();
    }
  });

  it("sends a role that opens a record without membership from the application to the record", () => {
    const without = STAFF_ROLES.filter((r) => opensRecord(r) && !can(r, "person.membership", "read"));
    expect(without.length).toBeGreaterThan(0);
    for (const role of without) {
      expect(routeEdgeRedirect(role, "/people/abc/approve"), role).toBe("/people/abc");
    }
  });

  it("opens the application for a role that reads membership", () => {
    for (const role of STAFF_ROLES.filter((r) => can(r, "person.membership", "read"))) {
      expect(routeEdgeRedirect(role, "/people/abc/approve"), role).toBeNull();
    }
    expect(routeEdgeRedirect("superadmin", "/people/abc")).toBeNull();
  });
});
