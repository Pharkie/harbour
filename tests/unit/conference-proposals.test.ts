import { describe, expect, it } from "vitest";

import {
  callState,
  maxProposalBodyBytes,
  proposalCoreFor,
  proposalErrors,
  readProposalPost,
  validateProposalCore,
} from "../../src/lib/conference-proposals.js";
import { bytesMatchMime } from "../../src/lib/file-signatures.js";
import { answerField, FILE_MAX_BYTES, SHORT_TEXT_MAX, type FormQuestion } from "../../src/lib/forms.js";

/**
 * PROPOSING A SESSION (docs/conference-proposals.md) — the rules the
 * public form and the server share. The browser checks a proposal with these
 * before it sends it and the server checks it again with the same ones, so a
 * test here is a test of both.
 */

const q = (over: Partial<FormQuestion> & Pick<FormQuestion, "id" | "kind">): FormQuestion => ({
  label: over.id,
  required: false,
  position: 0,
  choices: [],
  fileTypes: null,
  maxFiles: null,
  ratingMax: null,
  perSession: false,
  ...over,
});

const QUESTIONS: FormQuestion[] = [
  q({ id: "11111111-1111-4111-8111-111111111111", kind: "long_text", label: "Programme biography", required: true }),
  q({
    id: "22222222-2222-4222-8222-222222222222",
    kind: "several_choices",
    label: "How did you hear?",
    choices: [
      { id: "mail", label: "Society mailing" },
      { id: "site", label: "Society website" },
    ],
  }),
  q({ id: "33333333-3333-4333-8333-333333333333", kind: "file", label: "Supporting paper", fileTypes: ["pdf"], maxFiles: 2 }),
  q({ id: "44444444-4444-4444-8444-444444444444", kind: "yes_no", label: "Consent to filming?", required: true }),
];
const [bio, heard, paper, consent] = QUESTIONS as [FormQuestion, FormQuestion, FormQuestion, FormQuestion];

/** A post as FormData would give it: every value under its name. */
const post = (entries: [string, string | File][]) => (name: string) => entries.filter(([k]) => k === name).map(([, v]) => v);

const coreOk: [string, string][] = [
  ["title", "The silence between us"],
  ["summary", "A workshop on silence."],
  ["sessionKind", "workshop"],
];

describe("where a call stands", () => {
  const base = { closeOn: "2027-03-01", today: "2027-02-01", questions: 3, published: true, cancelled: false };

  it("is open up to and including its closing day, London time", () => {
    expect(callState(base)).toBe("open");
    expect(callState({ ...base, today: "2027-03-01" })).toBe("open");
    expect(callState({ ...base, today: "2027-03-02" })).toBe("closed");
  });

  it("is not open at all without a closing day, questions, or a live event", () => {
    expect(callState({ ...base, closeOn: null })).toBe("none");
    expect(callState({ ...base, questions: 0 })).toBe("none");
    expect(callState({ ...base, published: false })).toBe("none");
    expect(callState({ ...base, cancelled: true })).toBe("none");
  });
});

describe("the fixed core", () => {
  it("asks a guest for a name and email, and a member for neither", () => {
    expect(proposalCoreFor(true).map((f) => f.key)).toEqual(["name", "email", "title", "summary", "sessionKind"]);
    expect(proposalCoreFor(false).map((f) => f.key)).toEqual(["title", "summary", "sessionKind"]);
  });

  it("takes a member's proposal without a name or email, and ignores any posted", () => {
    const r = validateProposalCore({ name: "Somebody Else", email: "else@example.org", title: " The silence  between us ", summary: "A workshop.", sessionKind: "workshop" }, { guest: false });
    expect(r).toEqual({ ok: true, value: { title: "The silence  between us", summary: "A workshop.", sessionKind: "workshop", guest: null } });
  });

  it("needs a guest's name and a real-looking email, stored lower-cased", () => {
    const missing = validateProposalCore({ title: "T", summary: "S", sessionKind: "talk" }, { guest: true });
    expect(missing.ok ? {} : missing.errors).toEqual({ name: "Answer this question.", email: "Answer this question." });
    const bad = validateProposalCore({ name: "Nadia", email: "nadia@", title: "T", summary: "S", sessionKind: "talk" }, { guest: true });
    expect(bad.ok ? {} : bad.errors).toEqual({ email: "That doesn’t look like an email address." });
    const good = validateProposalCore({ name: "Nadia Okoro", email: " Nadia@Example.org ", title: "T", summary: "S", sessionKind: "poster" }, { guest: true });
    expect(good.ok && good.value.guest).toEqual({ name: "Nadia Okoro", email: "nadia@example.org" });
  });

  it("holds the core to the same limits as a question of its kind", () => {
    const long = validateProposalCore({ title: "x".repeat(SHORT_TEXT_MAX + 1), summary: "S", sessionKind: "talk" }, { guest: false });
    expect(long.ok ? {} : long.errors).toEqual({ title: `Keep this under ${SHORT_TEXT_MAX.toLocaleString("en-GB")} characters.` });
    const kind = validateProposalCore({ title: "T", summary: "S", sessionKind: "panel" }, { guest: false });
    expect(kind.ok ? {} : kind.errors).toEqual({ sessionKind: "That option is no longer on the form." });
  });
});

describe("reading a posted proposal the same way on both sides", () => {
  it("reads text, every ticked choice, and files, and skips an empty file input", () => {
    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], "paper.pdf", { type: "application/pdf" });
    const empty = new File([], "", { type: "application/octet-stream" });
    const read = readProposalPost(
      post([
        ...coreOk,
        [answerField(bio.id), "Ruth is a therapist."],
        [answerField(heard.id), "mail"],
        [answerField(heard.id), "site"],
        [answerField(paper.id), pdf],
        [answerField(paper.id), empty],
        [answerField(consent.id), "yes"],
      ]),
      QUESTIONS,
      false,
    );
    expect(read.core).toEqual({ title: "The silence between us", summary: "A workshop on silence.", sessionKind: "workshop" });
    expect(read.answers[heard.id]).toEqual(["mail", "site"]);
    expect(read.answers[paper.id]).toEqual([{ key: "", name: "paper.pdf", bytes: 5, type: "application/pdf" }]);
    expect(read.files[paper.id]).toEqual([pdf]);
    expect(proposalErrors(QUESTIONS, read, false)).toEqual({});
  });

  it("keys every problem by the field it belongs to", () => {
    const tooBig = { key: "", name: "huge.pdf", bytes: FILE_MAX_BYTES + 1, type: "application/pdf" };
    const errors = proposalErrors(QUESTIONS, { core: { title: "", summary: "S", sessionKind: "talk" }, answers: { [paper.id]: [tooBig] } }, true);
    expect(errors).toEqual({
      name: "Answer this question.",
      email: "Answer this question.",
      title: "Answer this question.",
      [answerField(bio.id)]: "Answer this question.",
      [answerField(paper.id)]: "Each file must be 30 MB or less.",
      [answerField(consent.id)]: "Answer this question.",
    });
  });

  it("caps a post at every file the form could take, plus a megabyte for the words", () => {
    expect(maxProposalBodyBytes(QUESTIONS)).toBe(2 * FILE_MAX_BYTES + 1024 * 1024);
    expect(maxProposalBodyBytes([bio])).toBe(1024 * 1024);
  });
});

describe("what a file's first bytes say it is", () => {
  const bytes = (...b: number[]) => new Uint8Array([...b, 0, 0, 0, 0, 0, 0, 0, 0]);
  it("accepts each allowed type by its signature", () => {
    expect(bytesMatchMime(bytes(0x25, 0x50, 0x44, 0x46, 0x2d), "application/pdf")).toBe(true);
    expect(bytesMatchMime(bytes(0x50, 0x4b, 0x03, 0x04), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")).toBe(true);
    expect(bytesMatchMime(bytes(0xd0, 0xcf, 0x11, 0xe0), "application/msword")).toBe(true);
    expect(bytesMatchMime(bytes(0xff, 0xd8, 0xff, 0xe0), "image/jpeg")).toBe(true);
    expect(bytesMatchMime(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "image/png")).toBe(true);
    expect(bytesMatchMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]), "image/webp")).toBe(true);
  });

  it("refuses a file whose bytes are not what it claims, and a type it does not know", () => {
    expect(bytesMatchMime(new TextEncoder().encode("<html><script>"), "application/pdf")).toBe(false);
    expect(bytesMatchMime(bytes(0x25, 0x50, 0x44, 0x46, 0x2d), "text/html")).toBe(false);
  });
});
