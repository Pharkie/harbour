/**
 * 🛑 THE PERSON-PHOTO CROP: ONE FOR THE WHOLE SITE. Every photograph of a
 * person goes through `cropPhoto` before it is saved: the welcome flow, the
 * member's own Account page, a member record in admin, and a speaker or host on
 * an event (docs/design-implementation.md, "Photos of people"). The chosen file
 * opens under a circle, to move, zoom and turn a quarter at a time; what is
 * inside the circle is what is kept, as a 512 px square JPEG.
 *
 * Browser only. The dialog is built once, on first use, and appended to
 * <body>, so an Astro page and a React island open the same one.
 *
 * `enablePhotoPicker` is the member's own picker on top of it: a
 * `[data-photo-picker]` box carries `data-member-id` and holds the file input
 * (`name="photo"`), a `[data-photo-status]` line and an optional
 * `[data-photo-live]` image (the saved photograph, drawn over the avatar). The
 * cropped square is posted to `/api/members/<id>/photo`, the route every other
 * upload already uses, so the server's checks (type, size, re-encode, EXIF
 * strip) are untouched. The input is cleared afterwards so the surrounding form
 * never posts the file a second time. With no script the input still posts
 * with its form, as before.
 *
 * `data-reload-to` on the box: after a save, go to that address (the account
 * page, which draws the Remove button and its own flash).
 */

const OUTPUT_PX = 512;
const MAX_ZOOM = 4;

export function cropRect(natural: { w: number; h: number }, view: number, zoom: number, offset: { x: number; y: number }) {
  const scale = (view / Math.min(natural.w, natural.h)) * zoom;
  const maxX = Math.max(0, (natural.w * scale - view) / 2);
  const maxY = Math.max(0, (natural.h * scale - view) / 2);
  const x = Math.min(maxX, Math.max(-maxX, offset.x));
  const y = Math.min(maxY, Math.max(-maxY, offset.y));
  const size = view / scale;
  return { scale, x, y, sx: natural.w / 2 - x / scale - size / 2, sy: natural.h / 2 - y / scale - size / 2, size };
}

/** The width and height of a `w` × `h` picture turned by `quarterTurns` quarters. */
export function turnedSize(w: number, h: number, quarterTurns: number): { w: number; h: number } {
  return quarterTurns % 2 === 0 ? { w, h } : { w: h, h: w };
}

const ROTATE_LEFT = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 9V7a2 2 0 0 0-2-2h-6"/><path d="m15 2-3 3 3 3"/><path d="M20 13v3a2 2 0 0 1-2 2h-2"/><rect width="8" height="8" x="2" y="14" rx="2"/></svg>`;
const ROTATE_RIGHT = `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5H6a2 2 0 0 0-2 2v3"/><path d="m9 8 3-3-3-3"/><path d="M4 14v4a2 2 0 0 0 2 2h2"/><rect width="8" height="8" x="14" y="14" rx="2"/></svg>`;

type Parts = {
  dialog: HTMLDialogElement;
  title: HTMLElement;
  stage: HTMLElement;
  img: HTMLImageElement;
  zoom: HTMLInputElement;
  left: HTMLButtonElement;
  right: HTMLButtonElement;
  use: HTMLButtonElement;
  cancel: HTMLButtonElement;
};

let parts: Parts | null = null;

function build(): Parts {
  if (parts && document.body.contains(parts.dialog)) return parts;
  const dialog = document.createElement("dialog");
  dialog.setAttribute("data-photo-crop", "");
  dialog.setAttribute("aria-labelledby", "photo-crop-title");
  dialog.className = "m-auto w-[min(24rem,calc(100vw-2rem))] rounded border border-border bg-surface p-0 text-foreground backdrop:bg-[rgb(0_0_0/0.4)]";
  dialog.innerHTML = `
    <div class="flex flex-col gap-4 p-5">
      <h2 id="photo-crop-title" class="text-section text-foreground" data-crop-title></h2>
      <div data-crop-stage tabindex="0" role="application" aria-label="Photo. Drag, or use the arrow keys, to move it."
        class="relative mx-auto aspect-square w-full max-w-[280px] cursor-grab touch-none select-none overflow-hidden bg-surface-hover active:cursor-grabbing">
        <img data-crop-image alt="" draggable="false" class="absolute left-1/2 top-1/2 max-w-none origin-center" />
        <span aria-hidden="true" class="pointer-events-none absolute inset-0 rounded-full border-2 border-white" style="box-shadow: 0 0 0 999px rgb(255 255 255 / 0.72)"></span>
      </div>
      <div class="flex items-end gap-3">
        <label class="flex min-w-0 flex-1 flex-col gap-1.5">
          <span class="field-label">Zoom</span>
          <input data-crop-zoom type="range" min="1" max="${MAX_ZOOM}" step="0.01" value="1" class="w-full accent-[var(--action)]" />
        </label>
        <button type="button" data-crop-left aria-label="Turn left" class="inline-flex size-11 shrink-0 items-center justify-center rounded border border-border text-foreground hover:bg-surface-hover">${ROTATE_LEFT}</button>
        <button type="button" data-crop-right aria-label="Turn right" class="inline-flex size-11 shrink-0 items-center justify-center rounded border border-border text-foreground hover:bg-surface-hover">${ROTATE_RIGHT}</button>
      </div>
      <div class="flex flex-wrap justify-end gap-2">
        <button type="button" class="btn btn-primary" data-crop-use>Use this photo</button>
        <button type="button" class="btn btn-ghost px-3 py-1.5 text-caption" data-crop-cancel>Cancel</button>
      </div>
    </div>`;
  document.body.appendChild(dialog);
  const q = <T extends Element>(sel: string) => dialog.querySelector<T>(sel)!;
  parts = {
    dialog,
    title: q("[data-crop-title]"),
    stage: q("[data-crop-stage]"),
    img: q("[data-crop-image]"),
    zoom: q("[data-crop-zoom]"),
    left: q("[data-crop-left]"),
    right: q("[data-crop-right]"),
    use: q("[data-crop-use]"),
    cancel: q("[data-crop-cancel]"),
  };
  return parts;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = () => reject(new Error("unreadable"));
    i.src = src;
  });
}

/** Longest side the working copy keeps: four times the output, so a 4x zoom
 *  is still sharp, and a phone's 12-megapixel photo does not sit in memory. */
const WORKING_PX = OUTPUT_PX * 4;

/** The picture turned by `quarterTurns` and scaled down to `WORKING_PX`, as a canvas to draw from. */
function turned(source: HTMLImageElement, quarterTurns: number): HTMLCanvasElement {
  const k = Math.min(1, WORKING_PX / Math.max(source.naturalWidth, source.naturalHeight));
  const sw = Math.round(source.naturalWidth * k);
  const sh = Math.round(source.naturalHeight * k);
  const { w, h } = turnedSize(sw, sh, quarterTurns);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  ctx.translate(w / 2, h / 2);
  ctx.rotate((quarterTurns * Math.PI) / 2);
  ctx.drawImage(source, -sw / 2, -sh / 2, sw, sh);
  return c;
}

/**
 * Open `file` in the crop dialog. Resolves with the cropped 512 px square as a
 * JPEG, or null if it was cancelled. Rejects when the file is not a picture
 * the browser can read.
 */
export async function cropPhoto(file: Blob, opts: { title?: string; useLabel?: string } = {}): Promise<Blob | null> {
  const p = build();
  const objectUrl = URL.createObjectURL(file);
  let source: HTMLImageElement;
  try {
    source = await loadImage(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }

  p.title.textContent = opts.title ?? "Position your photo";
  p.use.textContent = opts.useLabel ?? "Use this photo";

  let quarterTurns = 0;
  let canvas = turned(source, 0);
  let zoom = 1;
  let offset = { x: 0, y: 0 };
  const view = (): number => p.stage.clientWidth;
  const natural = () => ({ w: canvas.width, h: canvas.height });
  const draw = (): void => {
    const r = cropRect(natural(), view(), zoom, offset);
    offset = { x: r.x, y: r.y };
    p.img.style.transform = `translate(-50%, -50%) translate(${r.x}px, ${r.y}px) scale(${r.scale})`;
  };
  const show = async (): Promise<void> => {
    p.img.src = canvas.toDataURL("image/jpeg", 0.92);
    await p.img.decode().catch(() => undefined);
    draw();
  };

  return new Promise<Blob | null>((resolve) => {
    const ac = new AbortController();
    const on = <K extends keyof HTMLElementEventMap>(el: HTMLElement, type: K, fn: (e: HTMLElementEventMap[K]) => void, o: AddEventListenerOptions = {}) =>
      el.addEventListener(type, fn as EventListener, { ...o, signal: ac.signal });
    let settled = false;
    const finish = (value: Blob | null): void => {
      if (settled) return;
      settled = true;
      ac.abort();
      if (p.dialog.open) p.dialog.close();
      p.img.removeAttribute("src");
      resolve(value);
    };

    p.zoom.value = "1";
    on(p.zoom, "input", () => {
      zoom = Math.min(MAX_ZOOM, Math.max(1, Number(p.zoom.value) || 1));
      draw();
    });
    on(p.stage, "wheel", (e) => {
      e.preventDefault();
      zoom = Math.min(MAX_ZOOM, Math.max(1, zoom - e.deltaY * 0.002));
      p.zoom.value = String(zoom);
      draw();
    }, { passive: false });

    // Drag to move. Pointer events cover mouse, pen and touch.
    let drag: { px: number; py: number; ox: number; oy: number } | null = null;
    on(p.stage, "pointerdown", (e) => {
      drag = { px: e.clientX, py: e.clientY, ox: offset.x, oy: offset.y };
      p.stage.setPointerCapture(e.pointerId);
    });
    on(p.stage, "pointermove", (e) => {
      if (!drag) return;
      offset = { x: drag.ox + e.clientX - drag.px, y: drag.oy + e.clientY - drag.py };
      draw();
    });
    on(p.stage, "pointerup", () => (drag = null));
    on(p.stage, "pointercancel", () => (drag = null));
    on(p.stage, "keydown", (e) => {
      const step = 12;
      const move: Record<string, [number, number]> = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      const m = move[e.key];
      if (!m) return;
      e.preventDefault();
      offset = { x: offset.x + m[0], y: offset.y + m[1] };
      draw();
    });

    const turn = (by: number): void => {
      quarterTurns = (quarterTurns + by + 4) % 4;
      canvas = turned(source, quarterTurns);
      offset = { x: 0, y: 0 };
      void show();
    };
    on(p.left, "click", () => turn(-1));
    on(p.right, "click", () => turn(1));

    on(p.cancel, "click", () => finish(null));
    on(p.dialog, "close", () => finish(null));
    on(p.use, "click", () => {
      const r = cropRect(natural(), view(), zoom, offset);
      const out = document.createElement("canvas");
      out.width = out.height = OUTPUT_PX;
      const ctx = out.getContext("2d")!;
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, OUTPUT_PX, OUTPUT_PX);
      ctx.drawImage(canvas, r.sx, r.sy, r.size, r.size, 0, 0, OUTPUT_PX, OUTPUT_PX);
      out.toBlob((blob) => finish(blob), "image/jpeg", 0.9);
    });

    if (!p.dialog.open) p.dialog.showModal();
    void show().then(() => p.use.focus());
  });
}

export function enablePhotoPicker(root: HTMLElement): void {
  if (root.hasAttribute("data-photo-ready")) return;
  root.setAttribute("data-photo-ready", "");
  const input = root.querySelector<HTMLInputElement>('input[type="file"][name="photo"]');
  const status = root.querySelector<HTMLElement>("[data-photo-status]");
  const live = root.querySelector<HTMLImageElement>("[data-photo-live]");
  const memberId = root.dataset.memberId;
  if (!input || !memberId) return;

  const say = (text: string, tone: "plain" | "good" | "bad" = "plain"): void => {
    if (!status) return;
    status.textContent = text;
    status.className = `text-caption ${tone === "good" ? "text-good" : tone === "bad" ? "text-primary" : "text-foreground-subtle"}`;
  };

  let busy = false;
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file || busy) return;
    say("");
    let blob: Blob | null;
    try {
      blob = await cropPhoto(file);
    } catch {
      input.value = "";
      say("We couldn’t read that file. Choose a JPEG, PNG or WebP photo.", "bad");
      return;
    }
    input.value = "";
    if (!blob) return;
    busy = true;
    const preview = URL.createObjectURL(blob);
    if (live) {
      live.src = preview;
      live.hidden = false;
    }
    say("Saving your photo…");
    try {
      const body = new FormData();
      body.append("photo", blob, "photo.jpg");
      const res = await fetch(`/api/members/${memberId}/photo`, { method: "POST", body, headers: { accept: "application/json" } });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(err?.error ?? "We couldn’t save that photo.");
      }
      say("Photo saved.", "good");
      const reload = root.dataset.reloadTo;
      if (reload) location.assign(reload);
    } catch (e) {
      if (live) live.hidden = true;
      say(e instanceof Error ? e.message : "We couldn’t save that photo.", "bad");
    } finally {
      busy = false;
    }
  });
}

export function enablePhotoPickers(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>("[data-photo-picker]").forEach(enablePhotoPicker);
}
