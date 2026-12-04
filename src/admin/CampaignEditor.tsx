import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { type EmailBlock } from "../services/email-templates";
import { audienceLabel } from "../lib/audience-label";
import { CAMPAIGN_CATEGORIES, DEFAULT_CAMPAIGN_CATEGORY, type EmailCategory } from "../lib/email-prefs";
import { DEFAULT_SENDER, EMAIL_SENDERS } from "../lib/email-senders";
import { roleCan, roleCanEvent } from "../lib/capabilities";
import { shortDate, shortDateTime } from "../lib/format";
import type { PersonHit } from "../lib/people-lookup";
import { canOpenSystemEmail, systemEmailPath } from "../lib/system-email-templates";
import { Chip } from "./Chip";
import type { Me } from "./data";
import { inputDenseCls as inputCls, lbl, pillBoxCls } from "./field-styles";
import { ReorderableList } from "./ReorderableList";
import { SendTestTo } from "./SendTestTo";
import { SendStatusArea } from "./SendProgress";
import { useActiveSends, useSendFor } from "./useActiveSends";
import { PersonPicker, peopleByIds } from "./PersonPicker";
import { LoadError, loadJson, loadMessage } from "./useLoad";
import { useConfirm } from "./useConfirm";
import { usePrompt } from "./usePrompt";
import { fileDropRef } from "../lib/file-drop";

// Full-page campaign editor. A campaign is a DRAFT you build over time (save and
// come back, work on several), then send. Block-based content + a live preview;
// a test → approve gate before Send. Reached at /emails/new and /emails/:id/edit.

type Audience = { key: string; kind: "view" | "event"; name: string; scope: string; count: number; event?: { title: string; startsAt: string; conference: boolean } };

/** "Booked an event…" picked, no event chosen yet. Every event audience's key
 *  starts with it ("event:<id>"), and this bare prefix is no audience at all. */
const EVENT_PENDING = "event:";

/** The category a choice of audience brings with it: individuals are usually a
 *  direct note, a past event's bookers are hearing about another event. */
const categoryFor = (key: string): EmailCategory => (key === "members" ? "ad-hoc" : key.startsWith(EVENT_PENDING) ? "event-reminders" : DEFAULT_CAMPAIGN_CATEGORY);

/** What `/api/campaigns/<id>/edit` hands back: the fields the composer seeds
 *  itself from. */
type DraftView = {
  status: string;
  subject?: string;
  category?: EmailCategory;
  fromAddress?: string | null;
  audienceMemberIds?: string[];
  respectOptOut?: boolean;
  blocks?: EmailBlock[];
  audienceKey?: string;
  testEmails?: string[];
  scheduledAt?: string | null;
  /** Set when the draft is an issue's or a conference's scheduled email
   *  (`CallCampaign` in services/campaigns.ts): shown, never edited here. */
  call?: CallRef | null;
};

type CallRef = { kind: "journal" | "conference"; ownerId: string; ownerLabel: string; ownerCategory: string | null; systemEmailKey: string };

/** What a block is called out loud — the same word the card's kicker shows, so
 *  a screen reader hears what the screen says. */
const BLOCK_LABEL: Record<EmailBlock["type"], string> = {
  text: "Text",
  heading: "Heading",
  image: "Image",
  imageText: "Image + text",
  callout: "Callout",
  button: "Button",
  divider: "Divider",
};
type EditorBlock = EmailBlock & { _id: string };

const NEW_BLOCK: Record<EmailBlock["type"], () => EmailBlock> = {
  text: () => ({ type: "text", text: "" }),
  heading: () => ({ type: "heading", text: "" }),
  image: () => ({ type: "image", url: "", alt: "", caption: "", href: "" }),
  imageText: () => ({ type: "imageText", url: "", alt: "", text: "" }),
  callout: () => ({ type: "callout", text: "" }),
  button: () => ({ type: "button", label: "", url: "" }),
  divider: () => ({ type: "divider" }),
};

export function CampaignEditor({ me }: { me: Me }) {
  const { id } = useParams();
  const navigate = useNavigate();
  const [draftId, setDraftId] = useState<string | null>(id ?? null);
  const [audiences, setAudiences] = useState<Audience[]>([]);
  const [audienceKey, setAudienceKey] = useState("");
  const [category, setCategory] = useState<EmailCategory>(DEFAULT_CAMPAIGN_CATEGORY);
  const [fromAddress, setFromAddress] = useState<string>(""); // "" = default sender
  const [memberIds, setMemberIds] = useState<string[]>([]); // ad-hoc individual recipients (audienceKey === "members")
  const [respectOptOut, setRespectOptOut] = useState(true); // ad-hoc only: off = essential/transactional, skip the marketing gate
  const [subject, setSubject] = useState("");
  const [blocks, setBlocks] = useState<EditorBlock[]>([]);
  const [preview, setPreview] = useState("");
  // 600 = the email convention; 350 = the phone. The design asks for both rather
  // than one guessed width (Rev B §16).
  const [previewWidth, setPreviewWidth] = useState<600 | 350>(600);
  const [loading, setLoading] = useState(true);
  /** 🛑 THE THIRD STATE, BESIDE "loading" AND "ready": THE DRAFT DID NOT ARRIVE.
   *  Treating a failed `/api/campaigns/<id>/edit` as "no draft" would open the
   *  composer as a NEW campaign while the URL and `draftId` are still that
   *  draft's, and the next Save would PATCH the real draft to nothing. Nothing
   *  editable renders until the draft is in hand. */
  const [draftError, setDraftError] = useState<string | null>(null);
  /** The audience list is the number ON THE SEND BUTTON. See the re-count effect
   *  below for why a stale or absent one is worse than a spinner. */
  const [audienceError, setAudienceError] = useState<string | null>(null);
  const [tested, setTested] = useState(false);
  const [approved, setApproved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const { confirm, confirmDialog } = useConfirm();
  const { prompt, promptDialog } = usePrompt();
  // The same live send the header ring shows, from the same poller — so the
  // person who pressed Send has the countdown, the progress and the controls in
  // place as well as in the chrome. Null once the send drops off the active
  // list, or the moment an undo returns the campaign to a draft, which is what
  // puts the Send button back.
  const { refresh: refreshSends } = useActiveSends();
  const liveSend = useSendFor(draftId);
  const [testing, setTesting] = useState(false);
  // Scheduling: a future send time. scheduledAt set = a pg-boss job is queued.
  const [scheduledAt, setScheduledAt] = useState<string | null>(null);
  const [scheduleFor, setScheduleFor] = useState(""); // the datetime-local input value
  const [scheduling, setScheduling] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [call, setCall] = useState<CallRef | null>(null);
  const idRef = useRef(0);
  const newId = () => `b${(idRef.current += 1)}`;

  // Test recipients — defaults to you; add members (search) or any address.
  const [testTo, setTestTo] = useState<string[]>([me.email]);
  // The chosen individuals' names, for their chips: from the picker as each is
  // added, and asked for by id when a saved draft opens (PersonPicker).
  const [chosen, setChosen] = useState<Map<string, PersonHit>>(new Map());
  const [membersError, setMembersError] = useState<string | null>(null);
  // Saved templates the composer can start from / save into.
  const [templates, setTemplates] = useState<{ id: string; name: string }[]>([]);
  // Empty hides the "Start from template…" picker, so a failed load takes the
  // control off the screen — which reads as "nothing has been saved as a
  // template" to someone who came here to use one.
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const loadTemplates = () =>
    loadJson<{ templates?: { id: string; name: string }[] }>("the templates", "/api/campaigns/templates")
      .then((d) => {
        setTemplates(d.templates ?? []);
        setTemplatesError(null);
      })
      .catch((e: unknown) => setTemplatesError(loadMessage(e)));

  // Past events' bookers, newest first (services/campaigns.ts orders them).
  const eventAuds = audiences.filter((a) => a.kind === "event");
  const audCount = audienceKey === "members" ? memberIds.length : (audiences.find((a) => a.key === audienceKey)?.count ?? 0);
  const audName = audienceKey === "members" ? `${memberIds.length} selected` : (audiences.find((a) => a.key === audienceKey)?.name ?? "this audience");

  // Load audiences and the draft (if editing). The two person pickers search as
  // you type (PersonPicker); nothing loads the People list.
  useEffect(() => {
    let live = true;
    loadTemplates();
    (async () => {
      let auds: Audience[] = [];
      try {
        auds = (await loadJson<{ audiences?: Audience[] }>("the audiences", `/api/campaigns?category=${encodeURIComponent(DEFAULT_CAMPAIGN_CATEGORY)}`)).audiences ?? [];
        if (live) setAudienceError(null);
      } catch (e) {
        // Not fatal to the screen — a draft is still worth reading and saving
        // with no audience picked — but the Send button must not offer a count
        // it does not have, so the picker states the failure over an empty list.
        if (live) setAudienceError(loadMessage(e));
      }
      if (!live) return;
      setAudiences(auds);
      let initialAudience = (auds.find((a) => a.name === "Active members") ?? auds[0])?.key ?? "";
      // Deep link: /emails/new?audience=view:<id> or event:<id>.
      const wanted = new URLSearchParams(window.location.search).get("audience");
      if (wanted && auds.some((a) => a.key === wanted)) {
        initialAudience = wanted;
        if (!id) setCategory(categoryFor(wanted));
      }
      if (id) {
        let draft: DraftView | null = null;
        try {
          draft = (await loadJson<{ draft?: DraftView }>("this draft", `/api/campaigns/${id}/edit`)).draft ?? null;
        } catch (e) {
          if (live) {
            setDraftError(loadMessage(e));
            setLoading(false);
          }
          return;
        }
        if (!live) return;
        // A 200 with no draft is not a shape the route produces (it 404s), but
        // seeding from `undefined` is exactly the blank-editor bug, so it stops here.
        if (!draft) {
          setDraftError("Couldn’t load this draft: the response carried no draft.");
          setLoading(false);
          return;
        }
        const d = draft;
        if (d.status !== "draft") {
          navigate(`/emails/${id}`, { replace: true }); // already sent — view it, don't edit
          return;
        }
        setSubject(d.subject ?? "");
        if (d.category) setCategory(d.category);
        setFromAddress(d.fromAddress ?? "");
        setMemberIds(d.audienceMemberIds ?? []);
        // Their names, for the chips. A failure says so under the audience
        // picker; the chips fall back to the ids rather than vanishing.
        if (d.audienceMemberIds?.length) {
          peopleByIds(d.audienceMemberIds)
            .then((people) => live && setChosen(new Map(people.map((p) => [p.id, p]))))
            .catch((e: unknown) => live && setMembersError(loadMessage(e)));
        }
        setRespectOptOut(d.respectOptOut !== false);
        setBlocks((d.blocks ?? []).map((b: EmailBlock) => ({ ...b, _id: newId() })));
        if (d.audienceKey) initialAudience = d.audienceKey;
        if (Array.isArray(d.testEmails) && d.testEmails.length > 0) setTestTo(d.testEmails);
        setScheduledAt(d.scheduledAt ?? null);
        setCall(d.call ?? null);
      }
      if (live) {
        setAudienceKey(initialAudience);
        setLoading(false);
      }
    })();
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // The audience sizes are category-specific (someone opted out of THIS
  // category is not a recipient), so they are re-counted when the category
  // changes, or the button reads a number for a different send.
  //
  // 🛑 A FAILED RE-COUNT DROPS THE COUNTS AND BLOCKS THE SEND until a re-count
  // lands, rather than leaving the previous category's counts standing: this
  // button spends real money on real inboxes, and there is no reading of "we
  // don't know how many" that authorises pressing it.
  const countedFor = useRef<EmailCategory>(DEFAULT_CAMPAIGN_CATEGORY);
  useEffect(() => {
    if (loading || countedFor.current === category) return;
    countedFor.current = category;
    let live = true;
    loadJson<{ audiences?: Audience[] }>("the audiences", `/api/campaigns?category=${encodeURIComponent(category)}`)
      .then((d) => {
        if (!live) return;
        setAudiences(d.audiences ?? []);
        setAudienceError(null);
      })
      .catch((e: unknown) => {
        if (!live) return;
        setAudiences([]);
        setAudienceError(loadMessage(e));
      });
    return () => {
      live = false;
    };
  }, [category, loading]);

  const payloadBlocks = (): EmailBlock[] => blocks.map(({ _id, ...b }) => b as EmailBlock);
  const hasContent = blocks.length > 0;
  // Any content edit invalidates the test/approve gate AND marks unsaved work.
  // `unsaved` drives the leave-warning; persist()/send clear it.
  const [unsaved, setUnsaved] = useState(false);
  const dirty = () => {
    setTested(false);
    setApproved(false);
    setUnsaved(true);
  };

  // Warn before losing unsaved edits to a reload / tab-close / navigation away.
  // (In-app SPA nav isn't blocked — that needs react-router's data-router
  // useBlocker, and the admin uses a classic BrowserRouter.)
  useEffect(() => {
    if (!unsaved) return;
    const warn = (e: BeforeUnloadEvent) => {
      // preventDefault() is the standard trigger for the browser's leave prompt
      // (the legacy returnValue assignment is deprecated); current browsers honour it.
      e.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  // Live preview — debounced render through the real renderer.
  useEffect(() => {
    const t = setTimeout(() => {
      fetch("/api/campaigns/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subject, blocks: payloadBlocks() }) })
        .then((r) => (r.ok ? r.json() : { html: "" }))
        .then((d: { html?: string }) => setPreview(d.html ?? ""))
        .catch(() => {});
    }, 350);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [subject, blocks]);

  const addBlock = (type: EmailBlock["type"]) => { setBlocks((bs) => [...bs, { ...NEW_BLOCK[type](), _id: newId() } as EditorBlock]); dirty(); };
  const updateBlock = (bid: string, patch: Partial<EmailBlock>) => { setBlocks((bs) => bs.map((b) => (b._id === bid ? ({ ...b, ...patch } as EditorBlock) : b))); dirty(); };
  const removeBlock = (bid: string) => { setBlocks((bs) => bs.filter((b) => b._id !== bid)); dirty(); };
  // Drag the grip, hold it with the keyboard, or press ↑/↓ — ReorderableList
  // owns all three. Nothing goes to the server here: the blocks are the draft,
  // and the draft saves as one.
  const reorderBlocks = (next: EditorBlock[]) => {
    setBlocks(next);
    dirty();
  };
  const uploadImage = async (bid: string, file: File) => {
    const form = new FormData();
    form.append("image", file);
    const r = await fetch("/api/campaigns/images", { method: "POST", body: form });
    const d: { url?: string; error?: string } = await r.json().catch(() => ({}));
    if (d.url) updateBlock(bid, { url: d.url });
    else setMsg(d.error ?? "Image upload failed.");
  };

  // Persist the draft (create on first save, then update). Returns the id.
  const persist = async (): Promise<string | null> => {
    const body = JSON.stringify({ subject, blocks: payloadBlocks(), audienceKey: audienceKey || null, audienceMemberIds: audienceKey === "members" ? memberIds : undefined, category, testEmails: testTo, fromAddress: fromAddress || null, respectOptOut: audienceKey === "members" ? respectOptOut : true });
    const r = draftId
      ? await fetch(`/api/campaigns/${draftId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body })
      : await fetch("/api/campaigns", { method: "POST", headers: { "Content-Type": "application/json" }, body });
    const d = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!r.ok || !d.id) {
      setMsg(d.error ?? "Couldn't save the draft.");
      return null;
    }
    if (!draftId) {
      setDraftId(d.id);
      navigate(`/emails/${d.id}/edit`, { replace: true });
    }
    setUnsaved(false);
    return d.id;
  };

  const saveDraft = async () => {
    setSaving(true);
    setMsg(null);
    try {
      const savedId = await persist();
      if (savedId) setMsg("Draft saved.");
    } finally {
      setSaving(false);
    }
  };

  // Load a saved template's subject + blocks into the editor (replacing the
  // current content, with a confirm if there's anything to lose).
  const startFromTemplate = async (tid: string) => {
    if (!tid) return;
    if (
      (subject.trim() || blocks.length > 0) &&
      !(await confirm({
        title: "Replace what is in the editor with this template",
        facts: [
          subject.trim() ? `The subject “${subject.trim()}” goes.` : null,
          blocks.length > 0 && `${blocks.length} ${blocks.length === 1 ? "block goes" : "blocks go"}.`,
        ],
        confirmLabel: "Load the template",
        cancelLabel: "Keep what’s here",
      }))
    )
      return;
    const d = await fetch(`/api/campaigns/templates/${tid}`).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    if (!d?.template) { setMsg("Couldn't load that template."); return; }
    setSubject(d.template.subject ?? "");
    setBlocks((d.template.blocks ?? []).map((b: EmailBlock) => ({ ...b, _id: newId() }) as EditorBlock));
    dirty();
    setMsg(`Loaded “${d.template.name}”.`);
  };

  // Save the current subject + blocks as a reusable template (audience excluded).
  const saveAsTemplate = async () => {
    if (!subject.trim() && blocks.length === 0) { setMsg("Add a subject or content to save as a template."); return; }
    const name = await prompt({
      title: "Save as template",
      label: "Template name",
      submitLabel: "Save the template",
      cancelLabel: "Don’t save it",
      validate: (v) => (v ? null : "Give the template a name."),
    });
    if (name === null) return;
    const r = await fetch("/api/campaigns/templates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, subject, blocks: payloadBlocks() }) });
    const d = (await r.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!r.ok || !d.id) { setMsg(d.error ?? "Couldn't save the template."); return; }
    setMsg(`Saved template “${name}”.`);
    loadTemplates();
  };

  // Schedule the (saved) draft for a future send via pg-boss. Same gate as a live
  // send — you still test + approve first.
  const schedule = async () => {
    if (!scheduleFor) { setMsg("Pick a date and time to schedule."); return; }
    setScheduling(true);
    setMsg(null);
    try {
      const savedId = await persist();
      if (!savedId) return;
      const r = await fetch(`/api/campaigns/${savedId}/schedule`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ when: new Date(scheduleFor).toISOString() }) });
      const d = (await r.json().catch(() => ({}))) as { scheduledAt?: string; error?: string };
      if (!r.ok || !d.scheduledAt) { setMsg(d.error ?? "Couldn't schedule this send."); return; }
      setScheduledAt(d.scheduledAt);
      setMsg(`Scheduled to send ${shortDateTime(new Date(d.scheduledAt))}.`);
    } finally {
      setScheduling(false);
    }
  };
  const unschedule = async () => {
    if (!draftId) return;
    const r = await fetch(`/api/campaigns/${draftId}/schedule`, { method: "DELETE" });
    // A scheduled call says "Cancelled" in place of its schedule, and is not a
    // draft anybody can pick up here, so it gets no second message.
    if (r.ok) { setScheduledAt(null); setScheduleFor(""); setMsg(call ? null : "Schedule cancelled — it's a draft again."); }
    else setMsg("Couldn't cancel the schedule.");
  };
  const sendTest = async () => {
    if (!subject.trim() || !hasContent) { setMsg("Add a subject and content first."); return; }
    if (testTo.length === 0) { setMsg("Add at least one test recipient."); return; }
    setTesting(true);
    setMsg(null);
    try {
      const r = await fetch("/api/campaigns/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subject, blocks: payloadBlocks(), toEmails: testTo }) });
      const d: { ok?: boolean; reason?: string; to?: string } = await r.json();
      setTested(true);
      if (d.ok) setMsg(`Test sent to ${d.to}. Check it, then approve below.`);
      else setMsg("Couldn't send the test.");
    } finally {
      setTesting(false);
    }
  };

  const send = async () => {
    const who = `${audCount} ${audCount === 1 ? "person" : "people"}`;
    // No type-gate, unlike the two deletes that have one: the button behind this
    // is already dark until a test has been sent AND approved (`dispatchReady`),
    // so a third deliberate act would be gating a gate. What the dialog owes the
    // reader is the count and the audience it came from.
    if (
      !(await confirm({
        title: `Send “${subject.trim() || "this email"}” to ${who}`,
        facts: [`Audience: ${audName}.`, "Nothing recalls it."],
        tone: "primary",
        confirmLabel: `Send to ${who}`,
        cancelLabel: "Don’t send",
      }))
    )
      return;
    setSending(true);
    setMsg(null);
    try {
      const savedId = await persist();
      if (!savedId) return;
      const r = await fetch(`/api/campaigns/${savedId}/send`, { method: "POST" });
      const d = (await r.json().catch(() => ({}))) as { recipientCount?: number; error?: string };
      // 🛑 STAY ON THE DRAFT: THIS IS THE ONE WINDOW IN WHICH THE SEND CAN BE
      // STOPPED. The send opens on a COUNTDOWN (services/campaigns.ts) during
      // which nothing has been dispatched and Cancel is a clean undo back to a
      // draft. Navigating to a record page would take the person away from their
      // own draft at the moment the thing they might have spotted (the wrong
      // audience, a typo in the subject) is still free to fix.
      //
      // Staying put also means the editor still holds the draft in memory: an
      // undo lands the reader back on the composer with their words in it,
      // rather than on a record for a campaign that no longer exists.
      if (r.ok) await refreshSends();
      else setMsg(d.error ?? "Couldn't send the campaign.");
    } finally {
      setSending(false);
    }
  };

  /** Individuals are counted from the ids in the picker, so that send is not
   *  waiting on the audience fetch. Every other audience is. */
  const countKnown = audienceKey === "members" || !audienceError;
  const dispatchReady = tested && approved && hasContent && subject.trim().length > 0 && audienceKey !== "" && audienceKey !== EVENT_PENDING && countKnown;
  const canSend = dispatchReady && !sending;
  const canSchedule = dispatchReady && scheduleFor !== "" && !scheduling;

  if (loading) return <div className="px-7 py-10 text-ui-sm text-foreground-subtle">Loading…</div>;

  // 🛑 NOTHING EDITABLE FOR AN ID WHOSE DRAFT DID NOT ARRIVE. The composer's
  // save target is `draftId`, which is this id whether or not the fetch landed —
  // so rendering the form here is offering to overwrite a draft nobody can see.
  if (draftError)
    return (
      <div className="px-7 py-10">
        <LoadError message={draftError} className="text-ui text-danger" />
        <button type="button" className="mt-2 text-ui-sm text-primary underline-offset-2 hover:underline" onClick={() => navigate("/emails")}>
          ← Back to emails
        </button>
      </div>
    );

  // 🛑 AN ISSUE'S OR A CONFERENCE'S SCHEDULED EMAIL IS SHOWN, NOT EDITED. Its
  // words are the template's, poured again when it sends, so an edit here
  // would be silently lost on the day. It says where it is set and keeps the
  // one click that stops it; the service refuses a save too (`saveDraft`).
  if (call) {
    const ownerPath = call.kind === "journal" ? `/journal/issues/${call.ownerId}?tab=emails` : `/events/${call.ownerId}?tab=emails`;
    const opensOwner = call.kind === "journal" ? roleCan(me.roles, "journal", "read") : roleCanEvent(me.roles, call.ownerCategory, "read");
    return (
      <div className="px-7 py-6">
        <div className="mb-4 text-ui-xs text-foreground-subtle">
          <span className="mono">
            Emails /{" "}
            <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/emails")}>← back</button>{" "}
            / <span className="text-foreground">Scheduled email</span>
          </span>
        </div>
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="flex min-w-0 flex-col gap-3">
            <h1 className="font-serif text-ui-page font-semibold leading-tight">{subject}</h1>
            {/* tnum: Inter Tight kerns "7." so tightly at this size that an issue
                number such as 37.1 reads as 371. */}
            <p className="tnum text-ui-sm text-foreground-subtle">
              Scheduled from{" "}
              {opensOwner ? (
                <Link to={ownerPath} className="text-primary underline-offset-2 hover:underline">{call.ownerLabel}</Link>
              ) : (
                <span className="text-foreground">{call.ownerLabel}</span>
              )}
              {canOpenSystemEmail(me.roles) && (
                <>
                  {" · "}
                  <Link to={systemEmailPath(call.systemEmailKey)} className="text-primary underline-offset-2 hover:underline">Wording</Link>
                </>
              )}
            </p>
            <div className="border-t border-border pt-3 text-ui-xs">
              {scheduledAt ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>Scheduled to send {shortDateTime(new Date(scheduledAt))}.</span>
                  <button type="button" className="inline-flex min-h-11 items-center text-foreground-subtle underline-offset-2 hover:text-primary hover:underline pointer-fine:min-h-0" onClick={unschedule}>Cancel schedule</button>
                </div>
              ) : (
                <span>Cancelled. It will not send.</span>
              )}
            </div>
            {msg && <p className="text-ui-sm text-primary">{msg}</p>}
          </div>
          <div className="min-w-0 lg:sticky lg:top-4 lg:self-start">
            <PreviewPane html={preview} width={previewWidth} setWidth={setPreviewWidth} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="px-7 py-6">
      <div className="mb-4 text-ui-xs text-foreground-subtle">
        <span className="mono">
          Emails /{" "}
          <button type="button" className="inline-flex min-h-11 items-center text-foreground underline-offset-2 hover:underline pointer-fine:min-h-0" onClick={() => navigate("/emails")}>← back</button>{" "}
          {/* The record's own name, as every other crumb gives it (a sent
              campaign's, an event's): the subject, once it is a draft. */}
          / <span className="text-foreground">{draftId ? subject.trim() || "Untitled draft" : "New campaign"}</span>
        </span>
      </div>

      {/* 🛑 `min-w-0` ON BOTH COLUMNS, AND IT IS NOT TIDYING. A grid item's
          automatic minimum size is its MIN-CONTENT width, so each column pushes
          the track out to the widest thing inside it (the sender `<select>`, the
          600px preview iframe) and the editor scrolls sideways at phone width.
          `min-width: 0` lets the track be the screen; the select honours its
          `width: 100%`, and the preview scrolls inside its own `overflow-x-auto`
          box, which is what that box is for. */}
      <div className="grid gap-6 lg:grid-cols-2">
        {/* ── Left: the form ── */}
        <div className="flex min-w-0 flex-col gap-4">
          <label className="flex flex-col gap-1">
            <span className={lbl}>Audience</span>
            {/* No note: the options in the select name themselves. */}
            <select className={inputCls} value={audienceKey.startsWith(EVENT_PENDING) ? EVENT_PENDING : audienceKey} onChange={(e) => {
              const next = e.target.value;
              setAudienceKey(next);
              // Individuals default the category to a direct message and a past
              // event to Events. Only a category we set moves; a deliberate one stays.
              if (category === categoryFor(audienceKey)) setCategory(categoryFor(next));
              dirty();
            }}>
              <option value="" disabled>Choose an audience…</option>
              {audiences.some((a) => a.kind === "view") && (
                <optgroup label="Saved views">
                  {audiences.filter((a) => a.kind === "view").map((a) => (
                    <option key={a.key} value={a.key}>{audienceLabel(a)}</option>
                  ))}
                </optgroup>
              )}
              <optgroup label="Or">
                {eventAuds.length > 0 && <option value={EVENT_PENDING}>Booked an event…</option>}
                <option value="members">Choose individuals…</option>
              </optgroup>
            </select>
            {audienceKey.startsWith(EVENT_PENDING) && (
              <select aria-label="Event" className={`${inputCls} mt-1.5`} value={audienceKey === EVENT_PENDING ? "" : audienceKey} onChange={(e) => { setAudienceKey(e.target.value); dirty(); }}>
                <option value="" disabled>Choose an event…</option>
                {([["Conferences", true], ["Other events", false]] as const).map(([label, conference]) => {
                  const group = eventAuds.filter((a) => a.event?.conference === conference);
                  return group.length > 0 && (
                    <optgroup key={label} label={label}>
                      {group.map((a) => (
                        <option key={a.key} value={a.key}>{audienceLabel({ name: `${a.event?.title} · ${a.event ? shortDate(new Date(a.event.startsAt)) : ""}`, count: a.count })}</option>
                      ))}
                    </optgroup>
                  );
                })}
              </select>
            )}
            {audienceKey === "members" && (
              <div className={`${pillBoxCls} mt-1.5`}>
                {memberIds.map((mid) => {
                  const m = chosen.get(mid);
                  return (
                    <Chip key={mid} onRemove={() => { setMemberIds((ids) => ids.filter((x) => x !== mid)); dirty(); }} removeLabel={m ? `Remove ${m.name}` : "Remove recipient"}>
                      {m ? m.name : mid}
                    </Chip>
                  );
                })}
                <PersonPicker
                  exclude={(m) => memberIds.includes(m.id)}
                  onPick={(p) => { setChosen((prev) => new Map(prev).set(p.id, p)); setMemberIds((ids) => (ids.includes(p.id) ? ids : [...ids, p.id])); dirty(); }}
                  clearOnPick
                  ariaLabel="Add a recipient"
                  placeholder="+ Add a member…"
                  inputClassName="w-full bg-transparent px-1 py-1 text-ui-xs text-foreground placeholder:text-foreground-subtle focus:outline-none"
                />
              </div>
            )}
            {audienceKey === "members" && (
              <div className="mt-1.5 flex flex-col gap-1">
                <label className="flex items-start gap-2 text-ui-xs text-foreground">
                  <input type="checkbox" className="mt-0.5" checked={respectOptOut} onChange={(e) => { setRespectOptOut(e.target.checked); dirty(); }} />
                  <span>Respect unsubscribes</span>
                </label>
                <span className="text-ui-xs text-foreground-subtle">
                  {respectOptOut
                    ? "On by default. People who have opted out of marketing (or this category) are skipped."
                    : "Off — this send ignores marketing opt-outs. Use only for essential notices, like a renewal or payment reminder, that must reach everyone you picked. Bounced and complained addresses are still skipped."}
                </span>
              </div>
            )}
          </label>
          {/* 🛑 OUTSIDE THE `<label>`, deliberately. This whole block is one
              wrapping label, so anything inside it joins the select's accessible
              name — a screen reader would announce the picker as "Audience
              Couldn't load the audiences: HTTP 500". Beneath it, it is read
              after the control it explains, which is where it belongs. */}
          {(audienceError || membersError) && (
            <div className="-mt-3">
              <LoadError message={audienceError} />
              <LoadError message={membersError} />
            </div>
          )}

          {/* 🛑 NO NOTE UNDER THE PICKER: the NUMBER carries it. Changing the
              category moves the figure on the send button, which is the mechanism
              happening in front of the reader rather than a sentence about it
              (docs/copy-style.md: under or beside a control, NOTHING). The
              "Respect unsubscribes" tick-box above already says of itself what the
              opt-out-ignoring branch would. */}
          <label className="flex flex-col gap-1">
            <span className={lbl}>Category</span>
            <select className={inputCls} value={category} onChange={(e) => { setCategory(e.target.value as EmailCategory); dirty(); }}>
              {CAMPAIGN_CATEGORIES.map((c) => (
                <option key={c.key} value={c.key}>{c.label}</option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className={lbl}>From</span>
            <select className={inputCls} value={fromAddress} onChange={(e) => { setFromAddress(e.target.value); dirty(); }}>
              <option value="">{DEFAULT_SENDER.label} (default) · {DEFAULT_SENDER.address}</option>
              {EMAIL_SENDERS.map((s) => (
                <option key={s.address} value={s.address}>{s.label} · {s.address}</option>
              ))}
            </select>
          </label>

          <label className="flex flex-col gap-1">
            <span className={lbl}>Subject</span>
            <input className={inputCls} value={subject} onChange={(e) => { setSubject(e.target.value); dirty(); }} placeholder="e.g. June newsletter" />
          </label>

          <div>
            {/* Wraps, and the picker shrinks. "Content" and the two template
                controls are too wide side by side at phone width: the template names
                set the `<select>`'s min-content width. */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className={lbl}>Content</span>
              <div className="flex min-w-0 items-center gap-2">
                {templates.length > 0 && (
                  <select
                    aria-label="Start from a saved template"
                    className={`${inputCls} w-auto min-w-0 max-w-full`}
                    value=""
                    // Snapped back to the placeholder before anything is asked:
                    // this is an action picker, not a setting, and the confirm
                    // below it is async — a cancelled one re-renders nothing, so
                    // the box would otherwise sit on the template that was NOT
                    // loaded. Same shape as the bulk-action pickers in
                    // ArticlesList.
                    onChange={(e) => { const tid = e.target.value; e.target.value = ""; void startFromTemplate(tid); }}
                  >
                    <option value="">Start from template…</option>
                    {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                )}
                <button type="button" onClick={saveAsTemplate} className="btn btn-ghost shrink-0 whitespace-nowrap px-2.5 py-1 text-ui-xs">Save as template</button>
              </div>
            </div>
            <LoadError message={templatesError} className="mt-1 block text-ui-xs text-danger" />
            <div className="mt-1.5 flex flex-col gap-2">
              <ReorderableList
                items={blocks}
                keyOf={(b) => b._id}
                nameOf={(b) => BLOCK_LABEL[b.type] ?? b.type}
                onReorder={reorderBlocks}
                rowAs="div"
                rowClassName="rounded border border-border bg-surface p-2.5"
              >
                {(b, ctl) => (
                  <BlockEditor block={b} grip={ctl.grip} arrows={ctl.arrows} onChange={(patch) => updateBlock(b._id, patch)} onRemove={() => removeBlock(b._id)} onUpload={(file) => uploadImage(b._id, file)} />
                )}
              </ReorderableList>
              {blocks.length === 0 && <p className="rounded border border-dashed border-border px-3 py-4 text-center text-ui-xs text-foreground-subtle">No blocks yet — add one below.</p>}
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {([["text", "Text"], ["heading", "Heading"], ["image", "Image"], ["imageText", "Image + text"], ["callout", "Callout"], ["button", "Button"], ["divider", "Divider"]] as const).map(([t, label]) => (
                <button key={t} type="button" onClick={() => addBlock(t)} className="btn btn-ghost px-2.5 py-1 text-ui-xs">+ {label}</button>
              ))}
            </div>
          </div>

          {/* Test recipients — saved with the draft, so they persist between sessions.
              The picker itself is the shared SendTestTo (see its header): system
              emails send a different email through the same control. */}
          <div className="border-t border-border pt-4">
            <SendTestTo
              recipients={testTo}
              onChange={(next) => { setTestTo(next); dirty(); }}
              meEmail={me.email}
              onSend={sendTest}
              sending={testing}
              disabled={!hasContent}
              // "(s)" is a form to fill in, not a label. The picker above it
              // already shows who the test goes to, so the button says the act
              // and lets the list say the number.
              sendLabel={tested ? "Send another test" : "Send a test"}
            />

            {/* Approval gate for the live send. */}
            <label className={`mt-3 flex items-center gap-2 text-ui-xs ${tested ? "text-foreground" : "text-foreground-subtle"}`}>
              <input type="checkbox" checked={approved} disabled={!tested} onChange={(e) => setApproved(e.target.checked)} />
              I’ve checked the test and approve this send
            </label>

            {/* 🛑 WHILE THIS CAMPAIGN IS SENDING, THE STATUS AREA IS WHERE THE
                BUTTONS WERE — the same component, the same words and the same
                controls as the header ring's panel (SendProgress.tsx). Two
                reasons it REPLACES them rather than sitting above them: a second
                press of "Send live email" during the countdown would be a
                second send of the same campaign, and Save Draft would PATCH a
                campaign that is no longer a draft. An undo puts them both back,
                because `liveSend` goes null the moment the campaign is a draft
                again. */}
            {liveSend ? (
              <div className="mt-3">
                <SendStatusArea send={liveSend} />
              </div>
            ) : (
            <>
            {/* Two actions here: save · go live. The test button sits with the
                recipients it sends to, so the column reads in the order the work
                happens: pick who → send test → approve → go live. */}
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              <button type="button" className="btn btn-ghost px-3 py-2.5 text-ui-sm" disabled={saving} onClick={saveDraft}>
                {saving ? "Saving…" : "Save draft"}
              </button>
              {/* The count is the authorisation, so the button states it only
                  when it is known: an unknown count never sits under the press. */}
              <button type="button" className="btn btn-primary px-3 py-2.5 text-ui-sm" disabled={!canSend} onClick={send}>
                {sending ? "Sending…" : countKnown ? `Send live email to ${audCount} ${audCount === 1 ? "person" : "people"}` : "Send live email"}
              </button>
            </div>

            {/* Or schedule the same send for later — same test + approve gate. */}
            <div className="mt-3 border-t border-border pt-3">
              {scheduledAt ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs">
                  <span>Scheduled to send {shortDateTime(new Date(scheduledAt))}.</span>
                  <button type="button" className="inline-flex min-h-11 items-center text-foreground-subtle underline-offset-2 hover:text-primary hover:underline pointer-fine:min-h-0" onClick={unschedule}>Cancel schedule</button>
                </div>
              ) : (
                <div className="flex flex-wrap items-end gap-2">
                  <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
                    Or schedule it for later
                    <input type="datetime-local" className={inputCls} value={scheduleFor} onChange={(e) => setScheduleFor(e.target.value)} />
                  </label>
                  <button type="button" className="btn btn-ghost px-3 py-2 text-ui-sm" disabled={!canSchedule} onClick={schedule}>
                    {scheduling ? "Scheduling…" : "Schedule send"}
                  </button>
                </div>
              )}
            </div>
            </>
            )}
            {msg && <p className="mt-2 text-ui-sm text-primary">{msg}</p>}
          </div>
        </div>

        {/* ── Right: live preview ──
            It renders through /api/campaigns/preview, which calls the SAME
            renderCampaign the send calls. That is deliberate and worth keeping:
            a separately styled preview drifts within a month and then teaches
            staff the wrong thing about what they are sending.

            The WIDTH TOGGLE is the design's (Rev B §16). 600 is the email
            convention every client honours; 350 is the phone. Those are the two
            things staff are actually composing for, so it is a switch between
            them rather than one guessed width. */}
        <div className="min-w-0 lg:sticky lg:top-4 lg:self-start">
          <PreviewPane html={preview} width={previewWidth} setWidth={setPreviewWidth} />
        </div>
      </div>
      {confirmDialog}
      {promptDialog}
    </div>
  );
}

/** The email as it will arrive, at the two widths staff compose for. Shared by
 *  the composer and a scheduled call's read-only view. */
function PreviewPane({ html, width, setWidth }: { html: string; width: 600 | 350; setWidth: (w: 600 | 350) => void }) {
  return (
    <>
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <span className={lbl}>Preview</span>
        <div className="flex items-center gap-1">
          {([[600, "Desktop 600"], [350, "Phone 350"]] as const).map(([w, label]) => (
            <button
              key={w}
              type="button"
              aria-pressed={width === w}
              onClick={() => setWidth(w)}
              className={`inline-flex min-h-11 items-center rounded border px-2 py-0.5 text-ui-xs pointer-fine:min-h-0 ${width === w ? "border-primary bg-accent text-foreground" : "border-[var(--border-control)] text-foreground-muted hover:border-foreground-subtle"}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {/* The iframe is the email's own viewport, so it is sized in CSS pixels
          rather than stretched: at 350 the media query in the frame fires and
          staff see the phone layout, which is the point of the toggle.
          🛑 allow-same-origin, NOT sandbox="": SystemEmailPage's reason. A
          fully sandboxed frame has an opaque origin, its logo fetch is
          refused, and the preview showed the logo mark as a broken image.
          No allow-scripts: the HTML is our own renderer's and runs nothing. */}
      {/* Start-aligned with the frame centred by its own margins: a centred
          flex child wider than a phone overflows to the LEFT too, and scrolling
          cannot reach past 0. Focusable so a keyboard can scroll it. */}
      <div
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll region a keyboard must reach (axe scrollable-region-focusable)
        tabIndex={0}
        role="region"
        aria-label="Email preview"
        className="flex justify-start overflow-x-auto rounded border border-border bg-[#e9e5df] p-3"
      >
        <iframe
          title="Email preview"
          srcDoc={html}
          sandbox="allow-same-origin"
          style={{ width, minWidth: width }}
          className="mx-auto h-[620px] shrink-0 border-0 bg-white"
        />
      </div>
    </>
  );
}

// One block's editor row, by type. ReorderableList draws the card itself — the
// block is a row in an ordered list, so the grip and the arrows arrive from
// there rather than being hand-written here for the third time.
function BlockEditor({ block, grip, arrows, onChange, onRemove, onUpload }: { block: EmailBlock; grip: ReactNode; arrows: ReactNode; onChange: (patch: Partial<EmailBlock>) => void; onRemove: () => void; onUpload: (file: File) => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <div className="mb-1.5 flex items-center justify-between">
        <span className="flex items-center gap-1">
          {grip}
          <span className="kicker">{BLOCK_LABEL[block.type] ?? block.type}</span>
        </span>
        <span className="flex items-center gap-1">
          {arrows}
          <button type="button" onClick={onRemove} aria-label="Remove block" className="px-1 text-ui-xs text-foreground-subtle hover:text-primary">✕</button>
        </span>
      </div>
      {block.type === "text" && (
        // The example value shows how a link is written; nothing under it.
        <textarea
          aria-label="Paragraph text"
          className={`${inputCls} min-h-20`}
          value={block.text}
          onChange={(e) => onChange({ text: e.target.value })}
          placeholder="e.g. Booking is open. [Book your place](https://…)"
        />
      )}
      {block.type === "callout" && (
        <div className="flex flex-col gap-1">
          <textarea className={`${inputCls} min-h-16`} value={block.text} onChange={(e) => onChange({ text: e.target.value })} placeholder="Highlighted note (e.g. Event Details, a certificate notice)…" />
          {/* The preview beside this shows the filled box, and the Text
              block's example shows how a link is written. */}
        </div>
      )}
      {block.type === "imageText" && (
        <div className="flex flex-col gap-1.5">
          {/* The picture and its button are the drop box. */}
          <div data-file-drop ref={fileDropRef} className="file-drop-quiet flex flex-col gap-1.5">
            {block.url ? (
              <img src={block.url} alt={block.alt ?? ""} className="max-h-32 w-auto rounded border border-border object-contain" />
            ) : (
              <div className="rounded border border-dashed border-border px-3 py-4 text-center text-ui-xs text-foreground-subtle">No image yet</div>
            )}
            <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onUpload(f); }} />
            <div className="flex items-center gap-1.5">
              <button type="button" onClick={() => fileRef.current?.click()} className="btn btn-ghost px-2.5 py-1 text-ui-xs">{block.url ? "Replace image" : "↑ Upload image"}</button>
              {/* No image-side control. Design Rev B §15 removed the choice:
                  image + text is always stacked, image first, full bleed. A phone
                  unstacks it anyway, so left/right was a decision staff made that
                  most readers never saw. */}
            </div>
          </div>
          <textarea className={`${inputCls} min-h-20`} value={block.text} onChange={(e) => onChange({ text: e.target.value })} placeholder="Text below the image…" />
        </div>
      )}
      {block.type === "heading" && <input className={inputCls} value={block.text} onChange={(e) => onChange({ text: e.target.value })} placeholder="Section heading…" />}
      {block.type === "button" && (
        <div className="grid gap-1.5 sm:grid-cols-2">
          <input className={inputCls} value={block.label} onChange={(e) => onChange({ label: e.target.value })} placeholder="Button label" />
          <input className={inputCls} value={block.url} onChange={(e) => onChange({ url: e.target.value })} placeholder="https://…" />
        </div>
      )}
      {block.type === "image" && (
        <div className="flex flex-col gap-1.5">
          <div data-file-drop ref={fileDropRef} className="file-drop-quiet flex flex-col gap-1.5">
            {block.url ? (
              <img src={block.url} alt={block.alt ?? ""} className="max-h-32 w-auto rounded border border-border object-contain" />
            ) : (
              <div className="rounded border border-dashed border-border px-3 py-4 text-center text-ui-xs text-foreground-subtle">No image yet</div>
            )}
            <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onUpload(f); }} />
            <div className="flex gap-1.5">
              <button type="button" onClick={() => fileRef.current?.click()} className="btn btn-ghost px-2.5 py-1 text-ui-xs">{block.url ? "Replace image" : "↑ Upload image"}</button>
            </div>
          </div>
          <input className={inputCls} value={block.caption ?? ""} onChange={(e) => onChange({ caption: e.target.value })} placeholder="Caption" />
          <input className={inputCls} value={block.href ?? ""} onChange={(e) => onChange({ href: e.target.value })} placeholder="https://…" />
        </div>
      )}
      {block.type === "divider" && <div className="border-t border-border" />}
    </>
  );
}
