import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";

import { eventEndedLocal, speakerEmailErrors } from "../lib/event-speakers";

import type { AdminEventFull, Me } from "./data";
import { conferencesOnly } from "../lib/capabilities";
import { CONFERENCE_CATEGORY } from "../lib/event-comp";
import { DEFAULT_EVENT_TICKET_TIERS } from "../lib/event-tiers";
import { DetailsFields } from "./event/DetailsTab";
import { useEventLookups } from "./event/lookups";
import { TicketFields } from "./event/TicketsTab";
import { focusRefusedPrice, PRICE_MISSING, refuseMissingPrices } from "./event/TicketTierRows";
import { LoadError, loadJson, loadMessage } from "./useLoad";
import { cpdHoursToSave } from "../lib/event-cpd";

// ADD AN EVENT — ONE PAGE, TOP TO BOTTOM.
//
// 🛑 IT CANNOT HAVE TABS. Like Add a person, it is one vertical process, top
// to bottom, and becomes tabs only once the record exists. Setup needs
// details and tickets on ONE page; it cannot be top-to-bottom AND
// left-to-right.
//
// The record (four tabs with one Edit each) is a good shape for changing an
// event that exists and the wrong shape for making one: no order, nothing
// marked required, four separate Saves, and the last act in a menu.
//
// 🛑 THE FIELDS ARE THE RECORD'S OWN, NOT COPIES. `DetailsFields` and
// `TicketFields` are the same components the record's Details and Ticket
// types tabs render, because a second copy of twenty fields drifts. Adding a
// field here is not possible: you add it to the shared component and it
// appears in both.
//
// 🛑 ONE CREATE, AND NOTHING SAVES BEFORE IT. No region Save, because there is
// no row to save into — `POST /api/events` takes the whole page in one
// request. Back out and nothing was made.
//
// 🛑 BORN A DRAFT. Publishing stays the record's Status… act, where a dialog
// says what going on the site means. This page has no Publish and the API will
// not accept one.
//
// WHAT IS DELIBERATELY NOT HERE:
// - **Attendees.** Nobody can have booked a place on an event that does not
//   exist yet.
// - **Emails.** Reminders are seeded automatically on the real start date, and
//   the only other thing on that tab writes to people who have booked. Both are
//   record jobs, on a record that exists.
// - **Attachments.** They persist the instant they upload, which needs an id.
//   The reasoning is at the attachments block in DetailsFields.
// - **The description, the promotional image, speakers, links and the CPD
//   pair.** None of them is needed to make a DRAFT, and they would stand
//   between the two fields that ARE required. They are on the record's Details
//   tab thirty seconds later, and this page is one `creating` prop rather than
//   a second copy of the form.

/** A brand-new event, with the database's own column defaults (`bookingOpen`
 *  and `donationsEnabled` on; `format` online) — so what the office sees
 *  before typing is what an event actually starts as. */
function blankEvent(zoomLive: boolean): AdminEventFull {
  return {
    // No id or slug until the server mints them: the slug is derived from the
    // title and made unique there, and nothing on this page reads either.
    id: "",
    slug: "",
    title: "",
    category: "",
    description: "",
    startsAtLocal: "",
    endsAtLocal: "",
    format: "online",
    location: "",
    recordingAvailable: false,
    memberOnly: false,
    bookingOpen: true,
    capacity: null,
    // Headline prices are derived from the tiers, server-side. There is no
    // control for them on either form and there must not be one here.
    publicPricePennies: null,
    memberPricePennies: null,
    venueId: null,
    joinUrl: null,
    contactFormEnabled: false,
    donationsEnabled: true,
    refundPolicy: "none",
    catered: false,
    asksDietary: false,
    zoomLive,
    zoomMeetingId: null,
    zoomLinkHolders: 0,
    recordingBuyers: 0,
    onlinePlatform: null,
    organisers: [],
    cpdHours: null,
    cpdActivityType: null,
    published: false,
    cancelled: false,
    cancellationReason: null,
    status: "Upcoming",
    // 🛑 THE TIERS ARE SEEDED INTO THE DRAFT, NOT WRITTEN AFTER THE CREATE.
    // They arrive as ORDINARY ROWS in the table below — the office sees them
    // before the event exists, edits the prices, and deletes any it does not
    // want with the × each row already carries. A post-create write would put
    // them somewhere nobody had agreed to, on a screen that had already been left.
    //
    // A free event costs three clicks, and that is the honest price: an event
    // with NO tiers is not bookable at all (`bookEvent` → booking_closed), so a
    // free event is never the empty table — it is "+ Add ticket type", a typed label
    // and Free.
    tiers: DEFAULT_EVENT_TICKET_TIERS.map((t) => ({ ...t })),
    links: [],
    attachments: [],
    imageId: null,
    speakers: [],
    people: [],
    personCards: [],
    proposalsFormId: null,
    proposalsCloseOn: null,
  };
}

export function NewEvent({ me }: { me: Me }) {
  const navigate = useNavigate();
  // A Conference organiser adds conferences; the service files theirs under
  // Conference whatever is sent, and this shows them that before they start.
  const conferenceOnly = conferencesOnly(me.roles);
  const { venues, setVenues, images, errors: lookupErrors, rememberImage } = useEventLookups();
  const [draft, setDraft] = useState<AdminEventFull | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLDivElement>(null);

  // The installation fact the fields STATE (see /api/events/form-defaults).
  // The page waits for it rather than drawing with a guess: "Harbour creates
  // the Zoom meeting" is either true or a promise nobody keeps.
  //
  // 🛑 A NON-2xx IS A FAILURE HERE, NOT A SET OF DEFAULTS. A fallback object
  // walking straight into `blankEvent` would draw a normal, usable create form
  // with "Harbour creates the Zoom meeting" off. Every non-2xx reaches the
  // message.
  useEffect(() => {
    loadJson<{ zoomLive?: boolean }>("the event form", "/api/events/form-defaults")
      .then((d) => {
        const blank = blankEvent(d.zoomLive ?? false);
        setDraft(conferenceOnly ? { ...blank, category: CONFERENCE_CATEGORY } : blank);
      })
      .catch((e: unknown) => setError(`${loadMessage(e)} Reload the page.`));
  }, [conferenceOnly]);

  /** Put the cursor in the field that is stopping the create. Found by the
   *  accessible name rather than a ref, because the input belongs to the shared
   *  component and threading two refs through it for one error message would
   *  make the record carry them too. */
  const focusField = (label: string) => {
    const el = formRef.current?.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    el?.focus();
  };

  const create = async () => {
    if (!draft || busy) return;
    // The only two the database cannot do without: `title` and `starts_at` are
    // its only NOT NULL columns with no default. Everything else is optional and
    // says so by carrying no mark.
    if (!draft.title.trim()) {
      setError("An event needs a title.");
      focusField("Title");
      return;
    }
    if (!draft.startsAtLocal) {
      setError("An event needs a date and time to start.");
      focusField("Starts");
      return;
    }
    // Every guest speaker on a new event is being added, so each needs an
    // email whatever its dates (lib/event-speakers.ts).
    const speakerProblem = [...speakerEmailErrors(draft.speakers, [], { ended: eventEndedLocal(draft) }).values()][0];
    if (speakerProblem) {
      setError(speakerProblem);
      focusField("Speaker email");
      return;
    }
    // A ticket type with Free unticked and no price: marked under its £ box.
    if (refuseMissingPrices(draft.tiers)) {
      setDraft((d) => (d ? { ...d, tiers: refuseMissingPrices(d.tiers) ?? d.tiers } : d));
      setError(PRICE_MISSING);
      focusRefusedPrice();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The same field lists the record's two region saves send, minus the
        // attachments this page does not collect. `published` is not among them
        // and the API would refuse it.
        body: JSON.stringify({
          title: draft.title,
          description: draft.description,
          category: draft.category,
          startsAtLocal: draft.startsAtLocal,
          endsAtLocal: draft.endsAtLocal,
          format: draft.format,
          venueId: draft.venueId,
          recordingAvailable: draft.recordingAvailable,
          joinUrl: draft.joinUrl,
          onlinePlatform: draft.onlinePlatform,
          contactFormEnabled: draft.contactFormEnabled,
          organisers: draft.organisers,
          cpdHours: cpdHoursToSave(draft),
          cpdActivityType: draft.cpdActivityType,
          imageId: draft.imageId,
          links: draft.links.filter((l) => l.text.trim() && l.url.trim()),
          speakers: draft.speakers.filter((s) => s.name.trim()),
          people: draft.people,
          bookingOpen: draft.bookingOpen,
          capacity: draft.capacity,
          donationsEnabled: draft.donationsEnabled,
          catered: draft.catered,
          asksDietary: draft.catered && draft.asksDietary,
          tiers: draft.tiers.map((t) => ({ label: t.label, pricePennies: t.pricePennies, audience: t.audience, eligibility: t.eligibility, concession: t.concession, studentMembersOnly: t.studentMembersOnly === true, maxPlaces: t.maxPlaces ?? null, saleEndsOn: t.saleEndsOn ?? null, saleEndsWeeksBefore: t.saleEndsWeeksBefore ?? null })),
        }),
      });
      const d: { id?: string; error?: string } = await r.json();
      if (!r.ok || !d.id) throw new Error(d.error ?? `HTTP ${r.status}`);
      // Straight onto the record, which owns the event from here: the remaining
      // tabs, the attachments, and Publish.
      navigate(`/events/${d.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn’t create this event.");
      setBusy(false);
    }
  };

  return (
    <div className="flex-1">
      <div className="border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle">
        <span className="mono">
          Events /{" "}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/events")}>
            ← back
          </button>{" "}
          / <span className="text-foreground">Add an event</span>
        </span>
      </div>

      <section className="border-b border-border px-7 py-6">
        <h1 className="font-serif text-ui-page font-semibold leading-tight">Add an event</h1>
      </section>

      {draft === null ? (
        error ? (
          <div className="px-7 py-6">
            <LoadError message={error} className="text-ui text-danger" />
          </div>
        ) : (
          <div className="px-7 py-6 text-ui text-foreground-subtle">Loading…</div>
        )
      ) : (
        <div ref={formRef}>
          {/* TWO SECTIONS, IN THE ORDER THE QUESTIONS GET ASKED — the record's
              first two tabs, Details and Ticket types. Attendees and Emails
              are the tabs that only mean something afterwards, and they are
              not here. */}
          <section className="border-b border-border px-7 py-7">
            <h2 className="mb-5 font-serif text-ui-section font-semibold">Details</h2>
            <DetailsFields
              draft={draft}
              setDraft={setDraft}
              venues={venues}
              setVenues={setVenues}
              images={images}
              lookupErrors={lookupErrors}
              onImageChanged={rememberImage}
              creating
              categoryFixed={conferenceOnly}
            />
          </section>

          <section className="border-b border-border px-7 py-7">
            <h2 className="mb-5 font-serif text-ui-section font-semibold">Ticket types</h2>
            <TicketFields draft={draft} setDraft={setDraft} />
          </section>

          <section className="px-7 py-7">
            {error && (
              <p role="alert" className="mb-4 text-ui-sm text-danger">
                {error}
              </p>
            )}
            {/* ONE act, and the way out beside it. It creates a DRAFT — the word
                is on the button so nothing about the next screen's "Draft" chip
                is a surprise, and so that pressing it never feels like putting
                the event on the site. */}
            <div className="flex items-center gap-3">
              <button type="button" className="btn btn-primary px-4 py-2 text-ui-sm" disabled={busy} onClick={() => void create()}>
                {busy ? "Creating…" : "Create draft event"}
              </button>
              <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => navigate("/events")}>
                Cancel
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
