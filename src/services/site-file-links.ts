import { eq, notInArray } from "drizzle-orm";

import { db } from "../db/client.js";
import { emailCampaigns, emailCampaignTemplates, eventMessages, eventPeople, eventRecordings, events, journalArticles, systemEmailOverrides } from "../db/schema/index.js";
import type { Section } from "../lib/capabilities.js";
import { mediaIdsOnPage } from "../lib/site-files.js";

// WHAT LINKS TO A LIBRARY FILE OUTSIDE THE WEBSITE'S PAGES: the pages are the
// library's own (`usedOn`, services/site-media.ts); this is the rest. Read by
// the Files screen's delete warning (`deleteFile`) and by a key's held
// delete and folder change (services/agent-website-files.ts). NO ACTOR: read
// after the caller's own check.

/** One place that links to a file: what it is, by name (typed by staff, so a
 *  caller quotes it as it quotes any typed words), and its state. */
export type FileLink =
  | { kind: "campaign"; name: string; state: "sent" | "scheduled" | "draft" | "unsent" | "sending" }
  | { kind: "template" | "system_email" | "article" | "recording" | "speaker" | "note" | "event" | "venue"; name: string; at: string | null; live: boolean };

/** What the reader may read, by section: their role's (`roleCan`). */
export type Reads = (section: Section) => boolean;

/**
 * How a card or warning says one, its name through `q`. 🛑 A NAME ONLY WHERE
 * THE READER'S ROLE READS IT: an email's subject and a template's name are
 * Emails', a note to an event's people and an event not on the site are
 * Events', an article not on the site is the Journal's, a system email
 * Settings'. Otherwise it is said without one. What is on the public site
 * (an event page, an article, a venue on it) is named to anyone.
 */
export function fileLinkLine(l: FileLink, q: (s: string) => string, reads: Reads): string {
  const event = (at: string | null, live: boolean) => (live ? (at ?? "") : reads("events") ? `${at} (not on the site yet)` : "an event not on the site yet");
  switch (l.kind) {
    case "campaign":
      if (l.state === "sending") return reads("emails") ? `the email ${q(l.name)} being sent` : "an email being sent";
      return reads("emails") ? `the ${l.state} email ${q(l.name)}` : `${l.state === "unsent" ? "an" : "a"} ${l.state} email`;
    case "template":
      return reads("emails") ? `the email template ${q(l.name)}` : "an email template";
    case "system_email":
      return reads("settings") ? `the system email ${l.name}` : "a system email";
    case "article":
      return l.live ? `the journal article ${q(l.name)}` : reads("journal") ? `the journal article ${q(l.name)} (not on the site)` : "a journal article not on the site";
    case "recording":
      return `a recording on ${event(l.at, l.live)}`;
    case "speaker":
      return `a speaker's bio on ${event(l.at, l.live)}`;
    case "note":
      return reads("events") ? `the note ${q(l.name)} sent to the people of ${l.at}` : "a note sent to an event's people";
    case "venue":
      return reads("events") ? `the venue ${q(l.name)}` : "a venue";
    default:
      return l.live ? `the event page ${l.at}` : reads("events") ? `the event page ${l.at} (not on the site yet)` : "an event page not on the site yet";
  }
}

const keyOf = (l: FileLink): string => JSON.stringify(l);

/**
 * Every place outside the pages whose words link to one of `ids`, by file.
 * The broken-link report's sources (services/content-links.ts `collectLinks`),
 * with what that report leaves out because a link there can't be fixed or
 * isn't checked: campaigns already sent, notes sent to an event's people, and
 * speakers' bios. Matched as the pages are, on the file's serving address in
 * the raw words (lib/site-files.ts `mediaIdsOnPage`), which finds every link
 * the report's extraction finds there, and a bare address too.
 */
export async function linksTo(ids: ReadonlySet<string>, exceptPeople: readonly string[] = []): Promise<Map<string, FileLink[]>> {
  const out = new Map<string, FileLink[]>();
  if (!ids.size) return out;
  const { collectLinks } = await import("./content-links.js");
  const [collected, campaigns, templates, overrides, notes, eventRows, people, articles, recordings] = await Promise.all([
    collectLinks(),
    db.select({ subject: emailCampaigns.subject, status: emailCampaigns.status, scheduledAt: emailCampaigns.scheduledAt, blocks: emailCampaigns.blocks }).from(emailCampaigns),
    db.select({ name: emailCampaignTemplates.name, blocks: emailCampaignTemplates.blocks }).from(emailCampaignTemplates),
    db.select().from(systemEmailOverrides),
    db.select({ subject: eventMessages.subject, body: eventMessages.body, eventId: eventMessages.eventId }).from(eventMessages),
    db.select({ id: events.id, slug: events.slug, title: events.title, published: events.published, description: events.description, links: events.links, speakers: events.speakers }).from(events),
    // `exceptPeople`: people being erased, whose own bios go with them.
    db.select({ eventId: eventPeople.eventId, bio: eventPeople.bio }).from(eventPeople).where(exceptPeople.length ? notInArray(eventPeople.memberId, [...exceptPeople]) : undefined),
    db.select({ id: journalArticles.id, title: journalArticles.title, abstract: journalArticles.abstract, bodyHtml: journalArticles.bodyHtml, license: journalArticles.license, publishedAt: journalArticles.publishedAt }).from(journalArticles),
    db.select({ id: eventRecordings.id, eventId: eventRecordings.eventId, url: eventRecordings.url }).from(eventRecordings).innerJoin(events, eq(events.id, eventRecordings.eventId)),
  ]);
  const ev = new Map(eventRows.map((e) => [e.id, e]));
  const page = (eventId: string) => `/events/${ev.get(eventId)?.slug ?? ""}`;
  const art = new Map(articles.map((a) => [a.id, a]));
  // On the site once its date has passed, as services/journal.ts `articleIsPublic`.
  const now = new Date();
  const isPublic = (at: Date | null | undefined) => at != null && at <= now;
  const add = (content: unknown, link: FileLink) => {
    for (const id of mediaIdsOnPage(content)) {
      if (!ids.has(id)) continue;
      const seen = out.get(id) ?? [];
      if (!seen.some((s) => keyOf(s) === keyOf(link))) out.set(id, [...seen, link]);
    }
  };
  const eventLink = (id: string): FileLink => ({ kind: "event", name: ev.get(id)?.title ?? "", at: page(id), live: ev.get(id)?.published === true });
  const recordingLink = (eventId: string): FileLink => ({ kind: "recording", name: "", at: page(eventId), live: ev.get(eventId)?.published === true });
  const articleLink = (id: string): FileLink => ({ kind: "article", name: art.get(id)?.title ?? "", at: null, live: isPublic(art.get(id)?.publishedAt) });
  // The report's own sources, as it extracts them.
  for (const s of collected) {
    const keys = s.links.map((l) => l.key);
    if (s.source === "article") add(keys, articleLink(s.sourceId));
    else if (s.source === "event") add(keys, eventLink(s.sourceId));
    else if (s.source === "recording") add(keys, recordingLink(recordings.find((r) => r.id === s.sourceId)?.eventId ?? ""));
    else if (s.source === "system_email") add(keys, { kind: "system_email", name: s.sourceId, at: null, live: true });
    else if (s.source === "campaign_template") add(keys, { kind: "template", name: s.sourceLabel, at: null, live: true });
    else if (s.source === "venue") add(keys, { kind: "venue", name: s.sourceLabel, at: null, live: true });
  }
  // The same rows' raw words, and what the report leaves out.
  for (const c of campaigns) {
    const state = c.status === "sent" ? "sent" : c.status === "draft" ? (c.scheduledAt ? "scheduled" : "draft") : c.status === "cancelled" || c.status === "failed" ? "unsent" : "sending";
    add(c.blocks, { kind: "campaign", name: c.subject, state });
  }
  for (const t of templates) add(t.blocks, { kind: "template", name: t.name, at: null, live: true });
  for (const o of overrides) add([o.subject, o.heading, o.body, o.ctaLabel, o.footerNote], { kind: "system_email", name: o.key, at: null, live: true });
  for (const n of notes) add(n.body, { kind: "note", name: n.subject, at: page(n.eventId), live: true });
  for (const e of eventRows) {
    add([e.description, e.links], eventLink(e.id));
    add((e.speakers ?? []).map((s) => s.bio), { kind: "speaker", name: "", at: page(e.id), live: e.published });
  }
  for (const p of people) add(p.bio, { kind: "speaker", name: "", at: page(p.eventId), live: ev.get(p.eventId)?.published === true });
  for (const a of articles) add([a.abstract, a.bodyHtml, a.license], articleLink(a.id));
  for (const r of recordings) add(r.url, recordingLink(r.eventId));
  return out;
}
