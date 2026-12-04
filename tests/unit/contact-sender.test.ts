import { describe, expect, it } from "vitest";

import { contactSender, senderName } from "../../src/lib/contact-sender";

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const member = { firstName: "Bryony", lastName: "Tallis", email: "bryony@example.org" };

describe("contactSender", () => {
  it("takes a signed-in person's name and email from the record when the form posts neither", () => {
    // The four contact forms show a signed-in person a statement, not fields.
    expect(contactSender(form({ message: "Hello" }), member)).toEqual({ name: "Bryony Tallis", email: "bryony@example.org" });
  });

  it("takes a guest's typed name and email, trimmed", () => {
    expect(contactSender(form({ name: " Robin Reviewer ", email: " robin@example.org " }), null)).toEqual({ name: "Robin Reviewer", email: "robin@example.org" });
  });

  it("leaves both blank for a guest who typed nothing, so the relay refuses it", () => {
    expect(contactSender(form({}), null)).toEqual({ name: "", email: "" });
  });

  it("signs with the first name alone when the record has no last name", () => {
    expect(senderName({ ...member, lastName: "" })).toBe("Bryony");
  });
});
