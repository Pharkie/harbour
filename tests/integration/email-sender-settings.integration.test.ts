import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ORG_DOMAIN, ORG_NAME } from "../../src/lib/org.js";
import { DEFAULT_SEND_COUNTDOWN_SECONDS, SEND_COUNTDOWN_OPTIONS } from "../../src/lib/send-countdown.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

// The Emails settings page offers "From name" and "From address", and the send
// path must read them: a field written to app_settings and never looked at
// again lets a staff member change who email comes from, press Save, get
// "Settings saved.", and have changed nothing.
//
// The domain is fixed. SES will only send from a domain the Society has
// verified, so a free-text address is mail that silently never leaves. The
// office picks the mailbox; Harbour appends the domain.
//
// These tests pin both halves — that the domain cannot be escaped, and that the
// saved value is what the send path would actually use. The second is the one
// that matters: without it the fields could be decorative and every test here
// would still pass.
describe.skipIf(!hasDb)("the configured email sender (integration)", () => {
  let settings: typeof import("../../src/services/settings.js");
  const superadmin = { id: "00000000-0000-0000-0000-0000000000f1", role: "superadmin" as const };

  beforeAll(async () => {
    await getTestDb();
    settings = await import("../../src/services/settings.js");
  });
  beforeEach(async () => resetDb());

  describe("senderLocalPart", () => {
    it("keeps only the part before the @, so a pasted address can't change the domain", () => {
      expect(settings.senderLocalPart("membership@evil.example.com")).toBe("membership");
      expect(settings.senderLocalPart("info@" + ORG_DOMAIN)).toBe("info");
    });

    it("normalises what a person actually types", () => {
      expect(settings.senderLocalPart("  Membership  ")).toBe("membership");
      expect(settings.senderLocalPart("no reply!")).toBe("noreply");
      expect(settings.senderLocalPart("news.letter+2026")).toBe("news.letter+2026");
    });

    it("never returns something that can't be a mailbox", () => {
      // An empty or all-punctuation value would otherwise assemble "@domain",
      // which SES rejects — and the failure would appear at send time, far from
      // the person who typed it.
      expect(settings.senderLocalPart("")).toBe("noreply");
      expect(settings.senderLocalPart("...")).toBe("noreply");
      expect(settings.senderLocalPart("!!!")).toBe("noreply");
      expect(settings.senderLocalPart("x".repeat(200)).length).toBeLessThanOrEqual(64);
    });
  });

  it("saves the mailbox and assembles it onto the verified domain", async () => {
    await settings.updateSettings(superadmin, { email: { fromName: "Example Membership", fromLocal: "membership@somewhere-else.test" } });
    const view = await settings.getSettings(superadmin);
    expect(view.email.fromLocal).toBe("membership");
    expect(view.email.fromEmail, "the domain is not the office's to change").toBe(`membership@${ORG_DOMAIN}`);
  });

  it("is the From the send path would actually use", async () => {
    await settings.updateSettings(superadmin, { email: { fromName: "Example Membership", fromLocal: "membership" } });
    expect(await settings.configuredSenderHeader()).toBe(`Example Membership <membership@${ORG_DOMAIN}>`);

    // And it follows a later edit, rather than being read once at startup.
    await settings.updateSettings(superadmin, { email: { fromLocal: "journal" } });
    expect(await settings.configuredSenderHeader()).toBe(`Example Membership <journal@${ORG_DOMAIN}>`);
  });

  it("falls back to the Society's name rather than an empty display name", async () => {
    await settings.updateSettings(superadmin, { email: { fromName: "   ", fromLocal: "noreply" } });
    const header = await settings.configuredSenderHeader();
    expect(header).toBe(`${ORG_NAME} <noreply@${ORG_DOMAIN}>`);
    // Never "Harbour", which is the platform's internal name and one no member
    // has ever seen.
    expect(header).not.toMatch(/Harbour/);
  });

  it("quotes a display name with a comma, and keeps a line break out of the header", async () => {
    // Unquoted, "Society, the office <…>" is two mailboxes to SES, and every
    // message sent from it would be refused.
    await settings.updateSettings(superadmin, { email: { fromName: "Example, the office", fromLocal: "info" } });
    expect(await settings.configuredSenderHeader()).toBe(`"Example, the office" <info@${ORG_DOMAIN}>`);

    await settings.updateSettings(superadmin, { email: { fromName: "Example Office\r\nBcc: x@evil.example" } });
    const header = await settings.configuredSenderHeader();
    expect(header).toBe(`"Example Office Bcc: x@evil.example" <info@${ORG_DOMAIN}>`);
    expect(header).not.toMatch(/[\r\n]/);
  });

  it("saves the rest of the email slice when an admin page from before the cap went still sends it", async () => {
    // A browser tab opened on the previous release PATCHes the whole email
    // slice, `maxAutomaticRecipients` included. The field is ignored; its
    // neighbours save.
    await settings.updateSettings(superadmin, { email: { fromName: "Example Office", maxAutomaticRecipients: 0 } as never });
    const view = await settings.getSettings(superadmin);
    expect(view.email.fromName).toBe("Example Office");
    expect(view.email).not.toHaveProperty("maxAutomaticRecipients");
  });

  /**
   * 🛑 THE UNDO WINDOW ON A LIVE SEND — the second number on this screen, saved
   * through the same PATCH, and the one with the sharpest edge.
   *
   * What is pinned here is the WRITE path and the reader the sender calls. What
   * the sender DOES with each value — 0 skipping `starting` altogether — is in
   * tests/integration/campaign-send-controls.integration.test.ts, where there
   * are real recipient rows to assert against.
   */
  describe("the delay before a live send", () => {
    const waitNow = async () => (await settings.getSettings(superadmin)).email.bulkSendCountdownSeconds;

    it("starts at 30", async () => {
      expect(await waitNow()).toBe(DEFAULT_SEND_COUNTDOWN_SECONDS);
      expect(await settings.sendCountdownSeconds()).toBe(DEFAULT_SEND_COUNTDOWN_SECONDS);
    });

    it("saves each of the four, and the sender's reader sees it", async () => {
      for (const secs of SEND_COUNTDOWN_OPTIONS) {
        await settings.updateSettings(superadmin, { email: { bulkSendCountdownSeconds: secs } });
        expect(await waitNow(), `${secs} should save`).toBe(secs);
        // The half that matters: `sendCountdownSeconds` is what `sendCampaign`
        // calls, so a value that saves but never reaches it is the "editable
        // field nothing reads" defect this whole file exists for.
        expect(await settings.sendCountdownSeconds(), `${secs} should reach the sender`).toBe(secs);
      }
    });

    it("🛑 stores zero — it is a real choice, not an empty field", async () => {
      // A delay of 0 is the office saying, deliberately, that it does not want
      // the undo.
      await settings.updateSettings(superadmin, { email: { bulkSendCountdownSeconds: 0 } });
      expect(await waitNow()).toBe(0);
      expect(await settings.sendCountdownSeconds()).toBe(0);
    });

    it("refuses anything that is not one of the four, leaving the stored value alone", async () => {
      await settings.updateSettings(superadmin, { email: { bulkSendCountdownSeconds: 60 } });
      for (const bad of [45, 1, -30, 29.5, 3600, Number.NaN, null, undefined, "30" as unknown as number]) {
        await settings.updateSettings(superadmin, { email: { bulkSendCountdownSeconds: bad as number } });
        expect(await waitNow(), `${String(bad)} must leave 60 standing`).toBe(60);
      }
    });

    it("🛑 falls back to 30 when there is no settings row at all — never to 0", async () => {
      // The SAFER answer is the wait. A broken settings read must not be able
      // to silently remove the one window in which a wrong send can be stopped.
      const schema = await import("../../src/db/schema/index.js");
      const testDb = await getTestDb();
      await testDb.delete(schema.appSettings);
      expect(await settings.sendCountdownSeconds()).toBe(DEFAULT_SEND_COUNTDOWN_SECONDS);
    });

    it("records who changed it, and which way — including the turn to Off", async () => {
      const schema = await import("../../src/db/schema/index.js");
      const testDb = await getTestDb();
      await testDb.insert(schema.members).values({ id: superadmin.id, email: "su@example.com", firstName: "Su", lastName: "Per" }).onConflictDoNothing();

      await settings.updateSettings(superadmin, { email: { bulkSendCountdownSeconds: 0 } });
      const [entry] = await testDb.select().from(schema.auditLog).where(eq(schema.auditLog.action, "email.send_countdown_changed"));
      expect(entry, "turning the undo off must leave a trail").toBeTruthy();
      expect(entry!.subjectLabel).toBe("Off");
      expect(entry!.detail).toMatchObject({ from: "30 seconds", to: "Off", seconds: 0 });

      // A save that does not change it writes nothing — an audit trail padded
      // with "changed from 0 to 0" is one nobody reads.
      await settings.updateSettings(superadmin, { email: { bulkSendCountdownSeconds: 0 } });
      const all = await testDb.select().from(schema.auditLog).where(eq(schema.auditLog.action, "email.send_countdown_changed"));
      expect(all).toHaveLength(1);
    });
  });
});
