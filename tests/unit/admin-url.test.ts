import { describe, expect, it } from "vitest";

import { adminUrl } from "../../src/lib/admin-url.js";
import { ORG_ADMIN_HOST, ORG_PUBLIC_HOSTS } from "../../src/lib/org.js";

// The "Harbour admin" link must cross to the harbour hostname from public
// hosts, but stay relative in dev and on the admin host itself. The hosts are
// the site configuration's.

describe("adminUrl", () => {
  it("sends every public host to the harbour admin", () => {
    expect(ORG_PUBLIC_HOSTS.length).toBeGreaterThan(0);
    for (const host of ORG_PUBLIC_HOSTS) expect(adminUrl(host), host).toBe(`https://${ORG_ADMIN_HOST}/admin`);
  });

  it("stays relative on the harbour host and in dev", () => {
    expect(adminUrl(ORG_ADMIN_HOST)).toBe("/admin");
    expect(adminUrl("localhost")).toBe("/admin");
  });

  // The door opens where that member of staff works.
  it("opens on the role's own landing", () => {
    expect(adminUrl(ORG_PUBLIC_HOSTS[0]!, "emails_admin")).toBe(`https://${ORG_ADMIN_HOST}/admin/emails`);
    expect(adminUrl("localhost", "treasurer")).toBe("/admin/reports");
    expect(adminUrl("localhost", "superadmin")).toBe("/admin");
  });
});
