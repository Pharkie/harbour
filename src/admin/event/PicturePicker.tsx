import { useState } from "react";

import { FileThumb } from "../FileThumb";
import { MediaPicker, type PickerItem } from "../MediaPicker";
import { fileSize } from "../../lib/site-files";
import { SECTION_LABELS } from "../../lib/capabilities";
import { IMAGE_ACCEPT, IMAGE_LIMIT_TEXT } from "../../lib/site-blocks";
import { inputRowCls, lbl } from "../field-styles";

// Used by the Details form (`DetailsFields`) for the promotional image. A guest
// speaker's photo goes through the person-photo crop instead (SpeakerCards).

/** One picture in the library, as /api/events/images returns it. */
export type EventImage = {
  id: string;
  url: string;
  title: string;
  filename: string;
  alt: string | null;
  width: number | null;
  height: number | null;
  sizeBytes: number;
  folderName: string | null;
  /** Whether this person may describe it here — the service's answer
   *  (services/site-media.ts, describeRule). */
  describable: boolean;
};

/** Where the event editor's own uploads land. Read from the SAME map that names
 *  the folder server-side (uploadPicture), never typed out again here — a
 *  second copy of "Events" is how the picker would quietly stop leading with
 *  the folder the day somebody renamed the section. */
const EVENTS_FOLDER = SECTION_LABELS.events;

/** The library as the picker offers it: the Events folder first (which is what
 *  the picker shows before anyone types), then everything else, each by name. */
function pickerItems(images: EventImage[]): PickerItem[] {
  const rank = (i: EventImage) => (i.folderName === EVENTS_FOLDER ? 0 : 1);
  return [...images]
    .sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title, "en-GB"))
    .map((i) => ({
      id: i.id,
      label: i.title,
      sub: [i.folderName ?? "Unfiled", `${i.width}×${i.height}`, fileSize(i.sizeBytes)].join(" · "),
      // Same square as the Files manager and the page editor's picture block.
      // A speaker's headshot in particular is a FACE — there is no filename
      // that identifies one as fast as seeing it.
      thumb: <FileThumb url={i.url} alt={i.alt} kind="image" size="row" />,
    }));
}

/**
 * Choose a picture for an event — the promotional one, or a speaker's headshot.
 *
 * The SAME picker the website page editor uses, over the SAME library, because
 * a picture on an event is a picture on the Society's site. The only difference
 * is the door it comes through: /api/events/images asks for events permission,
 * so an events admin (who has no website permission at all) can add one.
 */
export function PicturePicker({
  images,
  value,
  onChange,
  onImageChanged,
  previewClass,
}: {
  images: EventImage[];
  value: string | null;
  onChange: (id: string | null) => void;
  /** A picture arrived or was re-described — put it back in the shared list, so
   *  every picker on the screen is looking at the same library. */
  onImageChanged: (image: EventImage) => void;
  /** A circle for a headshot (a person is a circle, ds/space.html), landscape
   *  for the promotional image. */
  previewClass: string;
}) {
  const [describeError, setDescribeError] = useState<string | null>(null);
  const chosen = images.find((i) => i.id === value);
  // A picture filed under Events is this section's to describe; one borrowed
  // from elsewhere in the library already carries somebody else's description,
  // and the service refuses to let this screen overwrite it (describePicture).
  // A Conference organiser is refused a picture another kind of event shows,
  // too. So the box is not offered rather than offered and refused, and the
  // answer is the service's, per picture, as a venue's Edit is.
  const ours = chosen?.describable === true;
  const upload = async (file: File): Promise<{ id: string; label: string } | null> => {
    const body = new FormData();
    body.append("file", file);
    const r = await fetch("/api/events/images", { method: "POST", body });
    const d = (await r.json()) as (EventImage & { error?: string }) | { error: string };
    if (!r.ok || !("id" in d)) throw new Error(("error" in d && d.error) || "Upload failed.");
    onImageChanged(d);
    return { id: d.id, label: d.title };
  };
  /** 🛑 THE DESCRIPTION BELONGS TO THE PICTURE, NOT TO THIS EVENT — so it saves
   *  on its own, straight away, and correcting it corrects every page the
   *  picture is on. Saved on blur rather than on every keystroke. */
  const describe = async (alt: string) => {
    if (!chosen || alt === (chosen.alt ?? "")) return;
    setDescribeError(null);
    const r = await fetch("/api/events/images", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: chosen.id, alt }),
    });
    if (r.ok) onImageChanged({ ...chosen, alt: alt.trim() || null });
    // A typed description that quietly failed to save is the worst outcome
    // here: the editor believes the picture is described and it is not.
    else setDescribeError(((await r.json()) as { error?: string }).error ?? "Couldn’t save that description.");
  };
  return (
    <div className="flex flex-col gap-2">
      <MediaPicker
        kind="image"
        dropBox
        // 🛑 REUSE IS THE POINT. A returning speaker's headshot should be FOUND,
        // not uploaded again — the library refuses identical bytes, but that is
        // a backstop, not a search. So the picker offers the Events folder
        // first (what it shows before anybody types), and typing reaches every
        // picture on the site. The folder is named on each row so it is clear
        // which is which.
        items={pickerItems(images)}
        selectedId={value ?? ""}
        accept={IMAGE_ACCEPT}
        limitText={IMAGE_LIMIT_TEXT}
        preview={
          chosen ? (
            <img src={chosen.url} alt={chosen.alt ?? ""} className={`${previewClass} shrink-0 bg-recessed object-cover`} />
          ) : (
            <div className={`${previewClass} flex shrink-0 items-center justify-center bg-recessed text-ui-xs text-foreground-subtle`}>No image</div>
          )
        }
        onPick={(picked) => onChange(picked)}
        onClear={() => onChange(null)}
        onUpload={upload}
      />
      {chosen && ours && (
        <label className="flex flex-col gap-1">
          <span className={lbl}>Description (for screen readers)</span>
          <input
            key={chosen.id}
            className={`${inputRowCls} text-ui-sm`}
            defaultValue={chosen.alt ?? ""}
            onBlur={(ev) => void describe(ev.target.value)}
          />
          {describeError && <span className="text-ui-xs text-primary">{describeError}</span>}
        </label>
      )}
    </div>
  );
}
