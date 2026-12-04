import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ORG_CHARITY_NUMBER, ORG_NAME } from "../../src/lib/org.js";
import { bookingTerms, editableEmailDef, editableEmails, fillDetails, fillStatus, fillTemplate, MEMBERSHIP_WELCOME_LISTING_LINE, NAMELESS_GREETING, type SystemEmailKey } from "../../src/lib/system-email-templates.js";

describe("booking confirmation terms", () => {
  it("states the refund rule only for a paid place", () => {
    expect(bookingTerms({ paid: true, personalLink: false })).toMatch(/refund your booking in full/);
    expect(bookingTerms({ paid: false, personalLink: false })).toBe("");
  });
  it("says the link is not to be shared only when it is personal", () => {
    expect(bookingTerms({ paid: false, personalLink: true })).toMatch(/don’t share/);
    expect(bookingTerms({ paid: true, personalLink: false })).not.toMatch(/share/);
  });
});

describe("system-email templates (pure)", () => {
  it("fills known placeholders and leaves unknown tokens visible", () => {
    expect(fillTemplate("Dear {first_name}, welcome.", { first_name: "Jane" })).toBe("Dear Jane, welcome.");
    expect(fillTemplate("renews on {date} for {price}", { date: "1 Aug", price: "£50.00" })).toBe("renews on 1 Aug for £50.00");
    // A missing var is left as the literal token (visible, not silently blank).
    expect(fillTemplate("Hi {first_name}", {})).toBe("Hi {first_name}");
    // No placeholders → unchanged.
    expect(fillTemplate("plain text", { x: "y" })).toBe("plain text");
  });

  // A guest who booked with an address and no name holds an EMPTY first name
  // (services/events.ts `findOrCreatePerson`), never the front of the address.
  // Every template opens "Dear {first_name},", so the blank has to become a
  // greeting rather than "Dear ,".
  it("greets a person with no name neutrally, and only them", () => {
    expect(NAMELESS_GREETING).toBe("Hello,");
    expect(fillTemplate("Dear {first_name},\n\nThank you for booking.", { first_name: "" })).toBe("Hello,\n\nThank you for booking.");
    expect(fillTemplate("Dear {first_name},\n\nThank you.", { first_name: "   " })).toBe("Hello,\n\nThank you.");
    expect(fillTemplate("Dear {first_name},", { first_name: "Jane" })).toBe("Dear Jane,");
    // A send that never passed the var is the visible-literal rule, not a greeting.
    expect(fillTemplate("Dear {first_name},", {})).toBe("Dear {first_name},");
    // Every catalogued opener is the one this rewrites, so none can render "Dear ,".
    for (const def of editableEmails()) {
      if (!def.placeholders.some((p) => p.token === "first_name")) continue;
      expect(fillTemplate(def.defaults.body, { ...def.sample, first_name: "" }), def.key).not.toMatch(/Dear\s*,/);
    }
  });

  it("every editable template is well-formed and self-consistent", () => {
    for (const def of editableEmails()) {
      expect(def.defaults.subject.length).toBeGreaterThan(0);
      expect(def.defaults.heading.length).toBeGreaterThan(0);
      expect(def.defaults.body.length).toBeGreaterThan(0);
      // action templates carry a CTA label; notice templates don't need one.
      if (def.kind === "action") expect(def.defaults.ctaLabel).toBeTruthy();
      // Every placeholder token has a sample value (so the admin preview renders).
      for (const p of def.placeholders) expect(def.sample).toHaveProperty(p.token);
      // Filling body + subject + any detail values with the sample leaves no
      // unresolved declared token.
      const surfaces = [def.defaults.body, def.defaults.subject, ...(def.details ?? []).map((d) => d.value), def.status?.strong ?? "", def.status?.rest ?? ""];
      for (const text of surfaces) {
        const filled = fillTemplate(text, def.sample);
        for (const p of def.placeholders) expect(filled).not.toContain(`{${p.token}}`);
      }
    }
  });

  it("has no em dashes in any recipient-facing copy, or in what staff read about it", () => {
    for (const def of editableEmails()) {
      const copy = [
        def.defaults.subject,
        def.defaults.heading,
        def.defaults.body,
        def.defaults.ctaLabel ?? "",
        def.defaults.footerNote ?? "",
        ...(def.details ?? []).flatMap((d) => [d.label, d.value]),
        def.status?.strong ?? "",
        def.status?.rest ?? "",
        ...Object.values(def.sample),
        // The System emails list and the template's own page.
        def.name,
        def.when,
        ...def.placeholders.map((p) => p.label),
      ];
      for (const text of copy) expect(text, `${def.key}: "${text}"`).not.toContain("—");
    }
  });

  it("looks templates up by key", () => {
    expect(editableEmailDef("password-reset")?.kind).toBe("action");
    // `membership-renewed` is a receipt: it tells a member their payment went
    // through and asks nothing. `membership-renewal-advance` carries a "Check my
    // details" button, so it is an action.
    expect(editableEmailDef("membership-renewed")?.kind).toBe("notice");
    expect(editableEmailDef("membership-renewal-advance")?.kind).toBe("action");
    expect(editableEmailDef("nope")).toBeUndefined();
  });

  it("drops a detail row the sender filled with nothing, and keeps a missing one visible", () => {
    const details = [
      { label: "Where", value: "{where}" },
      { label: "Joining link", value: "{joining_link}" },
      { label: "Paid", value: "{paid}" },
    ];
    // An in-person event has no link: the row goes, not a blank beside a label.
    expect(fillDetails(details, { where: "The Foundry", joining_link: "", paid: "£45" })).toEqual([
      { label: "Where", value: "The Foundry" },
      { label: "Paid", value: "£45" },
    ]);
    // Whitespace is nothing too.
    expect(fillDetails(details, { where: "Online", joining_link: "   ", paid: "Free" })).toHaveLength(2);
    // A var the sender FORGOT stays as its literal token — the same rule as
    // fillTemplate — so a broken send is visible rather than quietly shorter.
    expect(fillDetails(details, { where: "Online", paid: "Free" })).toContainEqual({ label: "Joining link", value: "{joining_link}" });
    expect(fillDetails(undefined, {})).toEqual([]);
  });

  // The site's apostrophes curl, and so do the emails': a straight one beside
  // the frame's own "You’re receiving this" reads as a different hand.
  it("curls every apostrophe a recipient or the office reads", () => {
    for (const def of editableEmails()) {
      const copy = [
        def.defaults.subject,
        def.defaults.heading,
        def.defaults.body,
        def.defaults.ctaLabel ?? "",
        def.defaults.footerNote ?? "",
        ...(def.details ?? []).flatMap((d) => [d.label, d.value]),
        def.status?.strong ?? "",
        def.status?.rest ?? "",
        ...Object.values(def.sample),
        def.name,
        def.when,
        ...def.placeholders.map((p) => p.label),
      ];
      for (const text of copy) expect(text, `${def.key}: "${text}"`).not.toContain("'");
    }
    expect(MEMBERSHIP_WELCOME_LISTING_LINE).not.toContain("'");
  });

  // The catalogue is not all of it: a sender fills some placeholders with its
  // own words (the event-cancelled note when staff give no reason, the
  // donation receipt's Gift Aid line). Every string literal inside a sender's
  // `vars: { … }` is read here too.
  it("curls every apostrophe a sender fills into a placeholder", () => {
    const files = (readdirSync("src", { recursive: true }) as string[]).filter((f) => /\.ts$/.test(f)).map((f) => join("src", f));
    const straight: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      if (!/sendSystemEmail|sendOnce\(/.test(src)) continue;
      for (const at of src.matchAll(/\bvars: \{/g)) {
        let depth = 0;
        let end = at.index! + at[0].length - 1;
        for (; end < src.length; end++) {
          if (src[end] === "{") depth++;
          else if (src[end] === "}" && --depth === 0) break;
        }
        const block = src.slice(at.index!, end);
        for (const lit of block.matchAll(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)) {
          if (/[A-Za-z]'[A-Za-z]/.test(lit[0])) straight.push(`${file}: ${lit[0]}`);
        }
      }
    }
    expect(straight).toEqual([]);
  });
});

describe("the gold status row", () => {
  // ds/patterns.html, Email: "a system email with a deadline opens with the
  // gold notice". The list is the emails whose date costs the member something
  // if it passes: their membership or their registration.
  const WITH_A_DEADLINE: SystemEmailKey[] = [
    "payment-failed",
    "membership-renewal-due",
    "membership-renewal-due-student",
    "membership-first-year-ending",
    "membership-first-year-ending-student",
    "registration-renewal-due",
    "reaccreditation-due",
  ];

  it("heads every email with a deadline, and no other", () => {
    const withStatus = editableEmails().filter((d) => d.status).map((d) => d.key);
    expect(withStatus.sort()).toEqual([...WITH_A_DEADLINE].sort());
  });

  it("names a date in every row, filled from a declared placeholder", () => {
    for (const key of WITH_A_DEADLINE.filter((k) => k !== "payment-failed")) {
      const def = editableEmailDef(key)!;
      const tokens = [...def.status!.strong.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      expect(tokens.length, `${key}: the strong half carries the date`).toBeGreaterThan(0);
      for (const t of tokens) expect(def.placeholders.map((p) => p.token), `${key}: {${t}}`).toContain(t);
    }
  });

  // 🛑 Stripe retries on its own schedule and cancels the subscription after
  // the last retry, which ends the membership that day (`cancel_membership`,
  // services/stripe.ts). No date is certain when the first failure is told,
  // so the row names the errand and promises none.
  it("names no date in the payment-failed row", () => {
    const def = editableEmailDef("payment-failed")!;
    expect(`${def.status!.strong} ${def.status!.rest ?? ""}`).not.toMatch(/\{\w+\}/);
    expect(def.placeholders.map((p) => p.token)).toEqual(["first_name"]);
  });

  it("does not say the deadline twice: the body no longer carries the sentence the row took", () => {
    for (const key of WITH_A_DEADLINE) {
      const def = editableEmailDef(key)!;
      expect(def.defaults.body, key).not.toContain(def.status!.strong);
      if (def.status!.rest) expect(def.defaults.body, key).not.toContain(def.status!.rest);
    }
  });

  it("is left out when its date was filled with nothing, and shows a forgotten one", () => {
    const status = { strong: "Please renew by {date}.", rest: "We have no payment card for you." };
    expect(fillStatus(status, { date: "" })).toBeNull();
    expect(fillStatus(status, { date: "  " })).toBeNull();
    expect(fillStatus(status, {})).toEqual({ strong: "Please renew by {date}.", rest: "We have no payment card for you." });
    expect(fillStatus(undefined, {})).toBeNull();
  });

  // A phone breaking "by 14" / "August 2027." splits the one fact the row is for.
  it("keeps a filled date on one line, and the row's own words free to wrap", () => {
    const status = { strong: "Please renew by {date}.", rest: "We have no payment card for you." };
    expect(fillStatus(status, { date: "14 August 2027" })).toEqual({ strong: "Please renew by 14\u00a0August\u00a02027.", rest: "We have no payment card for you." });
    expect(fillStatus({ strong: "Please submit your renewal by {deadline}." }, { deadline: "30 June" })).toEqual({ strong: "Please submit your renewal by 30\u00a0June." });
  });
});

describe("the three emails that follow money", () => {
  // Stripe's own receipt and refund emails are off (docs/stripe-go-live.md §4),
  // so these are the only copies a payer gets. Each is a facts panel; the rows
  // a send may leave empty are named here so a rename cannot quietly turn a
  // conditional row into a permanent blank.

  it("confirms a booking with the joining link as an optional row and a button to the account", () => {
    const def = editableEmailDef("booking-confirmed")!;
    expect(def.category).toBe("events");
    expect(def.kind).toBe("action");
    expect(def.details!.map((d) => d.label)).toEqual(["Event", "When", "Where", "Joining link", "Places", "Paid"]);
    // The account's button, never a heading on it: the account page names
    // its booking list differently depending on what else is booked. The body
    // says nothing about an account, because a guest has none
    // (services/payment-emails.ts sends them no button).
    expect(def.defaults.ctaLabel).toBe("Go to your account");
    expect(def.defaults.body).not.toMatch(/account/i);
    expect(fillTemplate(def.defaults.subject, def.sample)).toBe("Your place at Existential Perspectives on Anxiety");
  });

  it("names the payee off lib/org.ts on both receipts, never a re-typed number", () => {
    for (const key of ["donation-receipt", "purchase-receipt"] as const) {
      const def = editableEmailDef(key)!;
      expect(def.category).toBe("account");
      expect(def.kind).toBe("notice");
      const payee = def.sample.charity!;
      expect(payee).toContain(ORG_NAME);
      if (ORG_CHARITY_NUMBER) expect(payee).toContain(ORG_CHARITY_NUMBER);
    }
    // Gift Aid is a row on the gift receipt only, and only where declared.
    expect(editableEmailDef("donation-receipt")!.details!.map((d) => d.label)).toContain("Gift Aid");
    expect(editableEmailDef("purchase-receipt")!.details!.map((d) => d.label)).not.toContain("Gift Aid");
  });

  it("says the refunded amount in the subject, in the cancellation email's own words", () => {
    const def = editableEmailDef("payment-refunded")!;
    expect(fillTemplate(def.defaults.subject, def.sample)).toBe("We’ve refunded £45");
    // The sentence booking-cancelled fills into its {refund} line, so a member
    // who has had both reads one voice.
    expect(def.defaults.body).toContain("It goes back to the card you paid with, and usually appears within 5 to 10 working days.");
  });
});

describe("the cancelled-booking emails", () => {
  it("says a member's own cancel in one voice, and leaves the staff cancel as it was", () => {
    const own = editableEmailDef("booking-cancelled-own")!;
    expect(fillTemplate(own.defaults.subject, own.sample)).toBe("You’ve cancelled your place at Existential Perspectives on Anxiety");
    expect(own.defaults.body.split("\n\n")[1]).toBe("You’ve cancelled your place at the event above.");
    expect(own.defaults.body).not.toContain("{note}");
    const staff = editableEmailDef("booking-cancelled")!;
    expect(staff.defaults.subject).toBe("Your booking for {event_title} has been cancelled");
    expect(staff.defaults.body).toBe("Dear {first_name},\n\nWe’ve cancelled your place at the event above.\n\n{note}\n\n{refund}\n\nIf this wasn’t what you expected, please get in touch and we’ll put it right.");
  });
});

describe("an email that greets somebody by name", () => {
  it("opens with their first name; only a supervisor, who may not be a member, is greeted by the name a member gave", () => {
    const greeted = editableEmails().filter((def) => /^Dear \{/.test(def.defaults.body));
    expect(greeted.map((def) => def.key)).toEqual(expect.arrayContaining(["cpd-certificate", "renewal-approved", "supervision-confirm"]));
    for (const def of greeted) {
      const token = def.defaults.body.match(/^Dear \{(\w+)\},/)?.[1];
      expect(token, def.key).toBe(def.key === "supervision-confirm" ? "supervisor_name" : "first_name");
      // A member is greeted by first name, never their whole name; the
      // supervisor is told which member listed them.
      if (def.key !== "supervision-confirm") expect(def.placeholders.map((p) => p.token), def.key).not.toContain("member_name");
      if (token === "first_name") expect(def.sample.first_name, def.key).not.toContain(" ");
    }
    expect(editableEmailDef("supervision-confirm")!.defaults.body).toContain(`{member_name}, a member of the ${ORG_NAME}, has listed you`);
  });
});

describe("a new sign-in email", () => {
  it("asks the new address to confirm with no name in it, since the account typed both", () => {
    const def = editableEmailDef("email-change-confirm")!;
    expect(def.category).toBe("account");
    expect(def.kind).toBe("action");
    expect(def.placeholders).toEqual([]);
    expect(Object.values(def.defaults).join("\n")).not.toMatch(/\{\w+\}/);
    expect(def.defaults.ctaLabel).toBe("Confirm my email address");
  });

  it("tells the old address what it changed to, and who to write to if it wasn't them", () => {
    const def = editableEmailDef("email-changed")!;
    expect(def.category).toBe("account");
    expect(def.kind).toBe("notice");
    const body = fillTemplate(def.defaults.body, def.sample);
    expect(body).toContain(def.sample.new_email);
    expect(body).toContain(def.sample.contact_email);
    expect(body).not.toMatch(/\{\w+\}/);
  });
});

describe("the UKCP renewal emails", () => {
  it("send a queried renewal back to the account, with a button to it", () => {
    const def = editableEmailDef("renewal-queried")!;
    expect(def.kind).toBe("action");
    expect(def.defaults.ctaLabel).toBe("Open my renewal");
    expect(def.defaults.body).toContain("Please update your renewal in your account and send it again.");
    expect(def.defaults.body).not.toContain("reply");
  });

  it("say nothing about supervisors on receipt: every one confirmed before it could be sent", () => {
    expect(editableEmailDef("registration-renewal-received")!.defaults.body).not.toContain("supervis");
  });
});
