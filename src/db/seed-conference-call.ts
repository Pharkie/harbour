import { and, asc, eq, or } from "drizzle-orm";

import type { ProposalSessionKind } from "../lib/conference-proposals.js";
import { londonDayKey } from "../lib/format.js";
import type { QuestionInput } from "../lib/forms.js";
import type { Actor } from "../services/authz.js";
import { ensureEventProposalForm, setProposalsCloseOn } from "../services/event-proposals.js";
import { addQuestion, getFormForBuilder, saveSubmission } from "../services/forms.js";
import { actorById } from "../services/staff-roles.js";
import { db } from "./client.js";
import { eventPeople, eventProposals, events, members } from "./schema/index.js";
import { ORG_SHORT_NAME, mailbox } from "../lib/org.js";

/**
 * THE 2026 CALL FOR PROPOSALS, AS THE ORGANISERS WOULD BUILD IT
 * (docs/conference-proposals.md). The questions are the 2026 Google Form's,
 * less the ones Harbour keeps itself (name, email, title, summary, session
 * kind: the fixed core) and the ones it already holds about a member (phone,
 * website, membership, journal authorship, headshot).
 *
 * Three answered forms go with it, so a fresh database shows answer counts in
 * the builder and "removing a question with answers" can be seen, not imagined.
 *
 * Once only: a conference that already has a form is left as it is.
 */
const QUESTIONS: QuestionInput[] = [
  { kind: "one_choice", label: "How many presenters?", required: true, choices: [{ label: "Just me" }, { label: "Two of us" }, { label: "More than two" }] },
  { kind: "short_text", label: "Where can we tag you on social media?" },
  { kind: "yes_no", label: `Have you spoken at an ${ORG_SHORT_NAME} conference before?`, required: true },
  { kind: "long_text", label: "Your experience of presenting, and where" },
  { kind: "long_text", label: "Programme biography, 150 to 200 words", required: true },
  {
    kind: "several_choices",
    label: "How did you hear about this year’s conference?",
    choices: [{ label: `${ORG_SHORT_NAME} mailing` }, { label: `${ORG_SHORT_NAME} website` }, { label: "Social media" }, { label: "A colleague or friend" }, { label: "My training institute" }, { label: "Other" }],
  },
  { kind: "long_text", label: "How does your session address this year’s theme?", required: true },
  { kind: "long_text", label: "What will the audience take away?", required: true },
  {
    kind: "one_choice",
    label: "Ideal format",
    required: true,
    choices: [{ label: "15 minutes" }, { label: "30 minutes" }, { label: "45 minutes" }, { label: "90 minutes" }, { label: "Other" }],
  },
  { kind: "long_text", label: "How will you make it interactive?" },
  { kind: "long_text", label: "What have you considered for an audience with mixed needs?" },
  { kind: "yes_no", label: "Are you submitting this proposal elsewhere?", required: true },
  { kind: "long_text", label: "Programme blurb, 250 to 300 words", required: true },
  { kind: "yes_no", label: "Do you consent to being photographed and filmed on the day?", required: true },
];

/** Three guests' proposals: the fixed core Harbour keeps on the proposal. */
const CORE: { name: string; email: string; title: string; summary: string; kind: ProposalSessionKind }[] = [
  {
    name: "Ruth Akintola",
    email: "ruth.adeyemi@example.org",
    title: "The silence between us",
    summary: "Silence is often read as resistance. This workshop reads it as a conversation of its own, with its own balance of power.",
    kind: "workshop",
  },
  {
    name: "Tom Whitfield",
    email: "tom.whitfield@example.org",
    title: "What placements teach about care",
    summary: "Placements are where trainees first meet an institution's power. A workshop in two voices on what that teaches them about care.",
    kind: "workshop",
  },
  {
    name: "Marcus Oyelaran",
    email: "marcus.oyelaran@example.org",
    title: "Ambiguity between partners",
    summary: "A poster on Beauvoir, ambiguity and the difficult conversations couples bring to therapy.",
    kind: "poster",
  },
];

/** How far ahead the seeded call closes: open on a fresh database, so the
 *  public form can be seen, and well before the seeded conference itself. */
const CLOSES_IN_DAYS = 21;

/** Three proposals' answers, by question label. Choices by option label. */
const ANSWERS: Record<string, string | string[] | boolean>[] = [
  {
    "How many presenters?": "Just me",
    [`Have you spoken at an ${ORG_SHORT_NAME} conference before?`]: false,
    "Programme biography, 150 to 200 words":
      "Ruth Akintola is an existential psychotherapist in private practice in Leeds and a supervisor at a university counselling service. Her doctoral research looked at silence in the consulting room.",
    "How did you hear about this year’s conference?": [`${ORG_SHORT_NAME} mailing`, "A colleague or friend"],
    "How does your session address this year’s theme?": "It asks who holds the power to end a silence, and what care looks like when the therapist chooses not to.",
    "What will the audience take away?": "A way of noticing their own part in a silence, and two short exercises to use in supervision.",
    "Ideal format": "45 minutes",
    "Are you submitting this proposal elsewhere?": false,
    "Programme blurb, 250 to 300 words": "Silence is often read as resistance. This workshop reads it as a conversation of its own, with its own balance of power.",
    "Do you consent to being photographed and filmed on the day?": true,
  },
  {
    "How many presenters?": "Two of us",
    "Where can we tag you on social media?": "@groundedpractice",
    [`Have you spoken at an ${ORG_SHORT_NAME} conference before?`]: true,
    "Your experience of presenting, and where": `Regular talks at the New School and two ${ORG_SHORT_NAME} conferences.`,
    "Programme biography, 150 to 200 words": "Tom Whitfield and Anya Kowalczyk run a trainee placement service and teach on the MA in existential psychotherapy.",
    "How did you hear about this year’s conference?": [`${ORG_SHORT_NAME} website`],
    "How does your session address this year’s theme?": "Placements are where trainees first meet an institution's power. We look at how that shapes the care they learn to give.",
    "What will the audience take away?": "A shared vocabulary for talking about placement power with trainees.",
    "Ideal format": "90 minutes",
    "How will you make it interactive?": "Small groups work through three short placement vignettes.",
    "Are you submitting this proposal elsewhere?": false,
    "Programme blurb, 250 to 300 words": "What do trainees learn about care from the places that first employ them? A workshop in two voices.",
    "Do you consent to being photographed and filmed on the day?": true,
  },
  {
    "How many presenters?": "Just me",
    [`Have you spoken at an ${ORG_SHORT_NAME} conference before?`]: false,
    "Programme biography, 150 to 200 words": "Marcus Oyelaran is a final-year trainee whose dissertation reads Beauvoir on ambiguity alongside couples work.",
    "How did you hear about this year’s conference?": ["My training institute"],
    "How does your session address this year’s theme?": "A poster mapping where the ambiguity of care turns into a question of power between partners.",
    "What will the audience take away?": "One diagram, and a question to take into their next couples session.",
    "Ideal format": "15 minutes",
    "Are you submitting this proposal elsewhere?": true,
    "Programme blurb, 250 to 300 words": "A poster on Beauvoir, ambiguity and the difficult conversations couples bring to therapy.",
    "Do you consent to being photographed and filmed on the day?": false,
  },
];

export async function seedConferenceCall(actor: Actor): Promise<number> {
  const [conf] = await db.select({ id: events.id, formId: events.proposalsFormId }).from(events).where(eq(events.slug, "annual-conference-2026")).limit(1);
  if (!conf || conf.formId) return 0;
  const { formId } = await ensureEventProposalForm(actor, conf.id);
  for (const input of QUESTIONS) await addQuestion(actor, formId, input);

  const { questions } = await getFormForBuilder(actor, formId);
  const byLabel = new Map(questions.map((q) => [q.label, q]));
  for (const [i, given] of ANSWERS.entries()) {
    const raw: Record<string, string | string[] | boolean> = {};
    for (const [label, value] of Object.entries(given)) {
      const q = byLabel.get(label);
      if (!q) throw new Error(`seed: no question “${label}”`);
      const id = (l: string) => q.choices.find((c) => c.label === l)?.id ?? l;
      raw[q.id] = Array.isArray(value) ? value.map(id) : typeof value === "string" && q.choices.length ? id(value) : value;
    }
    const r = await saveSubmission(formId, raw);
    if (!r.ok) throw new Error(`seed: a proposal was refused: ${JSON.stringify(r.errors)}`);
    const core = CORE[i]!;
    await db.insert(eventProposals).values({
      eventId: conf.id,
      submissionId: r.submissionId,
      guestName: core.name,
      guestEmail: core.email,
      title: core.title,
      summary: core.summary,
      sessionKind: core.kind,
    });
  }
  // Open, so a fresh database shows the call on the conference's page.
  //
  // 🛑 THROUGH THE SERVICE, NOT A COLUMN WRITE. Setting the closing day is what
  // schedules the call's emails (`syncConferenceCalls`); a direct column write
  // leaves an open call reading "Calls for proposals · 0". Its job is queued only
  // while the runner is on; with it off the daily net sends it on the day
  // (`sweepDueConferenceCalls`).
  //
  // 🛑 AND AS THE CONFERENCE'S ORGANISER, who sets it in life. An email goes in
  // the name of whoever scheduled it, and the seed's own actor is nobody: a call
  // it scheduled would read "Needs a conference organiser" from the start.
  const [lead] = await db
    .select({ id: eventPeople.memberId })
    .from(eventPeople)
    .where(and(eq(eventPeople.eventId, conf.id), or(eq(eventPeople.isHost, true), eq(eventPeople.role, "host"))))
    .orderBy(asc(eventPeople.hostPosition))
    .limit(1);
  const organiser = lead ? await actorById(lead.id) : null;
  await setProposalsCloseOn(organiser ?? actor, conf.id, londonDayKey(new Date(Date.now() + CLOSES_IN_DAYS * 86_400_000)));
  return ANSWERS.length;
}

/**
 * THE REVIEW SCREEN'S SUBSTRATE: every state a reviewer meets, so the
 * Proposals tab can be judged on a dev database rather than imagined. Ruth's
 * guest proposal accepted with a note, Marcus's declined with one, Tom's left
 * undecided; and two more: a member's own proposal, and a guest's whose typed
 * address is a member's (the one-click Link).
 *
 * Its own step, and idempotent by title, so an already-seeded database gains
 * these states on its next seed instead of needing a rebuild.
 */
const REVIEW_EXTRA: { email: string; guest: boolean; title: string; summary: string; kind: ProposalSessionKind; bio: string }[] = [
  {
    email: "abaco.schiavi@example.org",
    guest: false,
    title: "Anxiety as a teacher",
    summary: "Heidegger's anxiety read as the moment a client's world stops being obvious, and what a therapist can do with it.",
    kind: "talk",
    bio: `An existential psychotherapist in Bristol who has taught on the ${ORG_SHORT_NAME}'s short courses for ten years.`,
  },
  {
    email: mailbox("qualified"),
    guest: true,
    title: "Boredom in the consulting room",
    summary: "A talk on the therapist's boredom as information about the relationship rather than a failure of attention.",
    kind: "talk",
    bio: "A UKCP-registered psychotherapist working in the NHS and in private practice in Manchester.",
  },
];

export async function seedProposalReview(actor: Actor): Promise<number> {
  const [conf] = await db.select({ id: events.id, formId: events.proposalsFormId }).from(events).where(eq(events.slug, "annual-conference-2026")).limit(1);
  if (!conf?.formId) return 0;
  const byTitle = async (title: string) =>
    (await db.select({ id: eventProposals.id, decision: eventProposals.decision }).from(eventProposals).where(and(eq(eventProposals.eventId, conf.id), eq(eventProposals.title, title))).limit(1))[0];

  const { questions } = await getFormForBuilder(actor, conf.formId);
  const byLabel = new Map(questions.map((q) => [q.label, q]));
  let added = 0;
  for (const x of REVIEW_EXTRA) {
    if (await byTitle(x.title)) continue;
    const [m] = await db.select({ id: members.id, first: members.firstName, last: members.lastName }).from(members).where(eq(members.email, x.email)).limit(1);
    if (!m) continue;
    const given: Record<string, string | boolean> = {
      "How many presenters?": "Just me",
      [`Have you spoken at an ${ORG_SHORT_NAME} conference before?`]: false,
      "Programme biography, 150 to 200 words": x.bio,
      "How does your session address this year’s theme?": x.summary,
      "What will the audience take away?": "A question to take into their next session.",
      "Ideal format": "30 minutes",
      "Are you submitting this proposal elsewhere?": false,
      "Programme blurb, 250 to 300 words": x.summary,
      "Do you consent to being photographed and filmed on the day?": true,
    };
    const raw: Record<string, string | boolean> = {};
    for (const [label, value] of Object.entries(given)) {
      const q = byLabel.get(label);
      if (!q) continue;
      raw[q.id] = typeof value === "string" && q.choices.length ? (q.choices.find((c) => c.label === value)?.id ?? value) : value;
    }
    const r = await saveSubmission(conf.formId, raw);
    if (!r.ok) throw new Error(`seed: a review proposal was refused: ${JSON.stringify(r.errors)}`);
    await db.insert(eventProposals).values({
      eventId: conf.id,
      submissionId: r.submissionId,
      memberId: x.guest ? null : m.id,
      guestName: x.guest ? `${m.first} ${m.last}` : null,
      guestEmail: x.guest ? x.email : null,
      title: x.title,
      summary: x.summary,
      sessionKind: x.kind,
    });
    added += 1;
  }

  // Decisions, on proposals nobody has decided yet (a reviewer's own work on
  // a dev database is left alone).
  // Decided by the seeded Events admin, so the screen shows a name.
  const [staff] = await db.select({ id: members.id }).from(members).where(eq(members.email, mailbox("events-admin"))).limit(1);
  const decidedBy = staff?.id ?? actor?.id ?? null;
  // The note names no weekday or month: the conference is a fixed number of
  // days from whenever the database was seeded.
  const decisions: { title: string; decision: "accepted" | "declined"; note: string; daysAgo: number }[] = [
    { title: "The silence between us", decision: "accepted", note: "We have put your workshop in the afternoon. We will write nearer the day with the room and timings.", daysAgo: 2 },
    { title: "Ambiguity between partners", decision: "declined", note: "We had many more posters than space this year. We hope you will propose again.", daysAgo: 1 },
  ];
  for (const d of decisions) {
    const row = await byTitle(d.title);
    if (!row || row.decision) continue;
    const at = new Date(Date.now() - d.daysAgo * 86_400_000);
    // Sent before it was decided: the row was inserted a moment ago, so without
    // this the screen would show a proposal accepted before it was sent.
    const sent = new Date(at.getTime() - 3 * 86_400_000);
    await db.update(eventProposals).set({ decision: d.decision, decisionNote: d.note, decidedAt: at, decidedBy, createdAt: sent }).where(eq(eventProposals.id, row.id));
  }
  return added;
}
