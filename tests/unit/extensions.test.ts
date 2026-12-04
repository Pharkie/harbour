import { describe, expect, it } from "vitest";

import { EXTENSIONS, extensionDef, extensionStateLabel, isExtensionLive } from "../../src/lib/extensions.js";
import { isMailchimpConfigured, subscriberHash } from "../../src/services/mailchimp.js";

// The framework's whole job is to be HONEST about state: "off", "on but the server
// is missing a key", and "on and working" are three different things, and conflating
// them is how you end up believing members are syncing when nothing is.

describe("extensions catalogue", () => {
  it("every entry is well-formed", () => {
    for (const e of EXTENSIONS) {
      expect(e.key).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(e.name.length).toBeGreaterThan(0);
      expect(e.summary.length).toBeGreaterThan(0);
      expect(e.secretFields.length).toBeGreaterThan(0); // an add-on with no credentials isn't one
      expect(e.docs).toMatch(/^docs\//);
    }
  });

  it("looks an extension up by key", () => {
    expect(extensionDef("mailchimp")?.name).toBe("Mailchimp");
    expect(extensionDef("nope")).toBeUndefined();
  });
});

describe("extension state is honest", () => {
  const base = { key: "mailchimp", settings: {}, lastSyncAt: null, lastError: null };

  it("is only live when switched on AND configured", () => {
    expect(isExtensionLive({ enabled: true, configured: true })).toBe(true);
    // On but the key is missing must NOT count as live — that's the case where an
    // integration silently does nothing while looking enabled.
    expect(isExtensionLive({ enabled: true, configured: false })).toBe(false);
    expect(isExtensionLive({ enabled: false, configured: true })).toBe(false);
  });

  it("says WHICH credential is missing rather than just failing", () => {
    const missing = { ...base, enabled: true, configured: false, missingEnv: ["MAILCHIMP_API_KEY"], secretSources: {} };

    // 🛑 NAMED FOR WHOEVER HAS TO ACT, in one of two vocabularies.
    //
    // The office can set it here, in a field labelled "API key" — so say "API
    // key". "MAILCHIMP_API_KEY" at a superadmin sitting in front of that box is a
    // developer's word for it, and sends them off to ask someone what it means:
    // the exact errand the credential store was built to remove.
    expect(extensionStateLabel({ ...missing, canStoreSecrets: true })).toBe("On, but API key isn't set");

    // With no at-rest key there is no field and nothing to do here, so the
    // actionable fact is the VARIABLE somebody has to add on the box.
    expect(extensionStateLabel({ ...missing, canStoreSecrets: false })).toBe("On, but MAILCHIMP_API_KEY isn't set on the server");
  });

  it("lists several missing credentials as English, not as a run of ANDs", () => {
    const label = extensionStateLabel({
      ...base,
      key: "zoom",
      enabled: true,
      configured: false,
      missingEnv: ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"],
      secretSources: {},
      canStoreSecrets: true,
    });
    expect(label).toBe("On, but Account ID, Client ID and Client secret aren't set");
  });

  it("distinguishes off, never-synced, and last-sync-failed", () => {
    expect(extensionStateLabel({ ...base, enabled: false, configured: true, missingEnv: [], secretSources: {}, canStoreSecrets: true })).toBe("Off");
    expect(extensionStateLabel({ ...base, enabled: true, configured: true, missingEnv: [], secretSources: {}, canStoreSecrets: true })).toMatch(/not yet synced/i);
    expect(extensionStateLabel({ ...base, enabled: true, configured: true, missingEnv: [], secretSources: {}, canStoreSecrets: true, lastError: "boom" })).toMatch(/failed/i);
    expect(extensionStateLabel({ ...base, enabled: true, configured: true, missingEnv: [], secretSources: {}, canStoreSecrets: true, lastSyncAt: "2027-01-01T00:00:00Z" })).toBe("On");
  });
});

describe("mailchimp client", () => {
  it("is dormant without a key", async () => {
    // CI has no MAILCHIMP_API_KEY, so nothing can reach Mailchimp by accident.
    expect(await isMailchimpConfigured()).toBe(false);
  });

  it("hashes subscribers the way Mailchimp keys them — lower-cased, MD5", () => {
    // Mailchimp's documented scheme; getting it wrong means every upsert creates a
    // duplicate instead of updating, so it's worth pinning.
    expect(subscriberHash("Jane@Example.COM")).toBe(subscriberHash("jane@example.com"));
    expect(subscriberHash(" jane@example.com ")).toBe(subscriberHash("jane@example.com"));
    expect(subscriberHash("jane@example.com")).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("Mailchimp tag namespacing", () => {
  it("prefixes every Harbour-managed tag", async () => {
    const { TAG_PREFIX } = await import("../../src/services/mailchimp-sync.js");
    // The prefix is a safety boundary: the sync sets each tag it manages to an
    // explicit active/inactive, so an un-prefixed name colliding with one the
    // office created by hand would be switched OFF on every synced contact.
    expect(TAG_PREFIX).toBe("Harbour: ");
  });
});
