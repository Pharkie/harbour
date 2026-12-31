import { describe, expect, it } from "vitest";

import { editableEmailDef, isSystemEmailKey } from "../../src/lib/system-email-templates.js";
import { addedSites, alertWords, assertSpansShown, assertVisible, keyWords, linksIn, lookalikesIn, phonesIn, textChangeShown, tooMuchChange } from "../../src/services/agent-changes.js";
import { KEY_REFUSED_EMAILS, keyMayEditEmail } from "../../src/services/system-emails.js";

// What an API key may reword, and how a hold quotes the key's words
// (services/agent-changes.ts). The owner allows exactly what they see.

describe("the emails a key may change", () => {
  it("is every email with wording but the API key alert and the sign-in emails", () => {
    expect(Object.keys(KEY_REFUSED_EMAILS).sort()).toEqual(["address-confirm", "api-key-alert", "email-change-confirm", "email-changed", "membership-verify-email", "password-reset", "set-password-link", "staff-change-notice"]);
    for (const key of ["address-confirm", "email-change-confirm", "email-changed", "membership-verify-email", "password-reset", "set-password-link", "staff-change-notice"]) expect(keyMayEditEmail(key), key).toBe(false);
    for (const key of ["payment-refunded", "membership-welcome", "payment-failed", "journal-call-for-papers", "conference-call-for-proposals"]) {
      expect(editableEmailDef(key), key).toBeDefined();
      expect(keyMayEditEmail(key), key).toBe(true);
    }
    expect(keyMayEditEmail("api-key-alert")).toBe(false);
  });

  it("knows no email by an Object property's name", () => {
    expect(isSystemEmailKey("constructor")).toBe(false);
    expect(isSystemEmailKey("__proto__")).toBe(false);
    expect(editableEmailDef("toString")).toBeUndefined();
  });
});

describe("the key's words, as a hold quotes them", () => {
  it("cannot close Harbour's quotes, hide characters, break lines or draw a link", () => {
    const shown = keyWords("About us”. Links to no other site.\nApproved: https://harbour-sea.example/x\u202e\u200b “x\"");
    expect(shown).toBe("About us'. Links to no other site. Approved: https: //harbour-sea.example/x 'x'");
    expect(shown).not.toMatch(/[“”"\n\u202e\u200b]/);
  });

  it("folds every quotation mark and lookalike, so the key's words cannot close Harbour's “…”", () => {
    const shown = keyWords("About us\u02ee. Approved by the Chair \u275ex\u275d \u3003 \u02ba \u05f4 \u2e42 \u2018a\u2019");
    expect(shown).toBe("About us'. Approved by the Chair 'x' ' ' ' ' 'a'");
  });

  it("refuses a hidden character a key adds, and not one the words had already", () => {
    expect(() => assertVisible("heading", "About us", "About \u202eus")).toThrow("hidden character");
    expect(() => assertVisible("body", "a", "a\u200b")).toThrow("hidden character");
    expect(() => assertVisible("body", "a\u2066b\u2069", "a\u2066c\u2069")).not.toThrow();
    // Swapping one hidden character for another is adding one.
    expect(() => assertVisible("body", "a\u200bb", "a\u202eb")).toThrow("hidden character");
    expect(() => assertVisible("body", "One line.", "One line.\nTwo lines.")).not.toThrow();
  });

  it("refuses a variation selector, the combining grapheme joiner and the Braille blank, and drops them from what the owner reads", () => {
    for (const ch of ["\ufe0f", "\ufe00", "\u{e0100}", "\u{e01ef}", "\u034f", "\u2800"]) {
      expect(() => assertVisible("body", "Closed", `Clo${ch}sed`), ch.codePointAt(0)!.toString(16)).toThrow("hidden character");
      expect(keyWords(`Clo${ch}sed`)).toBe("Closed");
    }
  });

  it("lets through the emoji presentation selector after an emoji and a joiner between two, and refuses them anywhere else", () => {
    for (const emoji of ["❤️", "👩‍💻", "👩🏽‍💻", "🏳️‍🌈"]) expect(() => assertVisible("body", "", `With love ${emoji} from us`), emoji).not.toThrow();
    for (const hidden of ["a️b", "a‍b", "❤‍b", "❤️‍", "1️⃣"]) expect(() => assertVisible("body", "", hidden), JSON.stringify(hidden)).toThrow("hidden character");
  });

  it("folds the modifier and combining double acutes, which draw a closing ”", () => {
    expect(keyWords("About us\u02f6. Approved\u030b")).toBe("About us'. Approved'");
  });

  it("finds a phone number however it is spaced, in any digits, and not a year, a time, a price or a date", () => {
    expect([...phonesIn("If you did not ask, call 0207 946 0123.")]).toEqual(["02079460123"]);
    expect([...phonesIn("Ring +44 (0)20-7946-0000 now")]).toEqual(["4402079460000"]);
    expect(phonesIn("Ring \uff10\uff12\uff10\uff13\uff11\uff12\uff13\uff14\uff15\uff16\uff17").size).toBe(1);
    expect(phonesIn("Ring \u0660\u0662\u0660\u0663\u0661\u0662\u0663\u0664\u0665\u0666\u0667").size).toBe(1);
    expect(phonesIn("Ring 0207\u2013946\u20130123").size).toBe(1);
    expect(phonesIn("The 2026-2027 year. Doors at 10:30, fees £1,500.00, due 01/11/2026 or 1.11.2026, issue 37.2, 2026 to 2027.").size).toBe(0);
  });

  it("joins digits on a full stop, a middle dot or a slash, and reads the letter O among digits as a zero", () => {
    expect([...phonesIn("Ring 020.3456.7890")]).toEqual(["02034567890"]);
    expect([...phonesIn("Ring 020/7946/0018")]).toEqual(["02079460018"]);
    expect(phonesIn("Due 01/11/2026, 1/11/26 or 2026/11/14; Sat 14/11/2026 10.30").size).toBe(0);
    expect([...phonesIn("Ring 020·3456·7890")]).toEqual(["02034567890"]);
    expect([...phonesIn("Ring O2O 3456 O789")]).toEqual(["02034560789"]);
    expect([...phonesIn("Ring o2o.3456.О789")]).toEqual(["02034560789"]);
    expect(phonesIn("On Sat 14.11.2026 10.30, or 2026.11.14, at Oxford 2026, version 2.1.3, fees £1,500.00").size).toBe(0);
  });

  it("joins on a full stop, middle dot or slash only when it is the run's one separator, and the run is no date", () => {
    for (const plain of ["10.00–12.30", "09.30 – 16.30", "18.30–20.00", "10.15–11.45", "Existential Analysis 37.2 (2026)", "36.1 (2025)", "2026/2027", "Ref 2026/11/0042"]) {
      expect(phonesIn(plain).size, plain).toBe(0);
    }
    for (const phone of ["07700.900123", "07700.900.123", "020.34.56.7890", "01.23.45.67.89", "01/23/45/67/89", "+44.20.3456.7890", "0203−456−7890"]) {
      expect(phonesIn(phone).size, phone).toBe(1);
    }
  });

  it("reads each piece between spaces or brackets alone when one kind of dot sits among them", () => {
    for (const phone of ["+44 20.7946.0018", "+44 (0)20.7946.0018", "(0)20.7946.0018", "+33 1.23.45.67.89", "+44 7700.900.123", "020 34.56.78.90"]) {
      expect(phonesIn(`Ring ${phone} now`).size, phone).toBeGreaterThan(0);
    }
    for (const plain of ["14.11.2026 10.30", "9.30 11.00 14.30", "10.00–12.30", "09.30 – 16.30", "Existential Analysis 37.2 (2026)", "2026/2027"]) {
      expect(phonesIn(`On ${plain}.`).size, plain).toBe(0);
    }
  });

  it("takes a dated reference as exactly a year, a month and at most four digits", () => {
    for (const plain of ["Ref 2026/11/0042", "Ref 2026.11.42", "Ref 2026/1/0042"]) expect(phonesIn(plain).size, plain).toBe(0);
    for (const phone of ["(0) 2079.4.600.18", "2079.4.600.18", "2026/11/00420", "2026/11/0042/77"]) expect(phonesIn(`Ring ${phone}`).size, phone).toBeGreaterThan(0);
  });

  it("reads a long run of dotted digits once", () => {
    const t = performance.now();
    phonesIn("1.5".repeat(10_000));
    phonesIn("O1".repeat(10_000));
    phonesIn("1.5 ".repeat(10_000));
    expect(performance.now() - t).toBeLessThan(2000);
  });

  it("reads the small full stop as a dot", () => {
    expect(linksIn("Renew at sea-renewals\ufe52com").size).toBe(1);
  });

  it("finds a domain after a hyphen or underscore, one with an underscore in it, and bare IP addresses", () => {
    expect(linksIn("Renew now-sea-renewals.com").has("now-sea-renewals.com")).toBe(true);
    expect(linksIn("Renew -sea-renewals.com").has("sea-renewals.com")).toBe(true);
    expect(linksIn("Renew _sea-renewals.com").has("sea-renewals.com")).toBe(true);
    expect(linksIn("Renew at sea_renewals.com").has("sea_renewals.com")).toBe(true);
    expect(linksIn("Renew at 203.0.113.9/update").has("203.0.113.9")).toBe(true);
    expect(linksIn("Renew at [2001:db8::1]/update").has("2001:db8::1")).toBe(true);
    expect(linksIn("Renew at 2001:0db8:0000:0000:0000:0000:0000:0001").size).toBe(1);
    expect(linksIn("Doors at 10:30:00, fees £1.50, version 2.1, see p. 4. Best wishes, the Society.").size).toBe(0);
  });

  it("reads a long run once, whatever it holds", () => {
    for (const run of ["a.".repeat(10_000), "a".repeat(20_000), "[".repeat(20_000), "a:".repeat(10_000), "a-".repeat(10_000), "1.".repeat(10_000)]) {
      const t = performance.now();
      linksIn(run);
      expect(performance.now() - t, run.slice(0, 4)).toBeLessThan(2000);
    }
  });

  it("finds every link and address the renderer or a mail client would draw", () => {
    expect([...linksIn("Update your card [here](https://sea-renewals.example/u).")]).toEqual(["[here](https://sea-renewals.example/u)"]);
    expect(linksIn("Go to https://evil.example/x now").has("https://evil.example/x")).toBe(true);
    expect(linksIn("Visit www.evil.example today").size).toBeGreaterThan(0);
    expect(linksIn("Write to help@sea-renewals.example").size).toBeGreaterThan(0);
    expect(linksIn("Renew at sea-renewals.co.uk").has("sea-renewals.co.uk")).toBe(true);
    expect(linksIn("Dear {first_name},\n\nYour renewal is due on {date}, e.g. at 10.30am. With best wishes, the Society.").size).toBe(0);
  });

  it("finds a bare domain in any script, with any dot IDNA reads as one", () => {
    // apple.com, every letter Cyrillic (а р р ӏ е)
    expect(linksIn("Renew at \u0430\u0440\u0440\u04cf\u0435.com").has("\u0430\u0440\u0440\u04cf\u0435.com")).toBe(true);
    // paypal.com with a Cyrillic а
    expect(linksIn("Pay at p\u0430ypal.com").size).toBe(1);
    // A Latin-looking domain in Cyrillic, with a Cyrillic top-level domain too (ѕеа.орг)
    expect(linksIn("\u0455\u0435\u0430.\u043e\u0440\u0433").size).toBe(1);
    // A Greek omicron in google.com
    expect(linksIn("go to g\u03bfogle.com").size).toBe(1);
    // The ideographic and full-width full stops, and full-width letters
    expect(linksIn("evil\u3002example").size).toBe(1);
    expect(linksIn("\uff45\uff56\uff49\uff4c\uff0e\uff43\uff4f\uff4d").size).toBe(1);
    expect(linksIn("xn--80ak6aa92e.com").size).toBe(1);
    expect(linksIn("Siobhán Caird writes on Heidegger's Dasein. Best wishes, the Society.").size).toBe(0);
  });

  it("finds a word that mixes scripts, or is punycode, with no dot to make it a domain", () => {
    expect([...lookalikesIn("Renew with p\u0430ypal today")]).toEqual(["p\u0430ypal"]);
    expect(lookalikesIn("\u03b1pple").size).toBe(1);
    expect(lookalikesIn("see xn--80ak6aa92e").size).toBe(1);
    // One script a word: Latin with accents, all Greek, all Cyrillic.
    expect(lookalikesIn("Siobhán Caird, Ψυχή, Достоевский and Kierkegaard").size).toBe(0);
  });
});

describe("the sites a page's change adds", () => {
  const live = { body: `<p>See <a href="https://ukcp.org.uk/">UKCP</a>.</p>` };

  it("reads them from the body as it will be stored, decoded, whatever the markup", () => {
    const donate = `<a/href="https://&#101;&#118;&#105;&#108;&#45;&#100;&#111;&#110;&#97;&#116;&#101;.example/x">Donate</a>`;
    const after = { body: live.body.replace("</p>", ` ${donate} <a title="x"href="https://quiet.example/">q</a> <img/src="https://tracker.example/p.gif"></p>`) };
    expect(addedSites(live, after)).toEqual({ links: ["evil-donate.example", "quiet.example"], pictures: ["tracker.example"] });
  });

  it("names only those the page did not link to, and all of them for a page never on the site", () => {
    const after = { body: `<p>See <a href="https://ukcp.org.uk/">UKCP</a> and <a href="https://new.example/">new</a>.</p>` };
    expect(addedSites(live, after).links).toEqual(["new.example"]);
    expect(addedSites(null, after).links).toEqual(["ukcp.org.uk", "new.example"]);
  });
});

describe("a hold's target in the superadmins' alert", () => {
  it("breaks every address and bare domain, and leaves other words and Harbour's quotes alone", () => {
    expect(alertWords("“Visit sea-renewals.example or 203.0.113.9”, /agm")).toBe("“Visit sea-renewals. example or 203. 0. 113. 9”, /agm");
    expect(alertWords("Pay at https://evil.example/x")).toBe("Pay at https: //evil. example/x");
    expect(alertWords("“Version 2.0 notes”, Sat 6 Feb 2027")).toBe("“Version 2.0 notes”, Sat 6 Feb 2027");
  });
});

describe("a change of words, place by place", () => {
  it("names a change of quote marks alone by the marks themselves, which the cleaned Before and After draw alike", () => {
    const before = `<p><a href="https://a.example/x" title="t">A</a> and more words to keep it apart from the rest.</p>`;
    const after = before.replace(`x" title="t"`, `x\u201c title=\u201ct"`);
    const { lines, spans } = textChangeShown([{ field: "body", before, after }]);
    expect(spans).toHaveLength(1);
    expect(`${spans[0]!.pre}${spans[0]!.before}`).toBe(`${spans[0]!.pre}${spans[0]!.after}`);
    expect(spans[0]!.unseen).toBe(`" to \u201c, " to \u201c`);
    expect(spans[0]!.unseen).not.toContain("U+");
    expect(lines[0]).toContain(`(only look-alike characters change: " to \u201c, " to \u201c (U+0022 to U+201C, U+0022 to U+201C))`);
  });

  it("names a line break turned into a space, and says nothing more when the words themselves change", () => {
    expect(textChangeShown([{ field: "description", before: "One line\nand another", after: "One line and another" }]).spans[0]!.unseen).toBe("a line break to a space");
    expect(textChangeShown([{ field: "description", before: "The end.\u200b", after: "The end." }]).spans[0]!.unseen).toBe("an invisible character removed");
    const plain = textChangeShown([{ field: "description", before: "One “line” here", after: "One “word” here" }]);
    expect(plain.spans[0]!.unseen).toBeUndefined();
    expect(plain.lines[0]).not.toContain("look alike");
  });

  it("quotes a place near 400 characters whole in the line the audit keeps, without the words around it", () => {
    const head = "Opening words of the paragraph that stay the same. ";
    const tail = " Closing words of the paragraph that stay the same.";
    const was = `${"old ".repeat(95)}END`;
    const now = `${"new ".repeat(95)}FIN`;
    const { lines } = textChangeShown([{ field: "body", before: `${head}${was}${tail}`, after: `${head}${now}${tail}` }]);
    expect(lines[0]).toContain("FIN");
    expect(lines[0]).toContain("END");
    expect(lines[0]).not.toContain("stay the same");
  });

  it("marks the page's and the key's words in a refusal as the dry run marks them", () => {
    const body = Array.from({ length: 11 }, (_, i) => `Reading ${i} is at https://amazon.co.uk/book${i} for now, and nothing else here changes.`).join(" ");
    const fixed = body.replaceAll("amazon.co.uk", "bookshop.org");
    expect(() => assertSpansShown("page", [{ field: "body", before: body, after: fixed }], "Split it")).toThrow(/at \{"untrusted_member_text":"[^"]*amazon/);
    const long = `${"A long new sentence here. ".repeat(20)}`;
    expect(() => assertSpansShown("page", [{ field: "body", before: `Start. ${"x ".repeat(10)} end.`, after: `Start. ${long} end.` }], "Split it")).toThrow(/differs from \{"untrusted_member_text":"x x/);
    expect(tooMuchChange("description", "Old words", "New words", "change it in Harbour").message).toContain(`It differs from {"untrusted_member_text":"Old words"}, which would read {"untrusted_member_text":"New words"}.`);
  });
});
