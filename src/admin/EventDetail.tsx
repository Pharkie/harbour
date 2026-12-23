import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";

import { type AdminEventFull, type EventAttachment, type EventSpeaker, type Me } from "./data";
import { conferencesOnly, holdsRole } from "../lib/capabilities";
import { StateBand } from "../components/ActionRequired";
import type { EventMoney } from "../lib/event-money";
import { countOf, fullDate } from "../lib/format";
import { ONLINE_PLATFORM_LABEL, type OnlinePlatform } from "../lib/event-platforms";
import type { BasemapStyles } from "../lib/basemap";
import { HarbourTabs, type TabItem } from "./HarbourTabs";
import { MRTabChooser } from "./record/MRTabChooser";
import { FilingMenu, type FilingItem } from "./record/FilingMenu";
import {
  GlancePanel,
  RAIL_CLASS,
  RAIL_REST_CLASS,
  RAIL_REST_PLACE,
  RAIL_TOP_PLACE,
  RECORD_COL_CLASS,
  RECORD_COL_PLACE,
  RECORD_GRID,
  RecRegion,
  railDestinationClass,
  railYieldClass,
  useRecordNarrow,
} from "./record/parts";
import { AttendeesPanel } from "./EventAttendees";
import { EventWaitingList } from "./EventWaitingList";
import { EventMessageAttendees } from "./EventMessageAttendees";
import { EventReminders } from "./EventReminders";
import { Dialog } from "./Dialog";
import { useSaveFlash } from "./SaveButton";
import { categoryLabelOrKey, DetailsTab } from "./event/DetailsTab";
import { useEventLookups } from "./event/lookups";
import { MoneyBlock } from "./event/MoneyBlock";
import { TicketsTab } from "./event/TicketsTab";
import { focusRefusedPrice, PRICE_MISSING, priceRefusalStands, refuseMissingPrices } from "./event/TicketTierRows";
import { FeedbackTab } from "./event/FeedbackTab";
import { ProposalsTab } from "./event/ProposalsTab";
import { ConferenceCalls } from "./event/ConferenceCalls";
import { CONFERENCE_CATEGORY } from "../lib/event-comp";
import { placesLine } from "../lib/event-capacity";
import { onSaleLabel } from "../lib/event-on-sale";
import { eventEndedLocal, speakerEmailErrors } from "../lib/event-speakers";
import { cpdHoursToSave } from "../lib/event-cpd";
import { programmeReachable, type EventNoteAudience } from "../lib/event-notes";
import { inputCls } from "./field-styles";

// THE EVENT RECORD — four tabs, a rail, and one Edit per region (§101).
//
// It takes the member record's THINKING, not its drawing: the three-level rank
// (§43), four tabs in the record column, a clamped rail that does not change
// with the tab, and one Edit per region in the region head.
//
// 🛑 THERE IS NO "SAVE EVENT". Each region saves ITS OWN fields and nothing
// else, so a stray keystroke on Ticket types cannot be committed by a button at
// the bottom of Details. Several panels on this record save themselves the
// moment you act (reminders, recordings, messages, attendance).
//
// 🛑 AND THERE IS NO ACTIONS GROUP IN THE RAIL (§147). Each act sits on the
// thing it acts on: Add a recording on the Recording field, Export on the
// attendee list, and Duplicate and the acts that change a chip on the identity
// row in the Status… menu beside those chips. The rail is two blocks.

/** The four tabs, in the order the questions get asked (§101, named by §108).
 *
 *  Details is first because it is what the record IS; Ticket types second
 *  because "can anyone buy a place yet" is the second question; Attendees third
 *  because it only has content once tickets do; Emails last because it is what
 *  those people have been told.
 *
 *  🛑 THE NAMES ARE SETTLED (§108). "Ticket types", not "Booking" or "Tickets":
 *  the tab sets the kinds of ticket and their prices, and the tickets people
 *  have bought are on Attendees. "Emails", not "Messages", which reads as an
 *  inbox and leaves open whether it means to or from attendees. And no
 *  "Settings": it is the one tab name that invites everything unclassifiable
 *  to be dumped in it. */
const TABS: TabItem[] = [
  { key: "details", label: "Details", panelId: "tabpanel-details" },
  { key: "tickets", label: "Ticket types", panelId: "tabpanel-tickets" },
  { key: "attendees", label: "Attendees", panelId: "tabpanel-attendees" },
  { key: "emails", label: "Emails", panelId: "tabpanel-emails" },
];

/** The phone's chooser adds Money to the tabs (§147). Money is a
 *  destination here because the rail it lives in does not exist on a phone. */
const MONEY_TAB: TabItem = { key: "money", label: "Money", panelId: "tabpanel-money" };

/** A fifth tab on an event that takes proposals: the conference, and any event
 *  already carrying a call's form (docs/conference-proposals.md). Last, because
 *  it is about people offering something TO the event, which comes after
 *  everything about the event itself. */
const PROPOSALS_TAB: TabItem = { key: "proposals", label: "Proposals", panelId: "tabpanel-proposals" };

/** Every event's feedback (services/event-feedback.ts): what the people who came
 *  said afterwards. Last, after Proposals, because it is the last thing that
 *  happens to an event. */
const FEEDBACK_TAB: TabItem = { key: "feedback", label: "Feedback", panelId: "tabpanel-feedback" };
const takesProposals = (e: AdminEventFull): boolean => e.category === CONFERENCE_CATEGORY || e.proposalsFormId !== null;

export function EventDetail({ basemap, me }: { basemap?: BasemapStyles; me: Me }) {
  const { id = "" } = useParams();
  const navigate = useNavigate();
  // "refused": the service said 403, which for a Conference organiser is any
  // event that is not a conference (services/event-access.ts).
  const [event, setEvent] = useState<AdminEventFull | null | "missing" | "refused">(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const { saved, flash } = useSaveFlash();
  const [saveError, setSaveError] = useState<string | null>(null);
  /** A guest speaker's missing or wrong email, by row, after a Save that the
   *  form refused (lib/event-speakers.ts, the rule the service applies too),
   *  with the rows as they were when it was refused. See `speakerErrors`. */
  const [speakerRefusal, setSpeakerRefusal] = useState<{ errors: Map<number, string>; speakers: EventSpeaker[] } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);

  // Venues and pictures belong to no particular event, so they are fetched
  // by the hook the create page shares (event/lookups.ts).
  const { venues, setVenues, images, errors: lookupErrors, rememberImage } = useEventLookups();
  const [money, setMoney] = useState<EventMoney | null>(null);
  const [moneyError, setMoneyError] = useState<string | null>(null);

  /** 🛑 ONE DRAFT PER REGION, AND THE FORM EDITS THE DRAFT, NEVER THE RECORD.
   *  The read view states `event` as fact, so fields bound to it would leave
   *  unsaved values on screen after Cancel, and a refresh would tell a different
   *  story. Entering an edit snapshots the record; Save sends only that region's
   *  fields; Cancel discards. Straight from the member record. */
  const [detailsDraft, setDetailsDraft] = useState<AdminEventFull | null>(null);
  const [ticketsDraft, setTicketsDraft] = useState<AdminEventFull | null>(null);

  /**
   * 🛑 CLOSING A REGION MUST NOT EAT WHAT YOU TYPED. The region-head button says
   * Cancel, a word that cannot be read as a commit, and when the draft differs
   * from the record it ASKS before discarding (the dialog at the foot), so
   * nothing is lost without a sentence saying it is about to be.
   */
  const [discardOpen, setDiscardOpen] = useState<null | "details" | "tickets">(null);
  // Asked on Save before a Zoom event with link holders moves platform.
  const [platformConfirm, setPlatformConfirm] = useState(false);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  const [chooserOpen, setChooserOpen] = useState(false);
  const [statusOpen, setStatusOpen] = useState<null | "unpublish" | "publish" | "cancel" | "delete" | "duplicate">(null);
  const [cancelReason, setCancelReason] = useState("");
  const [busy, setBusy] = useState(false);
  const statusBtnRef = useRef<HTMLButtonElement>(null);

  /** The two note composers (to attendees, to speakers and hosts), each opened
   *  from TWO places: the identity row here and the Emails tab's own buttons.
   *  The dialogs live in EventMessageAttendees, beside the log they append to;
   *  this record only owns which one is open, and which button to hand focus
   *  back to. */
  const [noteOpen, setNoteOpen] = useState<EventNoteAudience | null>(null);
  const noteBtnRef = useRef<HTMLButtonElement>(null);
  const speakerNoteBtnRef = useRef<HTMLButtonElement>(null);
  const noteOpenerRef = useRef<HTMLElement | null>(null);

  /** Which tab is open. In the URL so a link can point at one, the back button
   *  works across them, and a reload does not dump you on Details. */
  const [params, setParams] = useSearchParams();
  const tabParam = params.get("tab") ?? "";
  const withProposals = event !== null && event !== "missing" && event !== "refused" && takesProposals(event);
  const tabs = withProposals ? [...TABS, PROPOSALS_TAB, FEEDBACK_TAB] : [...TABS, FEEDBACK_TAB];
  const mobileTabs = withProposals ? [...TABS, PROPOSALS_TAB, FEEDBACK_TAB, MONEY_TAB] : [...TABS, FEEDBACK_TAB, MONEY_TAB];
  const tab = mobileTabs.some((t) => t.key === tabParam) ? tabParam : "details";
  const setTab = (key: string) => {
    const next = new URLSearchParams(params);
    if (key === "details") next.delete("tab");
    else next.set("tab", key);
    // The open proposal and the form view belong to the Proposals tab: carried
    // across a tab switch, they would reopen whatever was last open there instead
    // of the tab itself.
    if (key !== tab) {
      next.delete("proposal");
      next.delete("view");
    }
    // A push, not a replace: the promise is that Back works ACROSS tabs.
    setParams(next);
  };

  /** `?edit=speakers`: the Details region open, the caret in the first guest
   *  speaker email that needs filling. Where "Add an email address for …"
   *  leads, from the note dialog and from the Details read view (every guest
   *  speaker on an upcoming event has an email). It closes the note dialog,
   *  keeps a draft already open, and takes itself out of the URL so Back and a
   *  reload do not reopen the editor. */
  const editParam = params.get("edit");
  const [focusSpeakers, setFocusSpeakers] = useState(false);
  useEffect(() => {
    if (editParam !== "speakers" || event === null || event === "missing" || event === "refused") return;
    setNoteOpen(null);
    setDetailsDraft((d) => d ?? event);
    const next = new URLSearchParams(params);
    next.delete("edit");
    next.delete("tab");
    setParams(next, { replace: true });
    setFocusSpeakers(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editParam, event]);
  useEffect(() => {
    if (!focusSpeakers || !detailsDraft) return;
    setFocusSpeakers(false);
    // A frame later, so it lands after the dialog has handed focus back to
    // whichever button opened it.
    requestAnimationFrame(() => {
      const block = document.getElementById("event-speakers");
      const field = block?.querySelector<HTMLInputElement>('input[aria-label="Speaker email"][aria-invalid="true"]');
      (field ?? block)?.scrollIntoView({ block: "center" });
      field?.focus();
    });
  }, [focusSpeakers, detailsDraft]);

  /** Money is a chooser destination below `lg` and the rail's second block from
   *  `lg` up. A URL does not know the width, so above the boundary an unknown
   *  tab falls back to Details rather than selecting nothing, which would leave
   *  every tab keyboard-unreachable over an empty panel.
   *
   *  🛑 `useRecordNarrow` AND MRTabChooser SHARE ONE BREAKPOINT (`lg`). If they
   *  differ, between the two widths `?tab=money` selects a destination no control
   *  offers and no strip shows as current, and on the default tab the rail block
   *  is hidden too, so the event's money is unreachable. */
  const narrow = useRecordNarrow();
  const effTab = narrow || tabs.some((t) => t.key === tab) ? tab : "details";
  /** True when Money is the CHOSEN destination rather than the rail's second
   *  block. One DOM node either way, so the ledger is never in two places. */
  const moneyInTab = effTab === "money";

  /** 🛑 A FAILED LOAD SAYS SO, as on MemberListing. `MoneyBlock` renders
   *  "Loading…" on a null, so a load that fell back to null on a 403 or a 500
   *  would be a permanent spinner in the rail with nothing in the console.
   *
   *  It is also called after a WRITE (saving tickets, cancelling the event), and
   *  those matter more: the figures on screen are then the pre-write ones, so a
   *  refresh that fails silently leaves the reader looking at a stale total and
   *  believing it. That is why the message renders beside the figures too, not
   *  only in place of them. */
  const loadMoney = useCallback(() => {
    fetch(`/api/events/${id}/money`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: EventMoney) => {
        setMoney(d);
        setMoneyError(null);
      })
      .catch((e: unknown) => setMoneyError(`Couldn’t load the money: ${e instanceof Error ? e.message : "no response"}`));
  }, [id]);

  useEffect(() => {
    // 🛑 CLEAR FIRST, because this route can change its `:id` WITHOUT
    // unmounting. Duplicate navigates from one event record to another, and
    // React Router reuses the component — so without this the new event's
    // record renders the old event's title, money and open edit drafts until
    // the fetch lands, which is the copy you have just made showing you the
    // thing you copied.
    setEvent(null);
    setMoney(null);
    setMoneyError(null);
    setDetailsDraft(null);
    setTicketsDraft(null);
    fetch(`/api/events/${id}`)
      .then((r) => (r.status === 404 ? null : r.status === 403 ? "refused" : r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((d: { event: AdminEventFull } | null | "refused") => setEvent(d === "refused" ? d : d ? d.event : "missing"))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load event"));
    loadMoney();
  }, [id, loadMoney]);

  /**
   * Save ONE region's fields.
   *
   * 🛑 IT SENDS A SUBSET, NOT THE WHOLE RECORD: `updateEvent` patches only what
   * it is given, so a Details save cannot carry a half-typed ticket tier along
   * with it.
   */
  const savePatch = useCallback(
    async (patch: Partial<AdminEventFull> & { attachmentsAdd?: EventAttachment[]; attachmentsRemove?: string[] }, after?: (saved: AdminEventFull) => void | Promise<void>) => {
      setSaving(true);
      setSaveError(null);
      try {
        const r = await fetch(`/api/events/${id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(patch),
        });
        const d: { event?: AdminEventFull; error?: string } = await r.json();
        if (!r.ok || !d.event) throw new Error(d.error ?? `HTTP ${r.status}`);
        setEvent(d.event);
        // 🛑 `saving` stays up until `after` ends: a photo applied after the save
        // is still part of it, and Save or Cancel in that window would send the
        // same photo twice or reopen an editor somebody closed.
        await after?.(d.event);
        flash();
        return true;
      } catch (err) {
        setSaveError(err instanceof Error ? err.message : "Save failed.");
        return false;
      } finally {
        setSaving(false);
      }
    },
    [id, flash],
  );

  if (error) return <div className="p-10 text-ui text-danger">Couldn’t load event: {error}</div>;
  if (event === null) return <div className="p-10 text-ui text-foreground-subtle">Loading…</div>;
  if (event === "missing" || event === "refused") {
    return (
      <div className="p-10 text-ui text-foreground-subtle">
        {event === "refused" ? "You don’t have access to this event." : "Event not found."}{" "}
        <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={() => navigate("/events")}>
          Back to events
        </button>
      </div>
    );
  }

  const e = event;
  const ended = Boolean(e.endsAtLocal && new Date(e.endsAtLocal) < new Date());
  const speakersReachable = programmeReachable(e.people, e.speakers);

  /**
   * Whether a draft holds anything the record does not. Compared on the keys
   * that region SAVES, so a field another region owns cannot make this one look
   * dirty — and a JSON compare rather than a reference one, because the draft is
   * a fresh object the moment anything is typed.
   *
   * 🛑 THIS IS ONLY HONEST BECAUSE `getEventForAdmin` CONVERTS THE DESCRIPTION
   * ON READ, and that is a load-bearing coincidence rather than a design.
   * `description` is a Tiptap document: the editor's `onUpdate` writes to the
   * draft, so if the stored string ever differed from what Tiptap re-serialises,
   * MOUNTING the editor would dirty the draft with nobody at the keyboard — and
   * Cancel would then accuse the reader of changes the form made itself. The
   * service converts on read (services/events.ts, `descriptionToHtml`) so the
   * two agree byte for byte. Two features, one invariant. Move the conversion
   * into the island and the re-seed still works while this quietly starts lying.
   *
   * 🛑 AND THE FIX IS NOT TO EXEMPT `description` FROM THE COMPARISON. Where a
   * form's own write is DISTINGUISHABLE from the reader's — a postcode lookup
   * offering a town against a typed one — exempting it is right. Tiptap's
   * `onUpdate` is the same channel for both, so an exemption here would trade a
   * false accusation for silent data loss on the field people type into most.
   */
  const dirtyOn = (draft: AdminEventFull | null, keys: (keyof AdminEventFull)[]) =>
    draft !== null && keys.some((k) => JSON.stringify(draft[k]) !== JSON.stringify(e[k]));

  const DETAILS_KEYS: (keyof AdminEventFull)[] = [
    "title", "description", "category", "startsAtLocal", "endsAtLocal", "format", "venueId",
    "recordingAvailable", "joinUrl", "onlinePlatform", "contactFormEnabled", "organisers",
    "cpdHours", "cpdActivityType", "imageId", "links", "speakers", "people", "attachments", "personCards",
  ];
  const TICKETS_KEYS: (keyof AdminEventFull)[] = ["bookingOpen", "capacity", "donationsEnabled", "refundPolicy", "catered", "asksDietary", "tiers"];

  /** Leave a region. Asks first if that would throw work away. */
  const closeRegion = (which: "details" | "tickets") => {
    const dirty = which === "details" ? dirtyOn(detailsDraft, DETAILS_KEYS) : dirtyOn(ticketsDraft, TICKETS_KEYS);
    if (dirty) {
      setDiscardOpen(which);
      return;
    }
    if (which === "details") setDetailsDraft(null);
    else setTicketsDraft(null);
  };

  /**
   * The refused Save's errors that still stand: a row keeps its error only
   * while its name and email are as they were refused.
   *
   * 🛑 TYPING THE ADDRESS CLEARS ITS OWN ERROR (#729). A row that has changed
   * is judged again at the next Save, as every other field on this form is;
   * nothing new is reported while somebody types.
   */
  const speakerErrors = new Map<number, string>();
  if (speakerRefusal && detailsDraft) {
    speakerRefusal.errors.forEach((message, i) => {
      const was = speakerRefusal.speakers[i];
      const now = detailsDraft.speakers[i];
      if (was && now && now.name === was.name && (now.email ?? "") === (was.email ?? "")) speakerErrors.set(i, message);
    });
  }
  /** Beside Save: the service's refusal, or else the first speaker row still
   *  refused. Derived, so it goes when the last row is put right. */
  const detailsSaveError = saveError ?? [...speakerErrors.values()][0] ?? null;
  /** The same for Ticket types: the service's refusal, or else a type still
   *  refused for its missing price. */
  const ticketsSaveError = saveError ?? (ticketsDraft && priceRefusalStands(ticketsDraft.tiers) ? PRICE_MISSING : null);

  /** A Zoom event with bookers holding their own links, being moved to another
   *  platform: the save deletes the meeting, so it asks first. */
  const movesOffZoom = (d: AdminEventFull) => !!d.zoomMeetingId && d.zoomLinkHolders > 0 && (d.onlinePlatform ?? "zoom") !== "zoom";

  const saveDetails = (confirmed = false) => {
    const d = detailsDraft;
    if (!d) return;
    if (!confirmed && movesOffZoom(d)) {
      setPlatformConfirm(true);
      return;
    }
    setPlatformConfirm(false);
    const problems = speakerEmailErrors(d.speakers, e.speakers, { ended: eventEndedLocal(d) });
    setSpeakerRefusal(problems.size > 0 ? { errors: problems, speakers: d.speakers } : null);
    if (problems.size > 0) {
      setSaveError(null);
      return;
    }
    void savePatch(
      {
        title: d.title,
        description: d.description,
        category: d.category,
        startsAtLocal: d.startsAtLocal,
        endsAtLocal: d.endsAtLocal,
        format: d.format,
        venueId: d.venueId,
        recordingAvailable: d.recordingAvailable,
        joinUrl: d.joinUrl,
        onlinePlatform: d.onlinePlatform,
        contactFormEnabled: d.contactFormEnabled,
        organisers: d.organisers,
        cpdHours: cpdHoursToSave(d),
        cpdActivityType: d.cpdActivityType,
        imageId: d.imageId,
        links: d.links.filter((l) => l.text.trim() && l.url.trim()),
        // A speaker with no name is a row somebody started and abandoned; the
        // service drops it too, so sending it would only make the list jump on
        // the next load.
        speakers: d.speakers.filter((s) => s.name.trim()),
        // The whole pill, name included. The service stores the id and the role
        // and reads the name off the member record, so the name it is sent is
        // never trusted — it travels because the draft is typed as the record.
        people: d.people,
        // Only for people still on the event: a card for somebody taken off is dropped.
        // 🛑 A PARAGRAPH IS SENT ONLY WHEN IT IS KNOWN: the person's own (from the
        // record, or read when they were picked) or one typed here. An empty
        // card nobody could read (a Conference organiser's) would otherwise
        // blank what another event gave them; `bio` absent leaves it alone.
        personCards: onEvent(d).map(({ memberId, shownName, bio, loaded }) => ({
          memberId,
          shownName,
          ...(bio || loaded || e.personCards.some((c) => c.memberId === memberId) ? { bio } : {}),
        })) as AdminEventFull["personCards"],
      },
      // 🛑 SAVE DOES NOT CLOSE THE REGION; Cancel does. Nulling the draft here
      // would unmount the form and take the "Saved ✓" flash with it, so a
      // successful save would look identical to a click that missed. The member
      // record works the same way.
      //
      // Re-seeded from the SAVED record rather than left as typed, so the form
      // shows what the service actually stored: it drops a speaker with no name,
      // and a draft that kept the empty row would put it back on the next save.
      async (fresh) => {
        const pending = onEvent(d).filter((c) => c.pendingPhoto);
        // `prev` null means Cancel closed the region meanwhile: stay closed.
        if (pending.length === 0) return setDetailsDraft((prev) => (prev ? fresh : prev));
        const failed = await applyPhotos(pending);
        const again = await fetch(`/api/events/${id}`).then((x) => x.json() as Promise<{ event?: AdminEventFull }>).catch(() => null);
        const now = again?.event ?? fresh;
        if (again?.event) setEvent(again.event);
        // A photo that did not save stays chosen, with the reason beside Save; one
        // that did is cleared, so a second Save cannot send it again.
        const kept = (c: AdminEventFull["personCards"][number]) => (failed.has(c.memberId) ? { ...c, pendingPhoto: pending.find((p) => p.memberId === c.memberId)!.pendingPhoto } : c);
        setDetailsDraft((prev) => (prev ? { ...now, personCards: now.personCards.map(kept) } : prev));
        if (failed.size > 0) setSaveError([...failed.values()][0]!);
      },
    );
  };

  /** Only the cards of people still on the event: a card for somebody taken off is dropped. */
  const onEvent = (d: AdminEventFull) => d.personCards.filter((c) => d.people.some((p) => p.memberId === c.memberId) || d.organisers.some((o) => o.id === c.memberId));

  /**
   * 🛑 THE PHOTO CHOICES, AFTER THE SAVE THAT PUT THE PEOPLE ON THE EVENT: the
   * server takes a speaker photo only for somebody billed on an event this
   * organiser may edit (services/speaker-photo.ts), and until the save they
   * may not be. Returns the people whose photo did not save, with why.
   */
  const applyPhotos = async (cards: AdminEventFull["personCards"]): Promise<Map<string, string>> => {
    const failed = new Map<string, string>();
    for (const c of cards) {
      const p = c.pendingPhoto!;
      const url = `/api/members/${c.memberId}/speaker-photo`;
      let r: Response | null;
      if (p.kind === "initials") {
        r = await fetch(url, { method: "DELETE" }).catch(() => null);
        if (r?.status === 404) continue; // had none
      } else {
        const body = new FormData();
        if (p.kind === "upload") body.append("photo", p.blob, "photo.jpg");
        else {
          body.append("from", "profile");
          body.append("permission", "confirmed");
          body.append("eventId", id);
        }
        r = await fetch(url, { method: "POST", body }).catch(() => null);
      }
      if (!r?.ok) {
        const why = r ? (((await r.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${r.status}`) : "No connection";
        failed.set(c.memberId, `The photo of ${c.recordName} was not saved: ${why}`);
      } else if (p.kind === "upload") URL.revokeObjectURL(p.previewUrl);
    }
    return failed;
  };

  const saveTickets = () => {
    const d = ticketsDraft;
    if (!d) return;
    // Free unticked and no price: refused here, each row marked, nothing sent.
    if (refuseMissingPrices(d.tiers)) {
      setSaveError(null);
      setTicketsDraft((prev) => (prev ? { ...prev, tiers: refuseMissingPrices(prev.tiers) ?? prev.tiers } : prev));
      focusRefusedPrice();
      return;
    }
    void savePatch(
      {
        bookingOpen: d.bookingOpen,
        capacity: d.capacity,
        donationsEnabled: d.donationsEnabled,
        refundPolicy: d.refundPolicy,
        catered: d.catered,
        asksDietary: d.catered && d.asksDietary,
        tiers: d.tiers.map((t) => ({ id: t.id, label: t.label, pricePennies: t.pricePennies, audience: t.audience, eligibility: t.eligibility, concession: t.concession, studentMembersOnly: t.studentMembersOnly === true, maxPlaces: t.maxPlaces ?? null, saleEndsOn: t.saleEndsOn ?? null, saleEndsWeeksBefore: t.saleEndsWeeksBefore ?? null })),
      },
      (fresh) => {
        setTicketsDraft(fresh);
        // The Booked total and the places-left line are counted server-side, and
        // capacity has just moved.
        loadMoney();
      },
    );
  };

  /** An attachment persists the moment it uploads, so closing the record without
   *  pressing anything cannot orphan the stored file. */
  const uploadAttachment = async (file: File) => {
    setUploading(true);
    setAttachError(null);
    try {
      const body = new FormData();
      body.append("file", file);
      const r = await fetch(`/api/events/${id}/attachments`, { method: "POST", body });
      const d = (await r.json()) as { attachment?: EventAttachment; error?: string };
      if (!r.ok || !d.attachment) throw new Error(d.error ?? `HTTP ${r.status}`);
      const next = [...e.attachments, d.attachment];
      if (detailsDraft) setDetailsDraft((prev) => (prev ? { ...prev, attachments: next } : prev));
      await savePatch({ attachmentsAdd: [d.attachment] });
    } catch (err) {
      setAttachError(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  const removeAttachment = (key: string) => {
    const next = e.attachments.filter((a) => a.key !== key);
    if (detailsDraft) setDetailsDraft((prev) => (prev ? { ...prev, attachments: next } : prev));
    void savePatch({ attachmentsRemove: [key] });
  };

  const cancelThisEvent = async () => {
    setBusy(true);
    try {
      const r = await fetch(`/api/events/${id}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: cancelReason.trim() || undefined }),
      });
      const d: { notified?: number; refunded?: number; refundFailures?: number; error?: string } = await r.json();
      if (!r.ok) throw new Error(d.error ?? `HTTP ${r.status}`);
      const fresh = await fetch(`/api/events/${id}`).then((x) => x.json() as Promise<{ event?: AdminEventFull }>);
      if (fresh.event) setEvent(fresh.event);
      setStatusOpen(null);
      loadMoney();
      // Lead with any refund FAILURES — those are the ones needing a human.
      const failed = d.refundFailures ?? 0;
      setNotice(
        `Event cancelled. ${d.notified ?? 0} attendee${d.notified === 1 ? "" : "s"} emailed, ${d.refunded ?? 0} refunded.` +
          (failed > 0 ? ` ${failed} REFUND${failed === 1 ? "" : "S"} FAILED — refund manually in Stripe.` : ""),
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn’t cancel the event.");
    } finally {
      setBusy(false);
    }
  };

  /** Copy this event into a new draft and go to it. The old record is untouched,
   *  so there is nothing to re-read here — the navigation IS the confirmation. */
  const duplicateThisEvent = async () => {
    setBusy(true);
    try {
      const r = await fetch(`/api/events/${id}/duplicate`, { method: "POST" });
      const d = (await r.json()) as { id?: string; error?: string };
      if (!r.ok || !d.id) throw new Error(d.error ?? "Couldn’t duplicate the event.");
      setStatusOpen(null);
      navigate(`/events/${d.id}`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn’t duplicate the event.");
      setStatusOpen(null);
    } finally {
      setBusy(false);
    }
  };

  const deleteThisEvent = async () => {
    setBusy(true);
    try {
      const r = await fetch(`/api/events/${id}`, { method: "DELETE" });
      if (!r.ok) throw new Error(((await r.json()) as { error?: string }).error ?? "Couldn't delete the draft.");
      navigate("/events");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Couldn't delete the draft.");
      setBusy(false);
    }
  };

  /**
   * THE STATUS… MENU (ds/record.html): Duplicate, and the acts that change a
   * chip on the identity row.
   *
   * 🛑 IT IS NOT "FILING". A member has a `filing_state` column, so Filing names
   * a schema fact; an event has no such column. What these change is whether it
   * is on the site and whether it is happening, which are the two chips a couple
   * of inches to the left of the button. The act sits with the fact it changes
   * (§132, §140), and never in a group headed Actions.
   *
   * 🛑 THE ITEMS DEPEND ON THE STATE, because half of them are meaningless in
   * the other one. A draft cannot be unpublished and has nobody to tell that it
   * is cancelled; a published event with people booked must never be deleted. So
   * a draft gets Publish and Delete, and a live event gets Unpublish and Cancel.
   *
   * 🛑 DUPLICATE IS FIRST IN BOTH STATES, and it is the one item that is not a
   * state change (§147), as the member record's Filing… menu carries Export. It
   * makes next year's event and changes nothing on this one, which is why it is
   * the quiet item in a menu rather than a third button on the identity row.
   */
  const duplicateItem: FilingItem = {
    key: "duplicate",
    label: "Duplicate this event…",
    onSelect: () => setStatusOpen("duplicate"),
  };

  const statusItems: FilingItem[] = e.published
    ? [
        duplicateItem,
        { key: "unpublish", label: "Unpublish…", onSelect: () => setStatusOpen("unpublish") },
        ...(e.cancelled
          ? []
          : [{ key: "cancel", label: "Cancel this event…", danger: true, onSelect: () => setStatusOpen("cancel") }]),
      ]
    : [
        duplicateItem,
        { key: "publish", label: "Publish…", onSelect: () => setStatusOpen("publish") },
        { key: "delete", label: "Delete this draft…", danger: true, onSelect: () => setStatusOpen("delete") },
      ];

  // `startsAtLocal` is a `datetime-local` string ("2026-11-07T09:30"), so it is
  // parsed rather than handed to a formatter that takes a Date. An unparseable
  // value states itself instead of rendering "Invalid Date".
  const startsAt = new Date(e.startsAtLocal);
  const when = Number.isNaN(startsAt.getTime())
    ? e.startsAtLocal
    : `${fullDate(startsAt)}, ${startsAt.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
  const venue = venues.find((v) => v.id === e.venueId);
  const where = e.format === "online" ? "Online" : (venue?.name ?? "Venue not set");

  return (
    <div className="flex-1">
      {/* CANCELLED SAYS SO ACROSS THE WHOLE WIDTH, ABOVE EVERYTHING, exactly as
          archived does on the member record. It is the one fact that changes
          what every other thing on the page means. */}
      {e.cancelled && (
        <StateBand>
          <span className="font-medium">This event is cancelled{e.cancellationReason ? `: ${e.cancellationReason}` : "."}</span>
          <span>Attendees were emailed and their bookings released.</span>
        </StateBand>
      )}

      {/* The chooser sits above the identity block, in the chrome, where a tab
          strip would be. It is navigation: a control that moves you around the
          record cannot sit halfway down the thing it moves you around (§59). */}
      <MRTabChooser
        items={mobileTabs}
        value={tab}
        onChange={setTab}
        open={chooserOpen}
        onOpenChange={setChooserOpen}
        backHref="/admin/events"
        backLabel="Events"
        onBack={() => navigate("/events")}
      />

      {/* Hidden below lg: the chrome sub-bar above carries "← Events" there. */}
      <div className="hidden border-b border-border px-7 py-3.5 text-ui-xs text-foreground-subtle lg:block">
        <span className="mono">
          Events /{" "}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/events")}>
            ← back
          </button>{" "}
          / <span className="text-foreground">{e.title}</span>
        </span>
      </div>

      <section data-record-identity className="flex flex-col items-start gap-5 border-b border-border px-7 py-7 md:flex-row">
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex flex-wrap items-center gap-2">
            <span className="tag">{e.status}</span>
            {e.category && <span className="tag">{categoryLabelOrKey(e.category)}</span>}
            {/* ONE state, not two flags. "Draft" and "Cancelled" side by side is
                not a thing an event can be. */}
            {e.published ? (
              <>
                <span className="tag">Published</span>
                {e.cancelled && <span className="tag tag-warn">Cancelled</span>}
              </>
            ) : (
              <span className="tag tag-warn">{e.cancelled ? "Draft — cancelled in error" : "Draft"}</span>
            )}
          </div>
          <h1 className="text-ui-page font-semibold">{e.title}</h1>
          {/* The one always-visible statement of when and where. Details draws
              them too; the rail does not (§111). */}
          <div className="mt-1.5 text-ui-sm text-foreground-muted">
            {when} · {where}
          </div>
        </div>

        {/* LABELLED BUTTONS, NO `⋯` (§147), in the member record's positions:
            the note composers where Send a message… is and Status… where
            Filing… is. They are record-level, so they belong on the row that
            does not change with the tab, not in a block of facts. */}
        <div className="relative flex shrink-0 flex-col items-end gap-2">
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* 🛑 IT OPENS THE COMPOSER — THE ONE COMPOSER, NOT A COPY OF IT.
                The tab switch and the dialog are one act, not a switch to a
                tab of three lists; the composer is still the Emails tab's own
                (EventMessageAttendees owns it), so there is no second copy for
                §45 to object to.
                NOT DRAWN ON A DRAFT: nobody can book one. An event unpublished
                after people booked keeps the Emails tab's own opener. */}
            {e.published && (
              <button
                ref={noteBtnRef}
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  noteOpenerRef.current = noteBtnRef.current;
                  setTab("emails");
                  setNoteOpen("attendees");
                }}
              >
                Email all attendees…
              </button>
            )}
            {/* The programme's note, on every event.
                NOT DRAWN when the programme names nobody it could reach: a
                button that can only open onto "Nobody to send to" is a dead
                end. A linked member always has an address; a guest needs one. */}
            {speakersReachable && (
              <button
                ref={speakerNoteBtnRef}
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  noteOpenerRef.current = speakerNoteBtnRef.current;
                  setTab("emails");
                  setNoteOpen("speakers");
                }}
              >
                Email speakers and hosts…
              </button>
            )}
            <FilingMenu items={statusItems} label="Status…" kind="Status" subject={e.title} triggerRef={statusBtnRef} />
          </div>
          {/* A draft has no public page: /events/<slug> finds published events only. */}
          {e.published && (
            <a href={`/events/${e.slug}`} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center text-ui-xs text-primary no-underline hover:underline pointer-fine:min-h-0">
              View public page ↗
            </a>
          )}
        </div>
      </section>

      {notice && (
        <div role="status" className="border-b border-border px-7 py-3 text-ui-sm text-foreground-muted">
          {notice}
        </div>
      )}

      <div className={RECORD_GRID}>
        <div className={`${RECORD_COL_CLASS} ${RECORD_COL_PLACE}`}>
          <div className="hidden lg:block">
            <HarbourTabs items={tabs} value={effTab} onChange={setTab} label="Event record" />
          </div>
          <div
            id={`tabpanel-${effTab}`}
            role="tabpanel"
            aria-label={mobileTabs.find((t) => t.key === effTab)?.label ?? "Event record"}
            tabIndex={-1}
            className="px-7 pb-8 pt-5 focus:outline-none"
          >
            {effTab === "details" && (
              <DetailsTab
                e={e}
                draft={detailsDraft}
                setDraft={setDetailsDraft}
                onEdit={() => {
                  setSaveError(null);
                  setSpeakerRefusal(null);
                  if (detailsDraft) closeRegion("details");
                  else setDetailsDraft(e);
                }}
                onSave={() => saveDetails()}
                saving={saving}
                saved={saved}
                saveError={detailsSaveError}
                speakerErrors={speakerErrors}
                editable
                venues={venues}
                setVenues={setVenues}
                images={images}
                lookupErrors={lookupErrors}
                onImageChanged={rememberImage}
                onAttachmentUpload={(f) => void uploadAttachment(f)}
                uploading={uploading}
                attachError={attachError}
                onAttachmentRemove={removeAttachment}
                basemap={basemap}
                ended={ended}
                eventId={id}
                categoryFixed={conferencesOnly(me.roles)}
                editButtonRef={cancelBtnRef}
              />
            )}

            {effTab === "tickets" && (
              <TicketsTab
                e={e}
                draft={ticketsDraft}
                setDraft={setTicketsDraft}
                onEdit={() => {
                  setSaveError(null);
                  if (ticketsDraft) closeRegion("tickets");
                  else setTicketsDraft(e);
                }}
                onSave={saveTickets}
                saving={saving}
                saved={saved}
                saveError={ticketsSaveError}
                editable
                booked={money?.booked ?? 0}
                bookedByType={money?.bookedByType}
                editButtonRef={cancelBtnRef}
              />
            )}

            {/* ONE LIST, NOT TWO (§102, §104): a booking is cancelled from the
                attendee list, and events/:id/attendees redirects to this tab. */}
            {effTab === "attendees" && <AttendeesPanel id={id} takenLabel={money && money.takenPennies > 0 ? `£${(money.takenPennies / 100).toFixed(2)}` : undefined} />}
            {/* Who asked to be emailed about a place, under the people who have one. */}
            {effTab === "attendees" && <EventWaitingList eventId={id} />}

            {effTab === "emails" && (
              <>
                {/* Outbound only, and all of it email (§108). Nothing inbound is
                    in Harbour; an enquiry from the event page goes to the
                    organisers' mailboxes. */}
                <RecRegion title="Scheduled emails" />
                <EventReminders eventId={id} online={e.format === "online" || e.format === "hybrid"} roles={me.roles} />
                {/* The call for proposals' own emails, on an event that takes
                    proposals. System emails, where their wording lives, is a
                    superadmin's (services/system-emails.ts). */}
                {takesProposals(e) && <ConferenceCalls eventId={id} canWording={holdsRole(me.roles, "superadmin")} />}
                <div className="mt-6">
                  <EventMessageAttendees
                    eventId={id}
                    speakersReachable={speakersReachable}
                    open={noteOpen}
                    onOpen={setNoteOpen}
                    onClose={() => setNoteOpen(null)}
                    openerRef={noteOpenerRef}
                  />
                </div>
              </>
            )}

            {effTab === "proposals" && <ProposalsTab event={e} />}

            {effTab === "feedback" && <FeedbackTab event={e} roles={me.roles} />}

            {/* Money is a DESTINATION on a phone and the rail's second block on a
                desktop. The block itself is rendered once, in the rail, and the
                rail is reordered rather than duplicated — see below. */}
          </div>
        </div>

        {/* THE RAIL — TWO BLOCKS (§147): At a glance, then Money. It does not
            change with the tab, because "is this going to happen properly" is
            what you check whatever else you are reading. On a phone there is no
            rail, so the glance panel is pinned under the identity block on every
            destination and Money becomes one of them. One of each in the DOM,
            two positions. */}
        <div className={`${RAIL_CLASS} ${RAIL_TOP_PLACE} ${railYieldClass(moneyInTab)}`}>
          <RecRegion title="At a glance" />
          {/* FIVE ROWS, AND NOT A CONTROL AMONG THEM (§132): a control in a
              block of facts is a second route to something a tab already owns.
              WHEN AND WHERE ARE NOT HERE (§111): they are on the identity line
              and drawn on Details. */}
          <GlancePanel
            rows={[
              // 🛑 THIS ROW ANSWERS ITS OWN QUESTION, NOT PUBLIC PAGE'S: can a
              // place be bought? An unpublished event is simply Not on sale, and
              // the reason it is not is the row that owns it, Public page (§51).
              // A past event is not on sale either (lib/event-on-sale.ts).
              ["On sale", onSaleLabel({ cancelled: e.cancelled, status: e.status, published: e.published, bookingOpen: e.bookingOpen, tierCount: e.tiers.length })],
              // "N left" is only stated once the bookings are known: while the fetch is
              // in flight, or if it fails, the row states the capacity alone rather than
              // a capacity figure dressed as a count.
              ["Places", e.capacity == null ? "Unlimited" : money ? placesLine({ capacity: e.capacity, booked: money.booked + money.wpPlaces }) : `${e.capacity} places`],
              ["Format", e.format === "online" ? "Online" : e.format === "hybrid" ? "In person & online" : "In person"],
              ["CPD", e.cpdHours == null ? "Not CPD-applicable" : `${e.cpdHours} ${e.cpdHours === 1 ? "hour" : "hours"}`],
              ["Public page", e.published ? "Published" : "Draft"],
            ]}
          />
        </div>

        {/* 🛑 `lg`, NOT `xl` — paired with the `lg:hidden` chooser, so exactly
            one route to the money block is live at every width. */}
        <div className={`${RAIL_REST_CLASS} ${RAIL_REST_PLACE} ${railDestinationClass(moneyInTab)}`}>
          <MoneyBlock money={money} error={moneyError} booked={(money?.booked ?? 0) + (money?.wpPlaces ?? 0)} capacity={e.capacity} />
        </div>
      </div>

      {/* Every Status… item opens one of these. Nothing is drawn open on the
          record, and the menu itself never confirms anything (§140). */}
      {statusOpen === "cancel" && (
        <Dialog
          open
          onClose={() => setStatusOpen(null)}
          title="Cancel this event"
          consequence="Everyone booked is refunded and emailed, their bookings are cancelled, and any Zoom meeting is removed."
          returnFocusRef={statusBtnRef}
          actions={
            <>
              <button type="button" className="btn btn-destructive px-4 py-2 text-ui-sm" disabled={busy} onClick={() => void cancelThisEvent()}>
                {busy ? "Cancelling…" : "Cancel event, refund + email attendees"}
              </button>
              <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => setStatusOpen(null)}>
                Keep it
              </button>
            </>
          }
        >
          <p className="text-ui-xs text-foreground-subtle">Refunds go back to the card each person paid with. This can’t be undone.</p>
          <input
            className={`${inputCls} mt-2`}
            placeholder="Reason"
            value={cancelReason}
            onChange={(ev) => setCancelReason(ev.target.value)}
            aria-label="Cancellation reason"
          />
        </Dialog>
      )}

      {statusOpen === "duplicate" && (
        <Dialog
          open
          onClose={() => setStatusOpen(null)}
          title="Duplicate this event"
          consequence="A new draft with the same date and time. Change them before you publish."
          returnFocusRef={statusBtnRef}
          actions={
            <>
              <button type="button" className="btn btn-primary px-4 py-2 text-ui-sm" disabled={busy} onClick={() => void duplicateThisEvent()}>
                {busy ? "Copying…" : "Create the copy"}
              </button>
              <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => setStatusOpen(null)}>
                Don’t copy it
              </button>
            </>
          }
        >
          {/* NAMED THINGS, half a line each — the export dialogs' shape
              (docs/copy-style.md, "a dialog lists FILES, not themes"). The
              consequence carries the date; these two carry the inventory,
              and the list is `duplicateEvent` in services/events.ts. */}
          <p className="text-ui-xs text-foreground-subtle">Copied: details, ticket types, speakers, picture, links.</p>
          <p className="mt-1 text-ui-xs text-foreground-subtle">
            Not copied: bookings, recordings, files, any Zoom meeting. Reminders start again from the standard schedule.
          </p>
        </Dialog>
      )}

      {statusOpen === "delete" && (
        <Dialog
          open
          onClose={() => setStatusOpen(null)}
          title="Delete this draft"
          consequence="It was never published, so nobody has seen it and there is nobody to tell."
          returnFocusRef={statusBtnRef}
          actions={
            <>
              <button type="button" className="btn btn-destructive px-4 py-2 text-ui-sm" disabled={busy} onClick={() => void deleteThisEvent()}>
                {busy ? "Deleting…" : "Delete draft"}
              </button>
              <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => setStatusOpen(null)}>
                Keep it
              </button>
            </>
          }
        >
          <p className="text-ui-xs text-foreground-subtle">This can’t be undone.</p>
        </Dialog>
      )}

      {/* 🛑 THE CONFIRM THAT STOPS THE SILENT LOSS. One line, said once: the
          title names what would go, and Keep editing is the way out the eye
          lands on. */}
      {discardOpen && (
        <Dialog
          open
          onClose={() => setDiscardOpen(null)}
          title={discardOpen === "details" ? "Discard your changes to Details?" : "Discard your changes to Ticket types?"}
          consequence="What you have typed here has not been saved."
          returnFocusRef={cancelBtnRef}
          // 🛑 CONFIRMING ACTION FIRST, THE WAY OUT LAST. `.dialog-actions` is a
          // plain column below 640px, so the LAST button takes the bottom edge,
          // which is where a thumb lands by accident (§23): Discard there would
          // throw away exactly the work this dialog exists to protect.
          //
          // Keep editing is last and therefore safest under the thumb, and it
          // is ghost like every other way-out in Harbour: the coloured button is
          // the one that does something.
          actions={
            <>
              <button
                type="button"
                className="btn btn-destructive px-4 py-2 text-ui-sm"
                onClick={() => {
                  if (discardOpen === "details") setDetailsDraft(null);
                  else setTicketsDraft(null);
                  setDiscardOpen(null);
                }}
              >
                Discard
              </button>
              <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => setDiscardOpen(null)}>
                Keep editing
              </button>
            </>
          }
        />
      )}

      {platformConfirm && detailsDraft && (
        <Dialog
          open
          onClose={() => setPlatformConfirm(false)}
          title="Change the online platform?"
          consequence={`${countOf(detailsDraft.zoomLinkHolders, "person", "people")} ${detailsDraft.zoomLinkHolders === 1 ? "has a Zoom link" : "have Zoom links"} for this event. If you change it to ${ONLINE_PLATFORM_LABEL[(detailsDraft.onlinePlatform ?? "other") as OnlinePlatform] ?? "another platform"}, those links will stop working.`}
          actions={
            <>
              <button type="button" className="btn btn-primary px-4 py-2 text-ui-sm" disabled={saving} onClick={() => saveDetails(true)}>
                Change platform
              </button>
              <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => setPlatformConfirm(false)}>
                Cancel
              </button>
            </>
          }
        />
      )}

      {(statusOpen === "publish" || statusOpen === "unpublish") && (
        <Dialog
          open
          onClose={() => setStatusOpen(null)}
          title={statusOpen === "publish" ? "Publish this event" : "Unpublish this event"}
          consequence={statusOpen === "publish" ? "It goes on the site. Bookings open if a ticket type exists." : "It comes off the site. Bookings already taken are kept."}
          returnFocusRef={statusBtnRef}
          actions={
            <>
              <button
                type="button"
                className="btn btn-primary px-4 py-2 text-ui-sm"
                disabled={saving}
                onClick={() => void savePatch({ published: statusOpen === "publish" }, () => setStatusOpen(null))}
              >
                {statusOpen === "publish" ? "Publish" : "Unpublish"}
              </button>
              <button type="button" className="btn btn-ghost px-4 py-2 text-ui-sm" onClick={() => setStatusOpen(null)}>
                {statusOpen === "publish" ? "Not yet" : "Keep it on the site"}
              </button>
            </>
          }
        >
          <p className="text-ui-xs text-foreground-subtle">{e.title}</p>
        </Dialog>
      )}
    </div>
  );
}
