import { describe, expect, it } from "vitest";

import { answerText, type AnswerValue } from "../../src/lib/forms.js";
import { isProposalDecision, proposalAnswer, proposalsCsvTable, type ProposalCsvInput } from "../../src/lib/proposal-review.js";
import { editableEmailDef, fillDetails, fillTemplate } from "../../src/lib/system-email-templates.js";
import { noticeEmail } from "../../src/services/email-templates.js";
import { toCsv } from "../../src/services/exports.js";
import { ORG_SHORT_NAME } from "../../src/lib/org.js";

/**
 * REVIEWING PROPOSALS (docs/conference-proposals.md, PR 3): the decisions, the
 * CSV's columns read from the snapshots alone, and the two decision emails.
 * Who may review is asserted through the API in the integration test.
 */
describe("a decision", () => {
  it("is one of two", () => {
    expect(isProposalDecision("accepted")).toBe(true);
    expect(isProposalDecision("declined")).toBe(true);
    expect(isProposalDecision("maybe")).toBe(false);
    expect(isProposalDecision(null)).toBe(false);
  });
});

describe("an answer as the review screen shows it", () => {
  it("is its text, or its files and no text", () => {
    expect(proposalAnswer({ label: "Bio", kind: "long_text", value: { text: "Leeds." } })).toEqual({ label: "Bio", kind: "long_text", text: "Leeds.", files: [] });
    const files: AnswerValue = { files: [{ key: "forms/f/a.pdf", name: "paper.pdf", bytes: 2048, type: "application/pdf" }] };
    expect(proposalAnswer({ label: "Paper", kind: "file", value: files })).toEqual({ label: "Paper", kind: "file", text: "", files: [{ key: "forms/f/a.pdf", name: "paper.pdf", bytes: 2048 }] });
  });
});

describe("the proposals CSV", () => {
  const base: Omit<ProposalCsvInput, "answers"> = {
    sentAt: new Date("2026-09-25T10:00:00Z"),
    decision: null,
    title: "The silence between us",
    sessionKind: "workshop",
    name: "Nadia Okoro",
    email: "nadia@example.org",
    member: false,
    summary: "Line one.\nLine two.",
    note: null,
  };

  it("has the core columns, then one column per question, in the order the questions stood", () => {
    const { header } = proposalsCsvTable([
      { ...base, answers: [{ questionId: "q-format", label: "Ideal format", position: 2, value: { choices: [{ id: "a", label: "45 minutes" }] } }] },
      { ...base, answers: [{ questionId: "q-bio", label: "Programme biography, 150 to 200 words", position: 1, value: { text: "Leeds." } }] },
    ]);
    expect(header).toEqual(["Sent", "Decision", "Session title", "Session kind", "Name", "Email", "Member", "Summary", "Note", "Programme biography, 150 to 200 words", "Ideal format"]);
  });

  it("leaves a question somebody did not answer blank, and flattens free text to one line", () => {
    const { body } = proposalsCsvTable([
      { ...base, decision: "accepted", member: true, note: "See you\nin March.", answers: [{ questionId: "q-bio", label: "Bio", position: 0, value: { text: "A\n\nB" } }] },
      { ...base, answers: [{ questionId: "q-consent", label: "Consent", position: 1, value: { yes: true } }] },
    ]);
    expect(body[0]).toEqual(["2026-09-25", "Accepted", "The silence between us", "Workshop", "Nadia Okoro", "nadia@example.org", "Yes", "Line one. Line two.", "See you in March.", "A B", ""]);
    expect(body[1]!.slice(-2)).toEqual(["", "Yes"]);
    expect(body[1]![1]).toBe("");
  });

  it("gives a reworded question a column for each wording, since that is what each proposer answered", () => {
    const { header } = proposalsCsvTable([
      { ...base, answers: [{ questionId: "q-bio", label: "Your bio", position: 0, value: { text: "x" } }] },
      { ...base, answers: [{ questionId: "q-bio", label: "Programme biography", position: 0, value: { text: "y" } }] },
    ]);
    expect(header.slice(9)).toEqual(["Programme biography", "Your bio"]);
  });

  it("gives two questions with the same label a column each, so neither answer is lost", () => {
    const { header, body } = proposalsCsvTable([
      {
        ...base,
        answers: [
          { questionId: "q-first", label: "Comments", position: 0, value: { text: "About the room." } },
          { questionId: "q-second", label: "Comments", position: 1, value: { text: "About the timing." } },
        ],
      },
      { ...base, answers: [{ questionId: "q-second", label: "Comments", position: 1, value: { text: "Only the second." } }] },
    ]);
    expect(header.slice(9)).toEqual(["Comments", "Comments (2)"]);
    expect(body[0]!.slice(9)).toEqual(["About the room.", "About the timing."]);
    expect(body[1]!.slice(9)).toEqual(["", "Only the second."]);
  });

  it("names files by their names", () => {
    const { body } = proposalsCsvTable([{ ...base, answers: [{ questionId: "q-paper", label: "Paper", position: 0, value: { files: [{ key: "k", name: "a.pdf", bytes: 1, type: "application/pdf" }] } }] }]);
    expect(body[0]!.at(-1)).toBe(answerText({ files: [{ key: "k", name: "a.pdf", bytes: 1, type: "application/pdf" }] }));
  });

  it("survives a label with a comma, a quote or a formula in it", () => {
    const csv = toCsv(["Programme biography, 150 to 200 words", 'Your "take-away"', "=SUM(A1)"], [["a", "b", "c"]]);
    expect(csv.split("\n")[0]).toBe(`"Programme biography, 150 to 200 words","Your ""take-away""",'=SUM(A1)`);
  });
});

describe("the two decision emails", () => {
  for (const key of ["proposal-accepted", "proposal-declined"] as const) {
    it(`${key}: carries the note as its own paragraph, and drops it when there is none`, () => {
      const def = editableEmailDef(key)!;
      expect(def.category).toBe("events");
      const withNote = noticeEmail({ heading: def.defaults.heading, message: fillTemplate(def.defaults.body, { ...def.sample, note: "A note for you." }) });
      expect(withNote.text).toContain("\n\nA note for you.");
      const without = fillTemplate(def.defaults.body, { ...def.sample, note: "" });
      expect(noticeEmail({ heading: def.defaults.heading, message: without }).text).not.toMatch(/\n\n\n/);
      expect(fillDetails(def.details, def.sample).map((d) => d.label)).toEqual(["Event", "Session title", "Session kind"]);
    });
  }

  it("say which way it went in the heading, and differ there", () => {
    expect(editableEmailDef("proposal-accepted")!.defaults.heading).not.toBe(editableEmailDef("proposal-declined")!.defaults.heading);
  });

  it("accepted: the subject names the event, and the heading says accepted", () => {
    const def = editableEmailDef("proposal-accepted")!;
    expect(fillTemplate(def.defaults.subject, def.sample)).toBe(`Your proposal for ${ORG_SHORT_NAME} Annual Conference 2027 has been accepted`);
    expect(def.defaults.heading).toBe("Your proposal has been accepted");
  });
});

describe("a guest speaker's email", async () => {
  const { eventEndedLocal, speakerEmailErrors, speakerEmailMissing, speakerLacksEmail } = await import("../../src/lib/event-speakers.js");
  const older = { name: "Edda van Doorne", bio: "Founder.", imageId: null };
  const upcoming = { ended: false };
  const past = { ended: true };

  it("is required on a speaker added, on any event", () => {
    for (const when of [upcoming, past]) {
      expect([...speakerEmailErrors([{ name: "Nadia Okoro", bio: "", imageId: null }], [], when).entries()]).toEqual([[0, "Add an email address for Nadia Okoro."]]);
      expect(speakerEmailErrors([{ name: "Nadia Okoro", bio: "", imageId: null, email: "nadia@example.org" }], [], when).size).toBe(0);
      expect(speakerEmailErrors([{ name: "Ruth", bio: "", imageId: null, email: "not an address" }], [], when).get(0)).toBe("That doesn’t look like an email address.");
    }
  });

  // There are no guest speakers without one.
  it("is required of EVERY guest on an event that has not ended, an older one saved without it included", () => {
    expect([...speakerEmailErrors([older], [older], upcoming).entries()]).toEqual([[0, "Add an email address for Edda van Doorne."]]);
    const withEmail = { name: "Nadia Okoro", bio: "", imageId: null, email: "nadia@example.org" };
    expect([...speakerEmailErrors([withEmail, older, { ...older, name: "Tomás Iriarte" }], [withEmail, older], upcoming).keys()]).toEqual([1, 2]);
    expect(speakerEmailErrors([{ ...older, email: "emmy@example.org" }], [older], upcoming).size).toBe(0);
  });

  it("is not required of an older speaker on a PAST event left alone, who is flagged instead", () => {
    expect(speakerEmailErrors([older], [older], past).size).toBe(0);
    expect(speakerLacksEmail(older)).toBe(true);
  });

  it("is required on a past event once an older speaker is changed, or copied into a second row", () => {
    expect(speakerEmailErrors([{ ...older, bio: "Founder of the Society." }], [older], past).get(0)).toMatch(/Add an email address/);
    expect([...speakerEmailErrors([older, older], [older], past).keys()]).toEqual([1]);
  });

  it("does not check a row with no name, which the save drops", () => {
    expect(speakerEmailErrors([{ name: "  ", bio: "", imageId: null }], [], upcoming).size).toBe(0);
  });

  it("says the same line wherever it is shown", () => {
    expect(speakerEmailMissing("  Nadia   Okoro ")).toBe("Add an email address for Nadia Okoro.");
  });

  it("judges ended by the end where there is one, else the start, in London time", () => {
    const now = new Date("2026-09-26T12:00:00Z"); // 13:00 in London (BST)
    expect(eventEndedLocal({ startsAtLocal: "2026-09-26T09:00", endsAtLocal: "2026-09-26T12:30" }, now)).toBe(true);
    expect(eventEndedLocal({ startsAtLocal: "2026-09-26T09:00", endsAtLocal: "2026-09-26T13:30" }, now)).toBe(false);
    expect(eventEndedLocal({ startsAtLocal: "2026-09-26T12:30", endsAtLocal: "" }, now)).toBe(true);
    expect(eventEndedLocal({ startsAtLocal: "2026-09-26T13:30", endsAtLocal: null }, now)).toBe(false);
    // A start that does not parse is not ended, so the stricter rule applies.
    expect(eventEndedLocal({ startsAtLocal: "" }, now)).toBe(false);
  });
});
