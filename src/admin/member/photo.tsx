import { useCallback, useEffect, useRef, useState } from "react";

import { cropPhoto } from "../../lib/photo-crop";
import type { Member } from "../data";
import type { useConfirm } from "../useConfirm";
import type { SetFull } from "./types";

type Confirm = ReturnType<typeof useConfirm>["confirm"];

/**
 * The headshot: upload, remove, and the lightbox that shows it large.
 *
 * Held by the record rather than by the identity block, because two controls
 * press its one file input (under the avatar, and on Find a therapist) and the
 * lightbox is drawn at the foot of the page.
 */
export function useMemberPhoto(id: string | undefined, setFull: SetFull, confirm: Confirm) {
  const [lightbox, setLightbox] = useState(false);
  const lightboxCloseRef = useRef<HTMLButtonElement>(null);
  const photoBtnRef = useRef<HTMLButtonElement>(null);
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [photoBust, setPhotoBust] = useState(0); // bumps the img query string after upload
  const photoInputRef = useRef<HTMLInputElement>(null);

  // Headshot upload/remove — feeds the public directory (when opted in), so it
  // lives on the member record next to the avatar it changes.
  const uploadPhoto = async (file: File) => {
    setPhotoError(null);
    // The site's one person-photo crop (lib/photo-crop.ts): what is in the circle is what is saved.
    let cropped: Blob | null;
    try {
      cropped = await cropPhoto(file, { title: "Position the photo" });
    } catch {
      setPhotoError("That file isn’t a photo this browser can read. Use a JPEG, PNG or WebP.");
      return;
    }
    if (!cropped) return;
    setPhotoBusy(true);
    try {
      const form = new FormData();
      form.append("photo", cropped, "photo.jpg");
      const r = await fetch(`/api/members/${id}/photo`, { method: "POST", body: form });
      const d: { ok?: boolean; error?: string } = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) {
        setPhotoError(d.error ?? `Upload failed (HTTP ${r.status})`);
        return;
      }
      setFull((f) => (f ? { ...f, hasPhoto: true } : f));
      setPhotoBust(Date.now());
    } catch (e) {
      setPhotoError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setPhotoBusy(false);
    }
  };

  const removePhoto = async () => {
    if (
      // No facts line: the photo is on screen beside the button, the act is one
      // upload away from being undone, and there is nothing here the reader
      // does not already know.
      !(await confirm({
        title: "Remove this member’s photo",
        confirmLabel: "Remove the photo",
        cancelLabel: "Keep it",
      }))
    )
      return;
    setPhotoBusy(true);
    setPhotoError(null);
    try {
      const r = await fetch(`/api/members/${id}/photo`, { method: "DELETE" });
      if (!r.ok) {
        const d: { error?: string } = await r.json().catch(() => ({}));
        setPhotoError(d.error ?? `Remove failed (HTTP ${r.status})`);
        return;
      }
      setFull((f) => (f ? { ...f, hasPhoto: false } : f));
    } catch (e) {
      setPhotoError(e instanceof Error ? e.message : "Remove failed");
    } finally {
      setPhotoBusy(false);
    }
  };

  /** Every way out of the lightbox comes through here, so focus always lands
   *  back on the avatar button that opened it, never at the top of the
   *  document. */
  const closeLightbox = useCallback(() => {
    setLightbox(false);
    photoBtnRef.current?.focus();
  }, []);

  // Esc closes the lightbox, and focus moves to its close button so a keyboard
  // user isn't left tabbing behind the overlay.
  useEffect(() => {
    if (!lightbox) return;
    lightboxCloseRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeLightbox();
      // The close button is the overlay's ONLY tab stop, so the trap is that
      // Tab never leaves it; otherwise Tab would walk the record behind the
      // overlay while the overlay holds the screen.
      if (e.key === "Tab") {
        e.preventDefault();
        lightboxCloseRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [lightbox, closeLightbox]);

  return { lightbox, setLightbox, closeLightbox, lightboxCloseRef, photoBtnRef, photoBusy, photoError, photoBust, photoInputRef, uploadPhoto, removePhoto };
}

export type MemberPhoto = ReturnType<typeof useMemberPhoto>;

/** The photo, large, over the record. Every way out is `closeLightbox`. */
export function PhotoLightbox({ member, photo }: { member: Member; photo: MemberPhoto }) {
  const { closeLightbox, lightboxCloseRef, photoBust } = photo;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-(--dialog-scrim) p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`Photo of ${member.name}`}
    >
      <button type="button" aria-hidden tabIndex={-1} className="absolute inset-0 cursor-zoom-out" onClick={closeLightbox} />
      <img
        src={`/api/members/${member.id}/photo${photoBust ? `?v=${photoBust}` : ""}`}
        alt={member.name}
        className="relative max-h-[85vh] max-w-[85vw] object-contain shadow-(--shadow-e3)"
      />
      <button
        ref={lightboxCloseRef}
        type="button"
        className="absolute right-4 top-4 flex h-10 w-10 items-center justify-center rounded-full bg-black/50 text-ui-page leading-none text-white hover:bg-black/70 focus-visible:outline focus-visible:outline-2 focus-visible:outline-white"
        onClick={closeLightbox}
        aria-label="Close the photo"
      >
        ×
      </button>
    </div>
  );
}
