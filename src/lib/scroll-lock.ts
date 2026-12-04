/**
 * Stop the page scrolling behind an overlay; returns the undo.
 *
 * 🛑 THE GUTTER GOES TOO. `html { scrollbar-gutter: stable }` (global.css)
 * keeps the scrollbar's gutter after `overflow: hidden` takes the scrollbar
 * away, and a `fixed inset-0` overlay stops at it: a strip of undimmed page
 * down the right-hand edge wherever scrollbars take space (Windows, Linux). So
 * the gutter is given up while the overlay is open, and the body is padded by
 * its width so the page behind does not move. An overlay scrollbar (macOS,
 * iOS) has no width, and nothing changes.
 *
 * An overlay opened over another measures no gutter and leaves the padding
 * alone; each undo restores what it found, so they unwind in order.
 */
export function lockPageScroll(): () => void {
  const root = document.documentElement;
  const { body } = document;
  const gutter = window.innerWidth - root.clientWidth;
  const prev = {
    overflow: body.style.overflow,
    padding: body.style.paddingRight,
    gutter: root.style.getPropertyValue("scrollbar-gutter"),
  };
  body.style.overflow = "hidden";
  root.style.setProperty("scrollbar-gutter", "auto");
  if (gutter > 0) body.style.paddingRight = `${gutter}px`;
  return () => {
    body.style.overflow = prev.overflow;
    body.style.paddingRight = prev.padding;
    if (prev.gutter) root.style.setProperty("scrollbar-gutter", prev.gutter);
    else root.style.removeProperty("scrollbar-gutter");
  };
}
