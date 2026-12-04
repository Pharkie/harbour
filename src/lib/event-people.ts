/**
 * The roles a MEMBER can be linked to an event in — the vocabulary the admin
 * picker, the public event page and the member record all read, so the three
 * cannot drift (CLAUDE.md: shared vocabulary lives in `src/lib/`).
 *
 * 🛑 TWO ROLES, BECAUSE TWO ARE WHAT THE EVENTS COPY ALREADY SAYS. The public
 * event page bills people under "Speaker" / "Speakers"
 * (`src/pages/events/[slug].astro`), and "host" is this codebase's word for
 * whoever runs the session — `events.join_url` is documented as the link "for
 * the host (who can't be registered)", and `lib/event-live.ts` calls a room
 * with one person in it "just the host". "Chair" is a COMMITTEE post
 * (`lib/email-senders.ts`, `docs/roles.md`), so it is not offered here: it
 * would put a word on an event page that the Society uses for something else.
 *
 * 🛑 THE HOSTS LIST IS `is_host` (services/event-organisers.ts, its only
 * writer), not this role: a host who also speaks keeps role 'speaker', and
 * 'host' here means a host who does not speak. The Speakers box saves
 * speakers only. Every host is who an enquiry reaches, and is sent the
 * briefings and the feedback report.
 */
export const EVENT_PERSON_ROLES = ["speaker", "host"] as const;

export type EventPersonRole = (typeof EVENT_PERSON_ROLES)[number];

export const EVENT_PERSON_ROLE_LABEL: Record<EventPersonRole, string> = {
  speaker: "Speaker",
  host: "Host",
};

/** For a `<select>` in the picker, in the order above. */
export const EVENT_PERSON_ROLE_OPTIONS: { value: EventPersonRole; label: string }[] = EVENT_PERSON_ROLES.map((value) => ({
  value,
  label: EVENT_PERSON_ROLE_LABEL[value],
}));

export const isEventPersonRole = (v: unknown): v is EventPersonRole => typeof v === "string" && (EVENT_PERSON_ROLES as readonly string[]).includes(v);

/**
 * What the event page calls the block that holds both the linked people and the
 * guest speakers.
 *
 * 🛑 IT IS DERIVED, NOT FIXED: a host under a fixed "Speakers" heading would be
 * a plain error on a public page. A block holding nothing but hosts says Host;
 * anything else is a speaker block, which is what the Society calls it.
 */
export function eventPeopleHeading(roles: readonly EventPersonRole[], freeTextSpeakers: number): string {
  const total = roles.length + freeTextSpeakers;
  const hostsOnly = freeTextSpeakers === 0 && roles.length > 0 && roles.every((r) => r === "host");
  const word = hostsOnly ? "Host" : "Speaker";
  return total === 1 ? word : `${word}s`;
}
