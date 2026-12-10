import { createHash } from "node:crypto";

import { asc, eq } from "drizzle-orm";

import { db } from "../db/client.js";
import { committeeAppointments, committeePositions, members } from "../db/schema/index.js";
import { baseUrl } from "../lib/env.js";
import { nameOf } from "../lib/member-name.js";
import { isPlainEmail } from "../lib/plain-email.js";
import { assertVisible, keyWords } from "./agent-changes.js";
import { assertSection, ServiceError, type Actor } from "./authz.js";
import { addAppointment, createPosition, deleteAppointment, deletePosition, updateAppointment, updatePosition } from "./committee.js";

// THE COMMITTEE THROUGH A KEY (phase 3a, as services/agent-menu.ts): what
// People → Committee does, one act each, every one held for the key's owner.
// An appointment and its term, an appointment ended, and a post added,
// changed or deleted. Each goes through the screen's own service
// (services/committee.ts), so its gate (People at Edit), its refusals and its
// audit are the screen's. The committee page is public, and an executive post
// brings its holder a free event place where the setting allows (`isOnExco`), so every card says what
// shows on /committee and whose free place starts or ends.
//
// 🛑 NOT HERE, as no sign-in follows a post (services/oidc.ts `canUseOidc` is
// staff roles only): if committee members are ever given sign-in to anything,
// appointing and ending become refused to keys (risk 4), not held.
//
// Not in the tools: a holder's name override, relinking an appointment to
// another person, and the order of posts and holders. Those are made in Harbour.

export const committeeInHarbour = (): string => `${baseUrl()}/admin/committee`;

const digest = (parts: unknown): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

type Post = { id: string; title: string; grouping: string; mailbox: string | null; active: boolean };
type Appointment = { id: string; positionId: string; memberId: string | null; termStart: string | null; termEnd: string | null };
type Committee = { posts: Post[]; appointments: Appointment[]; names: Map<string, string> };

/** The whole committee as Harbour holds it, with each holder's name. */
async function readCommittee(): Promise<Committee> {
  const posts = await db
    .select({ id: committeePositions.id, title: committeePositions.title, grouping: committeePositions.grouping, mailbox: committeePositions.mailbox, active: committeePositions.active })
    .from(committeePositions)
    .orderBy(asc(committeePositions.id));
  const rows = await db
    .select({
      id: committeeAppointments.id,
      positionId: committeeAppointments.positionId,
      memberId: committeeAppointments.memberId,
      termStart: committeeAppointments.termStart,
      termEnd: committeeAppointments.termEnd,
      displayName: committeeAppointments.displayName,
      fullName: members.fullName,
      firstName: members.firstName,
      lastName: members.lastName,
    })
    .from(committeeAppointments)
    .leftJoin(members, eq(members.id, committeeAppointments.memberId))
    .orderBy(asc(committeeAppointments.id));
  const names = new Map(rows.map((r) => [r.id, keyWords((r.displayName ?? "").trim() || nameOf({ fullName: r.fullName, firstName: r.firstName ?? "", lastName: r.lastName ?? "" }) || "(no name)")]));
  const appointments = rows.map(({ id, positionId, memberId, termStart, termEnd }) => ({ id, positionId, memberId, termStart, termEnd }));
  return { posts, appointments, names };
}

const brings = (p: Post): boolean => p.active && p.grouping === "exec";

const str = (v: unknown): string | null | undefined => (v === undefined ? undefined : v === null ? null : String(v));

// ── Appointments ────────────────────────────────────────────────────────────

type AppointArgs = { post_id?: string; person_id?: string; appointment_id?: string; term_start?: string | null; term_end?: string | null };

/** May `actor` make this appointment, or change this term? People at Edit,
 *  then the screen's refusals, and a change that changes nothing. */
export async function assertAppoint(actor: Actor, body: Record<string, unknown>): Promise<void> {
  assertSection(actor, "people", "write");
  const a = body as AppointArgs;
  const c = await readCommittee();
  if (a.appointment_id) {
    if (a.post_id || a.person_id) throw new ServiceError("invalid", "Give appointment_id to change a term, or post_id and person_id to appoint someone, not both.");
    const appt = c.appointments.find((x) => x.id === a.appointment_id);
    if (!appt) throw new ServiceError("not_found", "No such appointment. Read the committee again with committee.");
    if (a.term_start === undefined && a.term_end === undefined) throw new ServiceError("invalid", "Give term_start, term_end or both.");
    const start = a.term_start === undefined ? appt.termStart : a.term_start || null;
    const end = a.term_end === undefined ? appt.termEnd : a.term_end || null;
    if (start === appt.termStart && end === appt.termEnd) throw new ServiceError("invalid", "The term already reads so.");
    return;
  }
  if (!a.post_id || !a.person_id) throw new ServiceError("invalid", "Give post_id and person_id to appoint someone, or appointment_id to change a term.");
  if (!c.posts.some((p) => p.id === a.post_id)) throw new ServiceError("not_found", "No such committee post. Read the committee again with committee.");
  const [person] = await db.select({ deletedAt: members.deletedAt }).from(members).where(eq(members.id, a.person_id)).limit(1);
  if (!person || person.deletedAt) throw new ServiceError("not_found", "No such person in Harbour.");
  if (c.appointments.some((x) => x.positionId === a.post_id && x.memberId === a.person_id)) throw new ServiceError("invalid", "They already hold this post.");
}

/** Make it, as the owner allowed, through the screen's own service, audited
 *  "via key". */
export async function appointForKey(actor: Actor, body: Record<string, unknown>): Promise<{ appointment_id: string; created: boolean }> {
  await assertAppoint(actor, body);
  const a = body as AppointArgs;
  if (a.appointment_id) {
    await updateAppointment(actor, a.appointment_id, {
      ...(a.term_start !== undefined ? { termStart: a.term_start } : {}),
      ...(a.term_end !== undefined ? { termEnd: a.term_end } : {}),
    });
    return { appointment_id: a.appointment_id, created: false };
  }
  const made = await addAppointment(actor, a.post_id!, { memberId: a.person_id!, termStart: a.term_start ?? null, termEnd: a.term_end ?? null });
  if (!made) throw new ServiceError("not_found", "No such committee post. Read the committee again with committee.");
  return { appointment_id: made.id, created: true };
}

/** May `actor` end this appointment? People at Edit, and it exists. */
export async function assertEndAppointment(actor: Actor, id: string): Promise<void> {
  assertSection(actor, "people", "write");
  const [row] = await db.select({ id: committeeAppointments.id }).from(committeeAppointments).where(eq(committeeAppointments.id, id)).limit(1);
  if (!row) throw new ServiceError("not_found", "No such appointment. Read the committee again with committee.");
}

export async function endAppointmentForKey(actor: Actor, id: string): Promise<void> {
  await assertEndAppointment(actor, id);
  if (!(await deleteAppointment(actor, id))) throw new ServiceError("not_found", "No such appointment. Read the committee again with committee.");
}

// ── Posts ───────────────────────────────────────────────────────────────────

type PostArgs = { act: "add" | "change" | "delete"; post_id?: string; title?: string; kind?: "exec" | "subcommittee"; mailbox?: string | null; active?: boolean };

/** The post as the call would leave it. */
const changed = (p: Post, a: PostArgs): Post => ({
  ...p,
  title: a.title !== undefined ? a.title.trim() : p.title,
  grouping: a.kind ?? p.grouping,
  mailbox: a.mailbox !== undefined ? a.mailbox?.trim() || null : p.mailbox,
  active: a.active ?? p.active,
});

/** May `actor` make this change to the posts? People at Edit, the screen's
 *  refusals, a mailbox only as a plain address the owner reads exactly, and a
 *  change that changes something. */
export async function assertPostChange(actor: Actor, body: Record<string, unknown>): Promise<void> {
  assertSection(actor, "people", "write");
  const a = body as PostArgs;
  const fields = [a.title, a.kind, a.mailbox, a.active].filter((v) => v !== undefined).length;
  if (a.title !== undefined && !a.title.trim()) throw new ServiceError("invalid", "A post needs a title.");
  const mailbox = str(a.mailbox)?.trim();
  if (mailbox && !isPlainEmail(mailbox)) throw new ServiceError("invalid", "A mailbox must be a plain email address.");
  // 🛑 NO HIDDEN CHARACTERS: the card strips them (`keyWords`), so the owner
  // would allow words that read otherwise on /committee.
  const visible = (post: Post | undefined) => {
    if (a.title !== undefined) assertVisible("title", post?.title ?? "", a.title);
    if (mailbox) assertVisible("mailbox", post?.mailbox ?? "", mailbox);
  };
  if (a.act === "add") {
    if (a.post_id) throw new ServiceError("invalid", "A new post takes no post_id.");
    if (!a.title?.trim()) throw new ServiceError("invalid", "A post needs a title.");
    if (a.active !== undefined) throw new ServiceError("invalid", "A new post is active. Mark it inactive with change once it is added.");
    visible(undefined);
    return;
  }
  const c = await readCommittee();
  const post = c.posts.find((p) => p.id === a.post_id);
  if (!post) throw new ServiceError("not_found", "No such committee post. Read the committee again with committee.");
  visible(post);
  if (a.act === "delete") {
    if (fields > 0) throw new ServiceError("invalid", "Delete takes only post_id.");
    return;
  }
  if (fields === 0) throw new ServiceError("invalid", "Give title, kind, mailbox or active to change.");
  if (digest(changed(post, a)) === digest(post)) throw new ServiceError("invalid", "The post already reads so.");
}

export async function postChangeForKey(actor: Actor, body: Record<string, unknown>): Promise<{ post_id: string }> {
  await assertPostChange(actor, body);
  const a = body as PostArgs;
  if (a.act === "add") return { post_id: (await createPosition(actor, { title: a.title!, grouping: a.kind, mailbox: a.mailbox ?? null })).id };
  const id = a.post_id!;
  const ok =
    a.act === "delete"
      ? await deletePosition(actor, id)
      : await updatePosition(actor, id, {
          ...(a.title !== undefined ? { title: a.title } : {}),
          ...(a.kind !== undefined ? { grouping: a.kind } : {}),
          ...(a.mailbox !== undefined ? { mailbox: a.mailbox } : {}),
          ...(a.active !== undefined ? { active: a.active } : {}),
        });
  if (!ok) throw new ServiceError("not_found", "No such committee post. Read the committee again with committee.");
  return { post_id: id };
}
