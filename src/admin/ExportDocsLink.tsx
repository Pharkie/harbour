// The one line every export dialog ends on.
//
// All three export dialogs point people at one page in Outline for a fuller
// version of what these files are, what's included and what can be done with
// them — written for the organisation, not for a maintainer — so the link is identical
// everywhere rather than three labels that read as three different
// destinations.
//
// Same precedent as the retention-policy link in Settings.tsx: the prose the
// Society owns lives in Outline, and the admin points at it rather than
// growing a paragraph.
// The address is the site configuration's (`EXPORTS_GUIDE_URL`); an
// installation without one shows no line.
import { EXPORTS_GUIDE_URL } from "../lib/org";

export function ExportDocsLink() {
  if (!EXPORTS_GUIDE_URL) return null;
  return (
    <p className="mt-4 text-ui-xs">
      <a href={EXPORTS_GUIDE_URL} target="_blank" rel="noreferrer" className="text-primary underline-offset-2 hover:underline">
        What’s in each export ↗
      </a>
    </p>
  );
}
