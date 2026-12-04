// The organisation's brand files on the website: its logo (and the version
// with its name under it), the share image, the logo held back while the site
// is Signed-in only, and the files the Signed-in only gate covers. The values
// are `src/site/brand.json` (the organisation's own, beside `config.ts`; a bare
// install ships Harbour's placeholder). The same file is read by
// `src/integrations/site-public.mjs`, which cannot import TypeScript.
import brand from "../site/brand.json";

export type BrandImage = { path: string; width: number; height: number };

export const BRAND: {
  /** The mark alone, drawn on light grounds. */
  logo: BrandImage;
  /** The mark with the organisation's name under it. */
  logoWithName: BrandImage;
  /** The default share image of a page that names none. */
  ogImage: string;
  /** What a signed-out visitor sees while the site is Signed-in only, in place
   *  of the brand's own; null for an installation with no such hold. */
  heldBack: { logo: BrandImage; icon32: string; icon180: string } | null;
  /** The files answered by routes instead of served static, so the
   *  Signed-in only gate stands in front of them (lib/site-offline.ts). */
  gatedFiles: readonly string[];
} = brand;
