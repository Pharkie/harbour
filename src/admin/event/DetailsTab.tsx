import { lazy, Suspense, useEffect, useRef, useState, type Ref } from "react";
import { Link } from "react-router-dom";

import { CATEGORY_LABEL, CPD_TYPE_OPTIONS, type AdminEventFull, type EventPersonCard, type EventAttachment, type EventLink, type EventPersonLink, type EventSpeaker } from "../data";
import { eventEndedLocal, speakerEmailMissing, speakerLacksEmail } from "../../lib/event-speakers.js";
import { descriptionToText } from "../../lib/event-description";
import { isEventCategory } from "../../lib/format";
import type { BasemapStyles } from "../../lib/basemap";
import { needsJoinUrl, ONLINE_PLATFORM_LABEL, ONLINE_PLATFORMS, type OnlinePlatform } from "../../lib/event-platforms";
import { EventRecordings } from "../EventRecordings";
import { cpdCategoryPatch, showsCpdHours } from "../../lib/event-cpd";
import { VenueManager, type Venue } from "../VenueManager";
import { RecDayBlock } from "../record/DayBlock";
import { RecMapTile, RecPlatformTile } from "../record/MapTile";
import { RecPerson } from "../record/Person";
import { RecField, RecRegion, RecSection } from "../record/parts";
import { SaveButton } from "../SaveButton";
import { LoadError } from "../useLoad";
import { inputRowCls, lbl } from "../field-styles";
import { PersonPicker } from "../PersonPicker";
import { emptyCard, Face, GuestPhotoChoice, PersonCard, PersonRow, RemoveButton, shownPhoto } from "./SpeakerCards";
import { fileDropRef } from "../../lib/file-drop";
import { NewSpeakerDialog } from "./NewSpeakerDialog";
import { PicturePicker, type EventImage } from "./PicturePicker";
import { inputCls, Labelled, NotSet, RegionEditButton } from "./fields";

/** Lazy, the way the page editor loads its own: Tiptap is ~200 KB of editor
 *  nobody reading bookings or attendees needs in the bundle. */
const RichTextBasic = lazy(() => import("../RichTextBasic").then((m) => ({ default: m.RichTextBasic })));

// DETAILS — WHAT THE EVENT IS (§101). Title, description, speakers, links,
// attachments, when and where, format, venue, organisers, category, CPD,
// recordings.
//
// 🛑 ONE EDIT PER REGION, IN THE REGION HEAD (§101). Edit… on the region opens
// the whole region, Save sends only this region's fields, and Cancel discards.
// Nothing on Ticket types can be changed from here and nothing here can be
// changed from Ticket types.
//
// 🛑 THE E2E SUITE DRIVES THESE CONTROLS BY NAME (Link text, Link URL, Speaker
// name and others): a label or aria-label changed here breaks a spec.

/** A category's label, or its stored key when the key is not in the list. */
export const categoryLabelOrKey = (slug: string): string => (isEventCategory(slug) ? CATEGORY_LABEL[slug]! : slug);

/** What the day block and the map need, resolved from the venue list. */
function venueOf(venues: Venue[], id: string | null): Venue | null {
  return venues.find((v) => v.id === id) ?? null;
}

export function DetailsTab({
  e,
  draft,
  setDraft,
  onSave,
  saving,
  saved,
  saveError,
  speakerErrors,
  onEdit,
  editable,
  venues,
  setVenues,
  images,
  lookupErrors,
  onImageChanged,
  onAttachmentUpload,
  uploading,
  attachError,
  onAttachmentRemove,
  basemap,
  ended,
  eventId,
  categoryFixed = false,
  editButtonRef,
}: {
  e: AdminEventFull;
  draft: AdminEventFull | null;
  setDraft: React.Dispatch<React.SetStateAction<AdminEventFull | null>>;
  onSave: () => void;
  saving: boolean;
  saved: boolean;
  saveError: string | null;
  speakerErrors?: Map<number, string>;
  onEdit: () => void;
  editable: boolean;
  venues: Venue[];
  setVenues: React.Dispatch<React.SetStateAction<Venue[]>>;
  images: EventImage[];
  lookupErrors?: string[];
  onImageChanged: (img: EventImage) => void;
  onAttachmentUpload: (f: File) => void;
  uploading: boolean;
  attachError: string | null;
  onAttachmentRemove: (key: string) => void;
  basemap?: BasemapStyles;
  /** The event has finished. Recordings only exist after that (§112). */
  ended: boolean;
  eventId: string;
  /** See `DetailsFields`. */
  categoryFixed?: boolean;
  /** The region's Edit…/Cancel button, where the discard dialog returns focus. */
  editButtonRef?: Ref<HTMLButtonElement>;
}) {
  const venue = venueOf(venues, e.venueId);
  const platform = ONLINE_PLATFORM_LABEL[(e.onlinePlatform ?? "zoom") as OnlinePlatform];
  const online = e.format === "online" || e.format === "hybrid";
  const inPerson = e.format === "in_person" || e.format === "hybrid";
  const formatLabel = e.format === "online" ? "Online" : e.format === "hybrid" ? "In person & online" : "In person";
  // Before the event ends the Recordings section is not drawn; the field's
  // "Add a recording…" draws it, so the early add has somewhere to land.
  const [addingRecording, setAddingRecording] = useState(false);

  return (
    <>
      <RecRegion
        title="Details"
        action={
          // The draft snapshots the record; this tab renders only once EventDetail has
          // loaded it, so an Edit… click always has a record to copy.
          editable ? <RegionEditButton ref={editButtonRef} editing={draft !== null} onClick={onEdit} /> : undefined
        }
      />

      {draft ? (
        <DetailsFields
          draft={draft}
          setDraft={setDraft}
          venues={venues}
          setVenues={setVenues}
          images={images}
          lookupErrors={lookupErrors}
          onImageChanged={onImageChanged}
          onAttachmentUpload={onAttachmentUpload}
          uploading={uploading}
          attachError={attachError}
          onAttachmentRemove={onAttachmentRemove}
          footer={
            <SaveButton saving={saving} saved={saved} onClick={onSave}>
              Save details
            </SaveButton>
          }
          footerError={saveError}
          savedSpeakers={e.speakers}
          savedPeople={[...e.people.map((p) => p.memberId), ...e.organisers.map((o) => o.id)]}
          speakerErrors={speakerErrors}
          categoryFixed={categoryFixed}
        />
      ) : (
        <>
          {/* Two columns: what the event SAYS on the left, when and where DRAWN
              on the right (§110, §111). The card stacks under the fields below
              xl, where the record column is too narrow to carry both. */}
          <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_292px]">
            <div className="min-w-0">
              <RecField label="Title">{e.title}</RecField>

              {/* THE DESCRIPTION SHOWS ITS OPENING, NOT A WORD COUNT (§114): a
                  count hides the thing people came to read behind a click.
                  §149: THE PREVIEW RENDERS THE MARKS, IT DOES NOT STRIP THEM.
                  Stripped to plain text, "The shape of the day: 09:30
                  registration, 10:00 three papers…" reads identically whether
                  the office wrote a heading and a list or one run-on paragraph,
                  and those two publish completely differently. The preview
                  exists to say what is published.

                  🛑 THE STRUCTURE, NOT THE WEBSITE'S TYPE SCALE. A heading here
                  is a WEIGHT at record size, not 21px serif — a record field is
                  not the place to reproduce the public page. The scale is in
                  styles/global.css under [data-rec-richtext].

                  🛑 ON `dangerouslySetInnerHTML`, since it is a stored-XSS sink.
                  Every path into this string is closed: `updateEvent` runs rich
                  values through `sanitizeRichTextHtml` before they are stored
                  (services/events.ts), `descriptionToHtml` ESCAPES the legacy
                  plain-text branch, and `getEventForAdmin` is what converts, so
                  what arrives here has been through one of the two. The
                  sanitiser itself is not imported: it is `sanitize-html`, a Node
                  package, and pulling it into the island would be a large
                  dependency doing a job already done on the way in. */}
              <RecField label="Description">
                {e.description.trim() ? (
                  <span className="min-w-0">
                    <span
                      data-rec-richtext
                      className="block max-h-[134px] overflow-hidden text-ui-sm leading-[1.55] text-foreground-muted [mask-image:linear-gradient(to_bottom,#000_114px,transparent)]"
                      dangerouslySetInnerHTML={{ __html: e.description }}
                    />
                    <span className="mono mt-1.5 block text-ui-xs text-foreground-subtle">{describeBlocks(e.description)}</span>
                  </span>
                ) : (
                  <NotSet />
                )}
              </RecField>

              <RecField label="Links">
                {e.links.length === 0 ? (
                  <NotSet />
                ) : (
                  <span className="flex min-w-0 flex-col gap-1">
                    {e.links.map((l) => (
                      <a key={l.url} href={l.url} target="_blank" rel="noreferrer" className="truncate text-ui-sm text-primary no-underline hover:underline">
                        {l.text} ↗
                      </a>
                    ))}
                  </span>
                )}
              </RecField>

              <RecField label="Attachments">
                {e.attachments.length === 0 ? (
                  <NotSet />
                ) : (
                  <span className="flex min-w-0 flex-col gap-1">
                    {e.attachments.map((a) => (
                      <a
                        key={a.key}
                        href={`/api/events/${eventId}/attachment/${a.key.split("/").pop()}`}
                        target="_blank"
                        rel="noreferrer"
                        className="truncate text-ui-sm text-primary no-underline hover:underline"
                      >
                        {a.name} <span className="text-foreground-subtle">{Math.max(1, Math.round(a.size / 1024))} KB</span>
                      </a>
                    ))}
                  </span>
                )}
              </RecField>

              <RecField label="Format">{formatLabel}</RecField>
              <RecField label="Category">{e.category ? <span className="tag">{categoryLabelOrKey(e.category)}</span> : <NotSet>Uncategorised</NotSet>}</RecField>
              <RecField label="CPD">{cpdLabel(e)}</RecField>

              {/* ADDING A RECORDING IS THE ACT ON THIS FIELD (§147). One act per
                  field, as sign-in has on the member record (§137). Before the
                  event ends the promise IS the only fact there is, and this
                  switch is the promise, so the early add belongs here. Once the
                  event has ended, the Recordings section below owns the act and
                  this stops offering a second route to it. */}
              <RecField
                label="Recording"
                action={
                  !ended && editable && !addingRecording ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => {
                        setAddingRecording(true);
                        requestAnimationFrame(() => document.getElementById("recordings")?.scrollIntoView({ block: "start" }));
                      }}
                    >
                      Add a recording…
                    </button>
                  ) : undefined
                }
              >
                <span className={`tag ${e.recordingAvailable ? "border-action text-action" : "text-foreground-subtle"}`}>{e.recordingAvailable ? "On" : "Off"}</span>
                <span className="text-foreground-muted">{e.recordingAvailable ? "Promised on the event page" : "Not promised"}</span>
              </RecField>

              {/* 🛑 A SWITCH ON THE EVENT PAGE, SO IT SITS WITH THE OTHER ONE:
                  beside Recording, as the form puts its tick-box beside "This
                  event will be recorded", not in the Hosts box. */}
              <RecField label="Enquiry form">
                <span className={`tag ${e.contactFormEnabled ? "border-action text-action" : "text-foreground-subtle"}`}>{e.contactFormEnabled ? "On" : "Off"}</span>
                <span className="text-foreground-muted">{e.contactFormEnabled ? "Shown on the event page" : "Not shown"}</span>
              </RecField>
            </div>

            {/* WHEN AND WHERE, DRAWN (§110, §111). A date and two times in mono
                is a fact you assemble in your head; the bar is legible before a
                number is read. The tile is a map engine drawing one frame, not
                an interactive map (see record/MapTile). */}
            <div className="border border-border bg-surface p-3.5">
              <RecDayBlock startsAt={e.startsAtLocal} endsAt={e.endsAtLocal || null} />
              <div className="mt-3.5">
                {online && !inPerson ? (
                  <RecPlatformTile platform={platform} />
                ) : venue?.postcode ? (
                  <RecMapTile postcode={venue.postcode} label={venue.name} basemap={basemap} />
                ) : null}
              </div>
              <div className="mt-2.5 text-ui-sm leading-[1.45]">
                {inPerson ? (
                  venue ? (
                    <>
                      <b>{venue.name}</b>
                      <div className="mt-0.5 text-foreground-subtle">{[venue.address, venue.city, venue.postcode].filter(Boolean).join(", ")}</div>
                    </>
                  ) : (
                    <NotSet>No venue set</NotSet>
                  )
                ) : (
                  <b>Online · {platform}</b>
                )}
                {online && inPerson && <div className="mt-1 text-foreground-subtle">Also online · {platform}</div>}
              </div>
              {/* 🛑 NO "Venues are managed in this region's Edit…" HERE. It is
                  the sentence the copy rule bans: it describes how to operate
                  the interface, and the Edit… button above already says so. */}
              <div className="mt-2.5 flex flex-wrap gap-3">
                {venue?.mapsUrl && (
                  <a href={venue.mapsUrl} target="_blank" rel="noreferrer" className="text-ui-xs text-primary no-underline hover:underline">
                    Open in maps ↗
                  </a>
                )}
              </div>
            </div>
          </div>

          {/* A PERSON IS NEVER A TEXT FIELD (§109). Each organiser's name links
              to their record and the copy control sits against the address it
              copies. Every one of them is who an enquiry reaches. */}
          <RecSection>Hosts</RecSection>
          <div className="flex flex-wrap items-center gap-4 border border-border bg-surface px-3.5 py-3">
            {e.organisers.length > 0 ? (
              e.organisers.map((o) => <RecPerson key={o.id} id={o.id} name={o.name} email={o.email} />)
            ) : (
              <NotSet>Nobody set</NotSet>
            )}
          </div>

          {/* THE SAME BLOCK THE EVENT PAGE DRAWS, in the same order: the members
              who are linked, then the guests. Every name with a record opens
              it: a guest with an email has one (`personId`, made or matched on
              save); a guest without is plain text, because there is nothing
              to open (record/Person.tsx).

              🛑 A GUEST WITHOUT AN EMAIL IS AN ERROR ON AN UPCOMING EVENT, not
              a state (lib/event-speakers.ts): the editor's
              own line, linking into the editor at that field. Only a past
              event keeps the neutral "No email" flag. */}
          <RecSection>Speakers</RecSection>
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border border-border bg-surface px-3.5 py-3">
            {e.people.length === 0 && e.speakers.length === 0 ? (
              <NotSet>Nobody set</NotSet>
            ) : (
              <>
                {e.people.map((person) => (
                  <RecPerson key={person.memberId} id={person.memberId} name={person.name} />
                ))}
                {e.speakers.map((sp, i) => (
                  <span key={`${i}:${sp.name}`} className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    <RecPerson id={sp.personId} name={sp.name} />
                    {speakerLacksEmail(sp) &&
                      (eventEndedLocal(e) ? (
                        <span className="tag">No email</span>
                      ) : editable ? (
                        <Link to="?edit=speakers" className="text-ui-xs text-danger underline underline-offset-2 hover:no-underline">
                          {speakerEmailMissing(sp.name)}
                        </Link>
                      ) : (
                        <span className="text-ui-xs text-danger">
                          {speakerEmailMissing(sp.name)}
                        </span>
                      ))}
                  </span>
                ))}
              </>
            )}
          </div>

          {/* RECORDINGS APPEAR ONCE THE EVENT HAS ENDED (§112): before the end
              time the only fact is the promise, which is the Recording field
              above. The ABILITY is not gated, only the section: the act
              sits on that field, and pressing it draws this. */}
          {(ended || addingRecording) && (
            <div id="recordings" className="mt-6">
              <EventRecordings eventId={eventId} adding={!ended && addingRecording} />
            </div>
          )}
        </>
      )}
    </>
  );
}

/** "Clinical practice · 3 hours", or the absence stated as a fact rather than a
 *  switch position (§142: a value never reads as an imperative). */
function cpdLabel(e: AdminEventFull) {
  if (e.cpdActivityType == null && e.cpdHours == null) return <NotSet>Not CPD-applicable</NotSet>;
  const type = CPD_TYPE_OPTIONS.find((o) => o.type === e.cpdActivityType)?.label;
  const hours = e.cpdHours == null ? null : `${e.cpdHours} ${e.cpdHours === 1 ? "hour" : "hours"}`;
  return [type, hours].filter(Boolean).join(" · ") || <NotSet>Not CPD-applicable</NotSet>;
}

/**
 * The count line under the description's opening —
 * `60 words · 2 paragraphs · 1 heading · 1 list (5)`, in mono because it is
 * figures, and in lower case because capitals are the kicker's alone
 * (design-source ds/typography.html).
 *
 * 🛑 IT NAMES BLOCKS, NOT JUST WORDS (§149), because that is the fact rich text
 * adds and it is exactly what the clamp hides: a heading and a list publish
 * completely differently from a run of paragraphs, and the reader can only see
 * the first 134px. What the clamp hides, this names.
 *
 * 🛑 AND IT NAMES ONLY WHAT IS PRESENT. A line reading "0 headings · 0 lists" on
 * every plain description is noise on every record in order to be informative on
 * a few, which is the same failure as a zero-count filter chip (§45).
 *
 * Counted from the tags rather than from a parse: the string is the editor's own
 * output on a seven-mark allowlist, so `<h4`, `<ul` and `<li` are not ambiguous
 * here the way they would be in arbitrary HTML.
 */
function describeBlocks(html: string): string {
  const count = (re: RegExp) => (html.match(re) ?? []).length;
  const words = descriptionToText(html).split(/\s+/).filter(Boolean).length;
  const paras = count(/<p[\s>]/gi);
  const headings = count(/<h[45][\s>]/gi);
  const lists = count(/<[uo]l[\s>]/gi);
  const items = count(/<li[\s>]/gi);

  const parts = [`${words} ${words === 1 ? "word" : "words"}`];
  // A legacy plain-text description has no <p> at all until somebody saves it in
  // the editor, and "0 paragraphs" over a wall of prose is a lie. It is one.
  const paraCount = paras || (words > 0 ? 1 : 0);
  if (paraCount) parts.push(`${paraCount} ${paraCount === 1 ? "paragraph" : "paragraphs"}`);
  if (headings) parts.push(`${headings} ${headings === 1 ? "heading" : "headings"}`);
  if (lists) parts.push(`${lists} ${lists === 1 ? "list" : "lists"}${items ? ` (${items})` : ""}`);
  return parts.join(" · ");
}

/* ── the fields ──────────────────────────────────────────────────────────── */

/**
 * EVERY DETAILS FIELD, ONCE, WHEREVER DETAILS ARE TYPED.
 *
 * 🛑 THIS IS THE DRIFT-PREVENTION CONSTRAINT. "Add an event" is a single
 * vertical page (Details, then Ticket types, then one Create), and two screens
 * authoring the same twenty fields drift apart the first time somebody adds
 * one to only one of them. So there is no second copy. `NewEvent` renders
 * THIS, and the record's Details tab renders THIS, and a field added here
 * appears in both because there is nowhere else to add it.
 *
 * Three things make it usable outside the tab:
 *
 * 1. **No region head and no read view.** Those are the rest of `DetailsTab`;
 *    the create page wants the form, always open, and nothing that offers to
 *    close it.
 * 2. **`footer` rather than a Save button.** The record puts "Save details"
 *    there because a region saves its own fields. The create page puts nothing
 *    there, because the only commit on that page is the one Create at the
 *    bottom — no region may save before the row exists.
 * 3. **Attachments are optional and OMITTED at creation** (see below).
 */
/** 🛑 ONE SIZE FOR EVERY "+ Add" (agreed 28 Nov): the buttons and the two
 *  search boxes (speaker, host) share height, type size and padding. */
const adderBtnCls = "btn btn-ghost btn-sm";
const adderBoxCls = "field flex h-auto min-h-11 w-64 max-w-full items-center px-3 py-0 pointer-fine:min-h-[var(--control-h-sm)]";
const pickerInputCls = "min-h-0 w-full bg-transparent px-0 py-1 text-ui-xs text-foreground placeholder:text-foreground-subtle focus:outline-none";

export function DetailsFields({
  draft,
  setDraft,
  venues,
  setVenues,
  images,
  lookupErrors = [],
  onImageChanged,
  onAttachmentUpload,
  uploading,
  attachError,
  onAttachmentRemove,
  footer,
  footerError,
  savedSpeakers = [],
  savedPeople = [],
  speakerErrors,
  creating = false,
  categoryFixed = false,
}: {
  draft: AdminEventFull;
  setDraft: React.Dispatch<React.SetStateAction<AdminEventFull | null>>;
  venues: Venue[];
  setVenues: React.Dispatch<React.SetStateAction<Venue[]>>;
  images: EventImage[];
  /** Whichever of the lists above did not arrive (`useEventLookups`). An empty
   *  venue or picture list is otherwise a statement that the Society has none
   *  of them. */
  lookupErrors?: string[];
  onImageChanged: (img: EventImage) => void;
  /** Absent = the attachments block is not drawn at all. See the block itself. */
  onAttachmentUpload?: (f: File) => void;
  uploading?: boolean;
  attachError?: string | null;
  onAttachmentRemove?: (key: string) => void;
  /** What commits these fields, if anything here does. The record passes its
   *  region Save; the create page passes nothing and commits below both forms. */
  footer?: React.ReactNode;
  footerError?: string | null;
  /** The speakers as saved, so an older one without an email is known from
   *  the start: an error on an upcoming event, a "No email" flag on a past one
   *  (lib/event-speakers.ts). */
  savedSpeakers?: EventSpeaker[];
  /** Whom the saved event holds, as speaker or host. */
  savedPeople?: string[];
  /** A guest speaker's email problem, by row, after a refused Save. */
  speakerErrors?: Map<number, string>;
  /**
   * This form is being used to CREATE an event rather than to change one.
   *
   * 🛑 ONE PROP, BECAUSE IT IS ONE FACT. It marks the two fields the database
   * cannot do without (title and starts_at are its only NOT NULL columns with no
   * default), AND it decides which blocks are drawn at all. Two booleans that are
   * always set together are a pair somebody eventually sets apart.
   *
   * 🛑 WHAT IT HIDES IS NOT LOST, IT IS LATER. Description, the promotional
   * image, speakers, links and the CPD pair are all on the record's Details tab
   * thirty seconds after Create, on an event that exists. Nothing is deleted and
   * no field moves to a different screen: the create page does not ask for the
   * marketing copy before it has asked for the date.
   */
  creating?: boolean;
  /** The category is shown, not chosen: a Conference organiser's events are
   *  conferences (services/events.ts refuses any other). */
  categoryFixed?: boolean;
}) {
  // 🛑 FUNCTIONAL, NOT `{ ...draft, ...patch }`. `draft` is this render's value:
  // two fields committing in one React batch would both spread the same stale
  // object and the first write would vanish with no error. A patch derived from
  // the draft (adding a speaker, removing a link) passes a function so that it
  // reads the same up-to-date draft it is about to replace.
  const set = (patch: Partial<AdminEventFull> | ((d: AdminEventFull) => Partial<AdminEventFull>)) =>
    setDraft((d) => (d ? { ...d, ...(typeof patch === "function" ? patch(d) : patch) } : d));
  const setLink = (i: number, patch: Partial<EventLink>) => set((d) => ({ links: d.links.map((l, j) => (j === i ? { ...l, ...patch } : l)) }));
  const setSpeaker = (i: number, patch: Partial<EventSpeaker>) => set((d) => ({ speakers: d.speakers.map((s, j) => (j === i ? { ...s, ...patch } : s)) }));
  /** The card for a linked person: the one the draft holds, or an empty one
   *  while theirs is fetched (`loadCard`). */
  const cardFor = (memberId: string, name: string): EventPersonCard => draft.personCards.find((c) => c.memberId === memberId) ?? emptyCard({ memberId, recordName: name });
  const setCard = (next: EventPersonCard) =>
    set((d) => ({ personCards: d.personCards.some((c) => c.memberId === next.memberId) ? d.personCards.map((c) => (c.memberId === next.memberId ? next : c)) : [...d.personCards, next] }));
  /** A person just picked: their own paragraph and photos, from their record,
   *  so the card starts from what they already have and Save never blanks a
   *  paragraph another event gave them. A card already in the draft stays. */
  const loadCard = async (memberId: string) => {
    if (draft.personCards.some((c) => c.memberId === memberId)) return;
    const r = await fetch(`/api/members/${memberId}/speaker-card`).catch(() => null);
    const d = r?.ok ? ((await r.json()) as { card?: EventPersonCard }) : null;
    const card = d?.card ? { ...d.card, loaded: true as const } : null;
    if (!card) return;
    // Their headshot as a guest speaker, saved as theirs unless another choice is made.
    const img = card.guestPhotoUrl ? await fetch(card.guestPhotoUrl).catch(() => null) : null;
    const blob = img?.ok ? await img.blob() : null;
    if (blob) card.pendingPhoto = { kind: "upload", blob, previewUrl: URL.createObjectURL(blob) };
    // Typed into before the answer came: what was typed wins.
    set((dr) => {
      const typed = dr.personCards.find((c) => c.memberId === memberId);
      const merged = typed ? { ...card, shownName: typed.shownName, bio: typed.bio || card.bio, pendingPhoto: typed.pendingPhoto ?? card.pendingPhoto } : card;
      return { personCards: [...dr.personCards.filter((c) => c.memberId !== memberId), merged] };
    });
  };
  /** What was typed when "Add … as a new speaker" was chosen. */
  const [newSpeaker, setNewSpeaker] = useState<string | null>(null);
  /** A guest row to point to: the new speaker's address is on it already. */
  const [pointAt, setPointAt] = useState<number | null>(null);
  const guestRows = useRef<(HTMLInputElement | null)[]>([]);
  // After the dialog has closed and handed focus back.
  useEffect(() => {
    if (pointAt === null) return;
    guestRows.current[pointAt]?.focus();
    setPointAt(null);
  }, [pointAt]);
  /** On Speakers already: by their record, or as a guest row that has one. */
  const speaks = (id: string) => draft.people.some((p) => p.memberId === id) || draft.speakers.some((s) => s.personId === id);
  const addSpeaker = (m: { id: string; name: string }) => {
    set((d) => ({ people: d.people.some((p) => p.memberId === m.id) ? d.people : [...d.people, { memberId: m.id, name: m.name, role: "speaker" as const }] }));
    void loadCard(m.id);
  };
  /** Judged on the dates being typed, as the save will judge them. */
  const upcoming = !eventEndedLocal(draft);
  /**
   * A guest speaker's email error, if the row has one to show. A refused Save's
   * error first; then, on an upcoming event, an older speaker saved without an
   * email shows the required-field error AT ONCE, with nothing pressed (there
   * are no guest speakers without one on an upcoming event). A row being typed
   * waits for Save, as every other field here does.
   */
  const olderWithoutEmail = (s: EventSpeaker): boolean => speakerLacksEmail(s) && savedSpeakers.some((b) => b.name === s.name && speakerLacksEmail(b));
  const speakerError = (s: EventSpeaker, i: number): string | undefined =>
    speakerErrors?.get(i) ?? (upcoming && olderWithoutEmail(s) ? speakerEmailMissing(s.name) : undefined);

  /* THE ORDER IS THE ORDER THE OFFICE ASKS THE QUESTIONS: what is it, when is
     it, where and how, and only then the words that sell it and the filing.

     🛑 THE RECORD GETS THE SAME ORDER, because it is the same component and
     that is the point of it being one (see NewEvent.tsx). A second order for
     the record would be a second form in everything but name. */
  return (
    <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
      {lookupErrors.length > 0 && (
        <div className="sm:col-span-2">
          {lookupErrors.map((m) => (
            <LoadError key={m} message={m} className="text-ui-xs text-danger" />
          ))}
        </div>
      )}
      <Labelled label="Title" wide required={creating}>
        <input className={inputCls} aria-label="Title" aria-required={creating || undefined} value={draft.title} onChange={(ev) => set({ title: ev.target.value })} />
      </Labelled>

      {/* 🛑 STARTS AND ENDS ARE ONE FACT, SO THEY GET THEIR OWN ROW. Poured into
          the page's two-column flow the two halves of "when" land on different
          rows in different columns. As with the where-block below, the block
          spans both columns and lays its own fields out, so they are always
          the pair beside each other.

          🛑 AND IT IS SECOND, DIRECTLY UNDER THE TITLE: these two are the only
          fields the API cannot create an event without. */}
      <div className="grid grid-cols-1 gap-5 sm:col-span-2 sm:grid-cols-2">
        <Labelled label="Starts" required={creating}>
          <input
            type="datetime-local"
            className={inputCls}
            aria-label="Starts"
            aria-required={creating || undefined}
            value={draft.startsAtLocal}
            onChange={(ev) => set({ startsAtLocal: ev.target.value })}
          />
        </Labelled>
        <Labelled label="Ends">
          <input type="datetime-local" className={inputCls} aria-label="Ends" value={draft.endsAtLocal} onChange={(ev) => set({ endsAtLocal: ev.target.value })} />
        </Labelled>
      </div>

      {/* FORMAT AND CATEGORY SHARE A ROW. Format is a radio stack with two
          checkboxes under it and Category is one select, so side by side they
          fill a row that Format alone would leave half empty. */}
      <div>
        {/* A LABEL: it names one field (`draft.format`) whose control happens to
            be three radios. Same call as ArticleDetail's `<legend className={lbl}>
            Access</legend>` over its radio group. */}
        <span className={lbl}>Format</span>
        <div className="mt-1.5 flex flex-col gap-1.5">
          {[
            ["in_person", "In person"],
            ["online", "Online"],
            ["hybrid", "In person & online"],
          ].map(([v, l]) => (
            <label key={v} className="flex items-center gap-2 text-ui-sm">
              <input type="radio" name="format" checked={draft.format === v} onChange={() => set({ format: v })} />
              {l}
            </label>
          ))}
        </div>
        {/* THE PROMISE, not the artefact. This is what the public page says
            BEFORE the event; the recordings themselves, and who may watch each
            one, are the Recordings section. The two can't contradict each other
            because the promise stops being shown the moment the event is past. */}
        <label className="mt-3 flex items-center gap-2 text-ui-sm">
          <input type="checkbox" checked={draft.recordingAvailable} onChange={(ev) => set({ recordingAvailable: ev.target.checked })} />
          This event will be recorded
        </label>
      </div>

      {/* CATEGORY TAKES THE RIGHT-HAND CELL, beside Format. The hosts are
          their own section further down, beside the speakers (see there). */}
      <div className="flex flex-col gap-5">
      <Labelled label="Category">
        {/* A Conference organiser's event is a conference and stays one: the
            service refuses any other category, so there is nothing to choose. */}
        {categoryFixed ? (
          <p className="py-1.5 text-ui-sm text-foreground">{categoryLabelOrKey(draft.category)}</p>
        ) : (
          <select className={inputCls} aria-label="Category" value={draft.category} onChange={(ev) => set({ category: ev.target.value })}>
            <option value="">Uncategorised</option>
            {Object.entries(CATEGORY_LABEL).map(([slug, label]) => (
              <option key={slug} value={slug}>
                {label}
              </option>
            ))}
            {/* A key outside the list still shows, or editing anything else on
                the event would silently re-file it. */}
            {draft.category && !isEventCategory(draft.category) && <option value={draft.category}>{draft.category}</option>}
          </select>
        )}
      </Labelled>

      </div>

      {/* WHERE IT HAPPENS — its OWN full-width row, not three fields poured into
          the two-column grid. Venue and platform are two independent questions
          (a hybrid event has both), and fields poured into the grid take
          whatever cell comes next, so they hop columns as the format changes.
          So the block spans both columns and lays its own fields out: venue
          always first, platform and link always beside each other, and a field
          that does not apply leaves a gap rather than pulling the next one into
          its place. */}
      <div className="grid grid-cols-1 gap-5 sm:col-span-2 sm:grid-cols-2">
        {(draft.format === "in_person" || draft.format === "hybrid") && (
          <div className="sm:col-span-2">
            <VenueManager venues={venues} setVenues={setVenues} value={draft.venueId} onChange={(venueId) => set({ venueId })} />
          </div>
        )}

        {(draft.format === "online" || draft.format === "hybrid") && (
          <>
            <Labelled label="Online platform">
              <select className={inputCls} aria-label="Online platform" value={draft.onlinePlatform ?? "zoom"} onChange={(ev) => set({ onlinePlatform: ev.target.value })}>
                {ONLINE_PLATFORMS.map((pf) => (
                  <option key={pf} value={pf}>
                    {ONLINE_PLATFORM_LABEL[pf]}
                  </option>
                ))}
              </select>
            </Labelled>

            {/* Harbour makes the Zoom meeting itself and registers each attendee
                for their own join link, so there is nothing to paste and the box
                is not shown. Every other platform — and Zoom when this
                installation has no credentials — needs it. */}
            {needsJoinUrl((draft.onlinePlatform ?? "zoom") as OnlinePlatform, draft.zoomLive) ? (
              <Labelled label="Online meeting link">
                <input className={inputCls} aria-label="Online meeting link" type="url" placeholder="https://…" value={draft.joinUrl ?? ""} onChange={(ev) => set({ joinUrl: ev.target.value || null })} />
              </Labelled>
            ) : (
              <Labelled label="Online meeting link">
                <p className="text-ui-sm text-foreground-subtle">
                  {draft.zoomMeetingId ? "Zoom meeting ready" : "Created on publish"}
                </p>
              </Labelled>
            )}
          </>
        )}
      </div>

      {/* ── Everything below here belongs to an event that EXISTS ──────────────
          The record draws all of it. The create page does not, because none of
          it is needed to make a draft. See the `creating` prop. */}

      {!creating && (
      <>
      {/* 🛑 RICH TEXT, AND ONLY TEXT (§149). Seven marks: bold, italic, heading,
          subheading, bulleted list, numbered list, link. No image insertion and
          no block library — pictures, speakers, links and attachments are
          structured fields on this record and stay that way, because the
          platform reuses those and cannot read prose. The toolbar row IS the
          specification: anything not on it is not permitted here. */}
      <Labelled label="Description" wide>
        <Suspense fallback={<div className={`${inputCls} min-h-[10.5rem] text-foreground-subtle`}>Loading the editor…</div>}>
          <RichTextBasic html={draft.description} onChange={(description) => set({ description })} label="Description" />
        </Suspense>
      </Labelled>

      {/* A LABEL, not a section head: it names one control (the picker below
          it) and one value on the record. Outside `Labelled` only because the
          picker needs its own max-width wrapper. */}
      <div className="sm:col-span-2">
        <span className="kicker block">Promotional image</span>
        <div className="mt-1.5 max-w-[560px]">
          <PicturePicker images={images} value={draft.imageId} onChange={(imageId) => set({ imageId })} onImageChanged={onImageChanged} previewClass="h-24 w-40" />
        </div>
      </div>

      {/* `event-speakers`: where `?edit=speakers` lands (EventDetail). */}
      <div id="event-speakers" className="sm:col-span-2">
        <span className="kicker block">Speakers</span>
        {/* 🛑 CHOSEN AND EDITED IN ONE PLACE (28 Nov 2026), BY ONE SEARCH. Each
            person picked is a card here at once, with their name for this
            event, photo and paragraph; the bin on the card takes them off.
            Picked from their record, so the event names the person and their
            record names the event; somebody new is added from the same box.
            Below them, the guest rows (name, email, headshot): older events',
            and a new one whose address was erased or is on a deleted record. */}
        <div className="mt-1.5 flex flex-col gap-3">
          {draft.people.map((p) => (
            <PersonCard
              eventId={draft.id}
              key={p.memberId}
              onRecord={savedPeople.includes(p.memberId)}
              card={cardFor(p.memberId, p.name)}
              onChange={setCard}
              removeLabel={`Remove ${p.name || "this member"}`}
              onRemove={() => set((d) => ({ people: d.people.filter((x) => x.memberId !== p.memberId) }))}
            />
          ))}
        {draft.speakers.length > 0 && (
            <div className="flex flex-col gap-3">
              {draft.speakers.map((s, i) => (
                <div key={i} className="rounded border border-border p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex w-full flex-wrap items-center gap-2">
                      <input
                        ref={(el) => {
                          guestRows.current[i] = el;
                        }}
                        aria-label="Speaker name"
                        className={`${inputRowCls} max-w-[360px] text-ui-sm`}
                        value={s.name}
                        placeholder="Dr Ada Nkemelu"
                        onChange={(ev) => setSpeaker(i, { name: ev.target.value })}
                      />
                      {/* 🛑 REQUIRED ON EVERY GUEST OF AN UPCOMING EVENT, older
                          ones included, and never shown publicly
                          (lib/event-speakers.ts). Only on a past event does an
                          older speaker without one keep the "No email" flag and
                          save as it is. */}
                      <input
                        type="email"
                        aria-label="Speaker email"
                        aria-required="true"
                        aria-invalid={speakerError(s, i) ? true : undefined}
                        className={`${inputRowCls} max-w-[300px] text-ui-sm`}
                        value={s.email ?? ""}
                        placeholder="ada.nkemelu@example.org"
                        onChange={(ev) => setSpeaker(i, { email: ev.target.value })}
                      />
                      {!speakerError(s, i) && !upcoming && olderWithoutEmail(s) && (
                        <span className="tag">
                          No email
                        </span>
                      )}
                      {speakerError(s, i) && <span className="basis-full text-ui-xs text-danger">{speakerError(s, i)}</span>}
                    </div>
                    <RemoveButton label={`Remove ${s.name || "speaker"}`} onClick={() => set((d) => ({ speakers: d.speakers.filter((_, j) => j !== i) }))} className="-mr-2 -mt-2 pointer-fine:-mr-1 pointer-fine:-mt-1" />
                  </div>
                  {/* Headshot beside the words it belongs to, the way the event
                      page shows them — so the pairing is visible while it is being
                      made, not discovered on the public page. 320px: the picture
                      column also holds the description box, and narrower wraps
                      its label over an input too narrow to read a sentence in. */}
                  <div className="mt-3 grid gap-4 sm:grid-cols-[320px_1fr]">
                    <GuestPhotoChoice
                      name={s.name}
                      seed={`guest-${i}`}
                      image={images.find((im) => im.id === s.imageId)}
                      onUploaded={(im) => {
                        onImageChanged(im);
                        setSpeaker(i, { imageId: im.id });
                      }}
                      onClear={() => setSpeaker(i, { imageId: null })}
                    />
                    <textarea
                      aria-label={`About ${s.name || "this speaker"}`}
                      className={`${inputCls} min-h-[120px] px-2 py-1.5 text-ui-sm`}
                      value={s.bio}
                      placeholder="About this speaker"
                      onChange={(ev) => setSpeaker(i, { bio: ev.target.value })}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className={adderBoxCls}>
            <PersonPicker
              exclude={(m) => speaks(m.id)}
              onPick={addSpeaker}
              onCreate={(typed) => setNewSpeaker(typed)}
              createLabel={(typed) => `Add ${typed} as a new speaker`}
              clearOnPick
              ariaLabel="Add a speaker"
              placeholder="+ Add a speaker"
              inputClassName={pickerInputCls}
            />
          </div>
          {newSpeaker !== null && (
            <NewSpeakerDialog
              eventId={draft.id}
              typed={newSpeaker}
              isSpeaker={(m) => speaks(m.id)}
              onClose={() => setNewSpeaker(null)}
              onPerson={(m) => {
                addSpeaker(m);
                setNewSpeaker(null);
              }}
              onGuest={(g) => {
                const at = draft.speakers.findIndex((s) => (s.email ?? "").trim().toLowerCase() === g.email.toLowerCase());
                if (at >= 0) setPointAt(at);
                else set((d) => ({ speakers: [...d.speakers, { name: g.name, email: g.email, bio: "", imageId: null }] }));
                setNewSpeaker(null);
              }}
            />
          )}
        </div>
      </div>
      </>
      )}

      {/* THE HOSTS, the same way: chosen and edited here. Every one of them is
          who the event page's enquiry form reaches. A host who also speaks is
          edited in Speakers (one person, one card), so here they are a line.
          On the create page there are no cards yet: the event does not exist
          to bill anybody. Placed after Speakers because the event page lists
          them in that order, under the description. */}
      <div className="sm:col-span-2">
        <span className="kicker block">Hosts</span>
        <div className="mt-1.5 flex flex-col gap-3">
          {draft.organisers.map((o) => {
            const remove = () => set((d) => ({ organisers: d.organisers.filter((x) => x.id !== o.id) }));
            const label = `Remove ${o.name || "this member"} as host`;
            const speaks = draft.people.some((p) => p.memberId === o.id);
            const guest = draft.speakers.some((sp) => sp.personId === o.id);
            if (creating || speaks || guest) {
              const c = cardFor(o.id, o.name);
              return (
                <PersonRow
                  key={o.id}
                  name={o.name}
                  note={speaks ? "Also speaking" : guest ? "Guest speaker" : ""}
                  removeLabel={label}
                  onRemove={remove}
                  face={<Face photoUrl={shownPhoto(c)} initials={c.initials} seed={o.id} className="h-8 w-8 text-ui-xs" />}
                />
              );
            }
            return <PersonCard key={o.id} eventId={draft.id} onRecord={savedPeople.includes(o.id)} card={cardFor(o.id, o.name)} onChange={setCard} removeLabel={label} onRemove={remove} />;
          })}
          <div className={adderBoxCls}>
            <PersonPicker
              exclude={(m) => draft.organisers.some((o) => o.id === m.id)}
              onPick={(m) => {
                set((d) => ({ organisers: [...d.organisers, m] }));
                void loadCard(m.id);
              }}
              clearOnPick
              ariaLabel="Add a host"
              placeholder="+ Add a host"
              inputClassName={pickerInputCls}
            />
          </div>
          {/* The enquiry form reaches the hosts, so it is set beside them. */}
          <label className="flex min-h-11 items-center gap-2 text-ui-sm pointer-fine:min-h-0">
            <input type="checkbox" checked={draft.contactFormEnabled} onChange={(ev) => set({ contactFormEnabled: ev.target.checked })} />
            Show a “Contact the host” form on the event page
          </label>
        </div>
      </div>

      {!creating && (
      <>
      <div className="sm:col-span-2">
        <span className="kicker block">Links</span>
        {draft.links.length > 0 && (
          <div className="mt-1.5 overflow-hidden rounded border border-border">
            <div className="col-head grid grid-cols-[1fr_1.4fr_auto] gap-3 border-b border-border bg-recessed px-3 py-2">
              <span>Text</span>
              <span>URL</span>
              <span />
            </div>
            {draft.links.map((l, i) => (
              <div key={i} className="grid grid-cols-[1fr_1.4fr_auto] items-center gap-3 border-b border-border px-3 py-2 last:border-0">
                {/* Named, not just placeholdered: the column headings above are
                    the only thing labelling these boxes on screen, and "https://…"
                    is the placeholder on the online meeting link too, so a
                    placeholder alone is ambiguous. */}
                <input aria-label="Link text" className={`${inputRowCls} text-ui-sm`} value={l.text} placeholder="Motion form" onChange={(ev) => setLink(i, { text: ev.target.value })} />
                <input aria-label="Link URL" className={`${inputRowCls} text-ui-sm`} type="url" value={l.url} placeholder="https://…" onChange={(ev) => setLink(i, { url: ev.target.value })} />
                <RemoveButton label="Remove link" onClick={() => set((d) => ({ links: d.links.filter((_, j) => j !== i) }))} />
              </div>
            ))}
          </div>
        )}
        {draft.links.length < 10 && (
          <button type="button" className={`${adderBtnCls} mt-2`} onClick={() => set((d) => ({ links: [...d.links, { text: "", url: "" }] }))}>
            + Add link
          </button>
        )}
      </div>

      {/* 🛑 NO ATTACHMENTS WHILE THE EVENT IS BEING CREATED, and the absence is
          the design rather than an oversight. On the record an upload PERSISTS
          THE MOMENT IT LANDS — that is what stops closing the region orphaning
          a stored file — and persisting needs an event id to hang the object
          off. During creation the row does not exist, so the choice would be
          between a file with no owner and a queue of bytes held in the browser
          until Create succeeds. Attachments are a record-tab job, thirty
          seconds later, on an event that exists. */}
      {onAttachmentUpload && (
      <div className="sm:col-span-2">
        <span className="kicker block">Attachments</span>
        {draft.attachments.length > 0 && (
          <ul className="mt-1.5 divide-y divide-border overflow-hidden rounded border border-border">
            {draft.attachments.map((a: EventAttachment) => (
              <li key={a.key} className="flex items-center gap-3 px-3 py-2 text-ui-sm">
                <span>{a.name}</span>
                <span className="text-ui-xs text-foreground-subtle">{Math.max(1, Math.round(a.size / 1024))} KB</span>
                <RemoveButton label={`Remove ${a.name}`} onClick={() => onAttachmentRemove?.(a.key)} className="ml-auto" />
              </li>
            ))}
          </ul>
        )}
        {draft.attachments.length < 10 && (
          <div data-file-drop ref={fileDropRef} className="file-drop mt-2 p-2.5">
            <label className={`${adderBtnCls} inline-flex cursor-pointer`}>
              {uploading ? "Uploading…" : "+ Add attachment"}
              <input
                type="file"
                className="hidden"
                accept=".pdf,.doc,.docx,.jpg,.jpeg,.png,.webp"
                disabled={uploading}
                onChange={(ev) => {
                  const f = ev.target.files?.[0];
                  ev.target.value = ""; // allow re-selecting the same file
                  if (f) onAttachmentUpload(f);
                }}
              />
            </label>
          </div>
        )}
        {attachError && <p className="mt-1.5 text-ui-xs text-bad">{attachError}</p>}
      </div>
      )}

      {/* THE CPD PAIR SHARES A ROW. They are one question — is this CPD, and for
          how long — and left to the two-column flow they would land on
          different rows. */}
      <div className="grid grid-cols-1 gap-5 sm:col-span-2 sm:grid-cols-2">
        <Labelled label="CPD category">
          <select className={inputCls} aria-label="CPD category" value={draft.cpdActivityType ?? ""} onChange={(ev) => set(cpdCategoryPatch(ev.target.value))}>
            <option value="">Not CPD-applicable</option>
            {CPD_TYPE_OPTIONS.map((o) => (
              <option key={o.type} value={o.type}>
                {o.label}
              </option>
            ))}
          </select>
        </Labelled>

        {showsCpdHours(draft.cpdActivityType) && (
        <Labelled label="CPD hours">
          <input
            type="number"
            min={0}
            step={0.5}
            className={inputCls}
            aria-label="CPD hours"
            value={draft.cpdHours ?? ""}
            placeholder="—"
            onChange={(ev) => set({ cpdHours: ev.target.value === "" ? null : Number(ev.target.value) })}
          />
        </Labelled>
        )}
      </div>
      </>
      )}

      {footer && (
        <div className="sm:col-span-2">
          {footer}
          {footerError && (
            <p role="alert" className="mt-2 text-ui-xs text-danger">
              {footerError}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

