import { useRef, useState } from "react";

import type { EventPersonCard, PendingPhoto } from "../data";
import { Dialog } from "../Dialog";
import { Trash } from "../icons";
import { avatarColors, initialsFromName } from "../../lib/avatar";
import { fileDropRef } from "../../lib/file-drop";
import { shortDate } from "../../lib/format";
import { cropPhoto } from "../../lib/photo-crop";
import { inputCls, lbl } from "../field-styles";
import type { EventImage } from "./PicturePicker";
import { SpeakerEmail } from "./SpeakerEmail";

/**
 * A card for each speaker and host picked from People: the name this event
 * bills them under, their photo, a short paragraph, and a preview of what the
 * event page will show. The Speakers and Hosts sections of the Details form
 * each draw their own (DetailsTab.tsx), so a person is chosen and edited in
 * one place.
 *
 * 🛑 THE PHOTO IS THE PERSON'S, NOT THE EVENT'S. It is their speaker photo:
 * saving it saves it to them, and it is there at every other event they speak
 * at or host. The paragraph is theirs too: one speaker bio per person, shown
 * the same at every event, and an edit here saves to the person. Only the name
 * is this event's; left empty it is the record's name.
 *
 * 🛑 THE PHOTO CHOICE WAITS FOR SAVE, like every other field here. It is held
 * on the card as `pendingPhoto` and applied by EventDetail's saveDetails once
 * the event holds the person (the server takes a photo only for somebody
 * billed on an event the organiser may edit). So a person just added can be
 * given a photo at once, and Cancel throws the choice away with the rest.
 *
 * The three choices (28 Nov 2026): initials; their profile photo, only
 * when they have one and only on the organiser's confirmation that they have
 * the person's permission (recorded on the person: who and when); or an upload,
 * through the site's one person-photo crop (lib/photo-crop.ts).
 */

export type CardPerson = { memberId: string; recordName: string };

export const emptyCard = (p: CardPerson): EventPersonCard => ({
  memberId: p.memberId,
  recordName: p.recordName,
  shownName: "",
  bio: "",
  photoUrl: null,
  initials: initialsFromName(p.recordName),
  profilePhotoUrl: null,
  photoSource: "initials",
  permissionBy: null,
  permissionAt: null,
});

type Choice = EventPersonCard["photoSource"];

/** The choice as the card stands, unsaved one first. */
export const choiceOf = (c: EventPersonCard): Choice => c.pendingPhoto?.kind ?? c.photoSource;

/** The picture the card shows for that choice, or null for initials. */
export function shownPhoto(c: EventPersonCard): string | null {
  const p = c.pendingPhoto;
  if (!p) return c.photoUrl;
  if (p.kind === "upload") return p.previewUrl;
  if (p.kind === "profile") return c.profilePhotoUrl;
  return null;
}

/** The photo, or the person's initials in a circle where there is none. */
export function Face({ photoUrl, initials, seed, className }: { photoUrl: string | null; initials: string; seed: string; className: string }) {
  if (photoUrl) return <img src={photoUrl} alt="" className={`${className} shrink-0 rounded-full bg-recessed object-cover`} />;
  const { bg, fg } = avatarColors(seed);
  return (
    <span aria-hidden="true" data-initials className={`${className} inline-flex shrink-0 select-none items-center justify-center rounded-full font-serif font-semibold`} style={{ background: bg, color: fg }}>
      {initials}
    </span>
  );
}

/** The red bin, on the right of the card or row it takes off (docs/design-implementation.md, "Photos of people"). */
export function RemoveButton({ label, onClick, className = "" }: { label: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      className={`inline-flex size-11 shrink-0 items-center justify-center rounded text-bad hover:bg-surface-hover pointer-fine:size-8 ${className}`}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Trash />
    </button>
  );
}

function Preview({ name, bio, photoUrl, initials, seed }: { name: string; bio: string; photoUrl: string | null; initials: string; seed: string }) {
  return (
    <div className="self-start rounded border border-border bg-surface p-3">
      <div className="kicker mb-2">As visitors see it</div>
      <div className="flex items-start gap-3">
        <Face photoUrl={photoUrl} initials={initials} seed={seed} className="h-16 w-16 text-[1.5rem]" />
        <div className="min-w-0">
          <div className="text-[1.125rem] text-foreground">{name}</div>
          {bio
            .split("\n\n")
            .filter(Boolean)
            .map((para, i) => (
              <p key={i} className="mt-1.5 whitespace-pre-line text-ui-sm leading-[1.6] text-foreground">
                {para}
              </p>
            ))}
        </div>
      </div>
    </div>
  );
}


/**
 * The photo control: the circle as it will show, and the three choices.
 * Exported for the shot scripts and tests that drive it by role.
 */
export function PhotoChoice({ card, onChange }: { card: EventPersonCard; onChange: (c: EventPersonCard) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const choice = choiceOf(card);
  const name = card.recordName;

  const pend = (pendingPhoto: PendingPhoto | undefined) => {
    if (card.pendingPhoto?.kind === "upload") URL.revokeObjectURL(card.pendingPhoto.previewUrl);
    onChange({ ...card, pendingPhoto });
  };
  /** Back to what is saved, when the choice matches it; otherwise the new one waits for Save. */
  const choose = (p: PendingPhoto) => pend(p.kind !== "upload" && p.kind === card.photoSource ? undefined : p);

  const takeFile = async (file: File) => {
    setError(null);
    try {
      const blob = await cropPhoto(file, { title: `Position the photo of ${name}`, useLabel: "Use this photo" });
      if (blob) pend({ kind: "upload", blob, previewUrl: URL.createObjectURL(blob) });
    } catch {
      setError("That file isn’t a photo this browser can read. Use a JPEG, PNG or WebP.");
    }
  };

  const option = (value: Choice, text: string, onPick: () => void) => (
    <button
      type="button"
      role="radio"
      aria-checked={choice === value}
      className={`min-h-11 rounded border px-3 text-ui-sm pointer-fine:min-h-8 ${choice === value ? "border-primary bg-accent text-foreground" : "border-[var(--border-control)] bg-surface text-foreground-muted hover:border-foreground-subtle"}`}
      onClick={onPick}
    >
      {text}
    </button>
  );

  return (
    <div>
      <span className={lbl} id={`photo-${card.memberId}`}>
        Photo
      </span>
      <div data-file-drop ref={fileDropRef} className="mt-1 flex flex-wrap items-center gap-3 rounded border border-dashed border-border bg-recessed px-3 py-2">
        <Face photoUrl={shownPhoto(card)} initials={card.initials} seed={card.memberId} className="h-14 w-14 text-[1.25rem]" />
        <div role="radiogroup" aria-labelledby={`photo-${card.memberId}`} className="flex flex-wrap gap-1.5">
          {option("initials", "Initials", () => choose({ kind: "initials" }))}
          {card.profilePhotoUrl &&
            option("profile", "Profile photo", () => {
              if (choice === "profile") return;
              setAgreed(false);
              setConfirming(true);
            })}
          {option("upload", choice === "upload" ? "Uploaded photo" : "Upload a photo", () => input.current?.click())}
        </div>
        {choice === "upload" && (
          <button type="button" className="min-h-11 text-ui-sm text-primary hover:underline pointer-fine:min-h-0" onClick={() => input.current?.click()}>
            Replace
          </button>
        )}
        <input
          ref={input}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="sr-only"
          tabIndex={-1}
          aria-label={`Photo of ${name}`}
          onChange={(ev) => {
            const f = ev.target.files?.[0];
            ev.target.value = "";
            if (f) void takeFile(f);
          }}
        />
      </div>
      {choice === "profile" && !card.pendingPhoto && card.permissionBy && card.permissionAt && (
        <p className="mt-1 text-ui-xs text-foreground-subtle">
          Permission confirmed by {card.permissionBy}, {shortDate(new Date(card.permissionAt))}
        </p>
      )}
      {error && <p className="mt-1 text-ui-xs text-bad">{error}</p>}
      <Dialog
        open={confirming}
        onClose={() => setConfirming(false)}
        title={`Use ${name}’s profile photo`}
        actions={
          <>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!agreed}
              onClick={() => {
                setConfirming(false);
                choose({ kind: "profile" });
              }}
            >
              Use the profile photo
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setConfirming(false)}>
              Keep the current one
            </button>
          </>
        }
      >
        <div className="flex items-center gap-4">
          <Face photoUrl={card.profilePhotoUrl} initials={card.initials} seed={card.memberId} className="h-20 w-20 text-[1.5rem]" />
          <label className="flex items-start gap-2 text-ui-sm">
            <input type="checkbox" className="mt-1" checked={agreed} onChange={(ev) => setAgreed(ev.target.checked)} />
            <span>{name} has given permission for this photo to be used on events</span>
          </label>
        </div>
      </Dialog>
    </div>
  );
}

/**
 * A guest speaker's photo: Initials, or an upload through the same crop. A
 * guest has no record and so no profile photo to offer. The cropped square goes
 * into the picture library at once (the guest's row holds only its id) and the
 * row is saved with the rest of the form.
 */
export function GuestPhotoChoice({
  name,
  seed,
  image,
  onUploaded,
  onClear,
}: {
  name: string;
  seed: string;
  image: EventImage | undefined;
  onUploaded: (image: EventImage) => void;
  onClear: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const who = name.trim() || "the speaker";
  const uploaded = image != null;

  const takeFile = async (file: File) => {
    setError(null);
    let blob: Blob | null;
    try {
      blob = await cropPhoto(file, { title: `Position the photo of ${who}`, useLabel: "Use this photo" });
    } catch {
      setError("That file isn’t a photo this browser can read. Use a JPEG, PNG or WebP.");
      return;
    }
    if (!blob) return;
    setBusy(true);
    try {
      const body = new FormData();
      body.append("file", new File([blob], `${who} photo.jpg`, { type: blob.type || "image/jpeg" }));
      const r = await fetch("/api/events/images", { method: "POST", body });
      const d = (await r.json()) as (EventImage & { error?: string }) | { error: string };
      if (!r.ok || !("id" in d)) throw new Error(("error" in d && d.error) || "Upload failed.");
      onUploaded(d);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed.");
    } finally {
      setBusy(false);
    }
  };

  const option = (checked: boolean, text: string, onPick: () => void) => (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={busy}
      className={`min-h-11 rounded border px-3 text-ui-sm pointer-fine:min-h-8 ${checked ? "border-primary bg-accent text-foreground" : "border-[var(--border-control)] bg-surface text-foreground-muted hover:border-foreground-subtle"}`}
      onClick={onPick}
    >
      {text}
    </button>
  );

  return (
    <div>
      <span className={lbl} id={`guest-photo-${seed}`}>
        Photo
      </span>
      <div data-file-drop ref={fileDropRef} className="mt-1 flex flex-wrap items-center gap-3 rounded border border-dashed border-border bg-recessed px-3 py-2">
        <Face photoUrl={image?.url ?? null} initials={initialsFromName(name) || "?"} seed={seed} className="h-14 w-14 text-[1.25rem]" />
        <div role="radiogroup" aria-labelledby={`guest-photo-${seed}`} className="flex flex-wrap gap-1.5">
          {option(!uploaded, "Initials", onClear)}
          {option(uploaded, busy ? "Uploading…" : uploaded ? "Uploaded photo" : "Upload a photo", () => input.current?.click())}
        </div>
        {uploaded && (
          <button type="button" className="min-h-11 text-ui-sm text-primary hover:underline pointer-fine:min-h-0" onClick={() => input.current?.click()}>
            Replace
          </button>
        )}
        <input
          ref={input}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          className="sr-only"
          tabIndex={-1}
          aria-label={`Photo of ${who}`}
          onChange={(ev) => {
            const f = ev.target.files?.[0];
            ev.target.value = "";
            if (f) void takeFile(f);
          }}
        />
      </div>
      {error && <p className="mt-1 text-ui-xs text-bad">{error}</p>}
    </div>
  );
}

/** One linked member's card. `alsoSpeaks`: a host who is in Speakers too, edited there. */
export function PersonCard({
  eventId,
  onRecord,
  card,
  onChange,
  removeLabel,
  onRemove,
}: {
  eventId: string;
  onRecord: boolean;
  card: EventPersonCard;
  onChange: (c: EventPersonCard) => void;
  removeLabel: string;
  onRemove: () => void;
}) {
  const shown = card.shownName.trim() || card.recordName;
  return (
    <div className="rounded border border-border p-3" data-person-card={card.memberId}>
      <div className="mb-2 flex items-start justify-between gap-3">
        <span className="pt-1 text-ui font-medium text-foreground">{card.recordName}</span>
        <RemoveButton label={removeLabel} onClick={onRemove} className="-mr-2 -mt-2 pointer-fine:-mr-1 pointer-fine:-mt-1" />
      </div>
      <SpeakerEmail eventId={eventId} memberId={card.memberId} onRecord={onRecord} />
      <div className="grid gap-4 md:grid-cols-[1fr_1fr]">
        <div className="flex min-w-0 flex-col gap-3">
          <label className="flex flex-col gap-1">
            <span className={lbl}>Name on this event</span>
            <input className={inputCls} aria-label={`Name on this event for ${card.recordName}`} value={card.shownName} placeholder={card.recordName} maxLength={200} onChange={(ev) => onChange({ ...card, shownName: ev.target.value })} />
          </label>
          <PhotoChoice card={card} onChange={onChange} />
          <label className="flex flex-col gap-1">
            <span className={lbl}>About</span>
            <textarea className={`${inputCls} min-h-[110px] px-2 py-1.5 text-ui-sm`} aria-label={`About ${card.recordName}`} value={card.bio} maxLength={4000} onChange={(ev) => onChange({ ...card, bio: ev.target.value })} />
          </label>
        </div>
        <Preview name={shown} bio={card.bio} photoUrl={shownPhoto(card)} initials={card.initials} seed={card.memberId} />
      </div>
    </div>
  );
}

/** A host whose card is in Speakers (or who is billed as a guest speaker): their name and the bin, nothing to edit twice. */
export function PersonRow({ name, note, removeLabel, onRemove, face }: { name: string; note: string; removeLabel: string; onRemove: () => void; face: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded border border-border px-3 py-2" data-person-row>
      <div className="flex min-w-0 items-center gap-3">
        {face}
        <span className="text-ui-sm text-foreground">{name}</span>
        <span className="tag">{note}</span>
      </div>
      <RemoveButton label={removeLabel} onClick={onRemove} />
    </div>
  );
}
