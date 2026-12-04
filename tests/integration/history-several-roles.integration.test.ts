import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { StaffRole } from "../../src/lib/capabilities.js";
import { getTestDb, resetDb, testDbAvailable } from "./helpers.js";

const hasDb = await testDbAvailable();

/**
 * A PERSON'S HISTORY FOR SOMEBODY HOLDING SEVERAL ROLES: the events each role
 * reads on its own, together, and nothing more.
 *
 * The person has done the same things at a conference and at a workshop: held
 * a place (booked at one, attended the other), spoken, organised and sent a
 * proposal. On its own, the Conference organiser reads a conference's rows in
 * full, the Emails admin reads attendance at every event, and the Membership
 * secretary reads every row.
 */
describe.skipIf(!hasDb)("History's events, holding several roles (integration)", () => {
  let db: Awaited<ReturnType<typeof getTestDb>>;
  let schema: typeof import("../../src/db/schema/index.js");
  let members: typeof import("../../src/services/members.js");

  let personId: string;
  let conferenceId: string;
  const proposalAt = new Map<string, "conference" | "workshop">();
  const actorId = "00000000-0000-0000-0000-00000000d2b2";
  const actor = (...roles: StaffRole[]) => ({ id: actorId, role: roles.at(-1), roles }) as never;

  beforeAll(async () => {
    db = await getTestDb();
    schema = await import("../../src/db/schema/index.js");
    members = await import("../../src/services/members.js");

    await resetDb();
    await db.insert(schema.members).values({ id: actorId, email: "office@example.org", firstName: "Office", lastName: "Staff" });
    const [p] = await db
      .insert(schema.members)
      .values({ email: "rhiannon.vaughan@example.org", firstName: "Rhiannon", lastName: "Vaughan", fullName: "Rhiannon Vaughan" } as never)
      .returning({ id: schema.members.id });
    personId = p!.id;

    // The conference is still to come, so its place reads "booked": once an
    // event has passed, an unmarked place counts as attended.
    const [conf, shop] = await db
      .insert(schema.events)
      .values([
        { slug: "hist-conf", title: "Annual Conference", category: "conference", startsAt: new Date(Date.now() + 60 * 86_400_000) },
        { slug: "hist-shop", title: "Spring Workshop", category: "workshop", startsAt: new Date("2026-03-14T09:00:00Z") },
      ] as never)
      .returning({ id: schema.events.id });
    conferenceId = conf!.id;

    await db.insert(schema.eventTickets).values([
      { eventId: conf!.id, memberId: personId },
      { eventId: shop!.id, memberId: personId, attended: true, attendedAt: new Date("2026-03-14T17:00:00Z") },
    ] as never);
    // One row per person per event: the conference's host, the workshop's speaker.
    await db.insert(schema.eventPeople).values([
      { eventId: conf!.id, memberId: personId, role: "host" },
      { eventId: shop!.id, memberId: personId, role: "speaker" },
    ] as never);

    const [form] = await db.insert(schema.forms).values({ title: "Proposals", section: "events" }).returning({ id: schema.forms.id });
    for (const [eventId, at] of [
      [conf!.id, "conference"],
      [shop!.id, "workshop"],
    ] as const) {
      const [s] = await db.insert(schema.formSubmissions).values({ formId: form!.id }).returning({ id: schema.formSubmissions.id });
      const [prop] = await db
        .insert(schema.eventProposals)
        .values({ eventId, submissionId: s!.id, memberId: personId, title: "Anxiety and the everyday", summary: "A paper.", sessionKind: "talk" } as never)
        .returning({ id: schema.eventProposals.id });
      proposalAt.set(prop!.id, at);
    }
  });
  afterAll(async () => resetDb());

  /** Each Events row of the person's History, as "<what> at <which event>". */
  async function eventRows(...roles: StaffRole[]): Promise<string[]> {
    const rows = await members.getMemberHistory(actor(...roles), personId);
    return rows
      .filter((r) => r.group === "events")
      .map((r) => {
        const [source, kindOrId] = r.id.split(":");
        if (source === "proposal") return `proposal at ${proposalAt.get(kindOrId!)}`;
        return `${kindOrId} at ${r.href === `/admin/events/${conferenceId}` ? "conference" : "workshop"}`;
      })
      .sort();
  }

  const CONFERENCE_IN_FULL = ["booked at conference", "host at conference", "proposal at conference"];
  const ATTENDANCE_ANYWHERE = ["booked at conference", "attended at workshop"];
  const EVERY_ROW = [...CONFERENCE_IN_FULL, "attended at workshop", "speaker at workshop", "proposal at workshop"];
  const union = (...sets: string[][]) => [...new Set(sets.flat())].sort();

  it("reads what each role reads on its own", async () => {
    expect(await eventRows("emails_admin")).toEqual(union(ATTENDANCE_ANYWHERE));
    expect(await eventRows("registration_admin")).toEqual(union(EVERY_ROW));
    // The Conference organiser opens no record alone; beside a role that
    // reads no events, its own part is what shows.
    expect(await eventRows("conference_organiser", "treasurer")).toEqual(union(CONFERENCE_IN_FULL));
  });

  it("Conference organiser and Emails admin: the conferences in full, and attendance at every event", async () => {
    expect(await eventRows("conference_organiser", "emails_admin")).toEqual(union(CONFERENCE_IN_FULL, ATTENDANCE_ANYWHERE));
  });

  it("Conference organiser and Membership secretary: every row, proposals to a workshop included", async () => {
    expect(await eventRows("conference_organiser", "registration_admin")).toEqual(union(EVERY_ROW));
  });
});
