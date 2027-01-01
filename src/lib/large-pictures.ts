// A big picture is sent as a file is: from an address with `?large` on it, so a proxy
// in front can tell it from the many small ones by its address alone. The picture, its
// type and who may see it are the same at both.

/** Website pictures and covers. */
export const PICTURE_MAX_BYTES = 3_000_000;
/** People's photos and newsletters' pictures: small, and a great many are asked for at once. */
export const PHOTO_MAX_BYTES = 500_000;

/** Where a picture of `size` bytes at `path` is sent from instead, or null to send it here. */
export function largeAddress(url: URL, path: string, size: number, most: number): string | null {
  if (size <= most || url.search.startsWith("?large")) return null;
  return `${path}?large${url.search.replace("?", "&")}`;
}
