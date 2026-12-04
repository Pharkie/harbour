// The newsletter back-issue archive: the folder it lives in, what its files and
// covers are called, and the order they read in.
//
// The newsletter is the printed members' magazine the `circular` module runs
// (`SiteConfig.newsletter`). Its issues are PDFs the Society files in the
// Files library; this module names the pinned folders and derives every title
// from the newsletter's configured name. An installation's own issue list (its import scripts hold it) is not code here.

import { NEWSLETTER } from "./modules.js";

export type NewsletterIssue = {
  /** The issue's DATE, and only its date — the manifest's identity for it.
   *
   *  🛑 NOT what the library shows. That is `issueTitle()` below, which puts the
   *  magazine's name in front: a folder heading names the magazine on the public
   *  page and nowhere else the file goes. */
  title: string;
  /** The month the issue carries, 1–12. Not a publication timestamp: the
   *  WordPress posts were all created in three bulk uploads years later, so
   *  their dates say when somebody filed them and nothing about the issue. */
  month: number;
  year: number;
  /** The file on the old WordPress host, under
   *  `wp-content/uploads/securepdfs/<year>/<month>/`. Named exactly, because
   *  the three uploads used three conventions and guessing one produces a
   *  plausible path that does not exist. */
  source: string;
};

/**
 * 🛑 THE FOLDER'S ID IS PINNED, for the same reason the image ids are: the page
 * body names the folder it lists by uuid, and that body ships as fixed SQL. A
 * folder created with `gen_random_uuid()` would differ on every database, and a
 * documents list pointing at a folder that is not there renders NOTHING and
 * reports no error — an archive that is simply, silently absent.
 */
export const NEWSLETTER_FOLDER_ID = "c5a71f38-9d24-4e6b-8a07-3f1b2e6c94d5";

/** The magazine's name, from the site configuration (SiteConfig.newsletter).
 *  Every title and the folder derive from it. */
export const NEWSLETTER_NAME = NEWSLETTER.name;

/**
 * What the Files library and the archive page SHOW for one issue, and — because
 * `site_files.filename` is derived from the title and cannot be set apart from
 * it — what a member's browser saves the PDF as.
 *
 * 🛑 THE NAME IS IN HERE BECAUSE THE FILE OUTLIVES ITS FOLDER. The date alone
 * ("April 2012") reads well on one surface only, the archive page under its own
 * h1. It fails the other three:
 *   · The Files screen opens on ALL files across every folder, so 26 rows would
 *     read "April 2012", "October 2013" beside policies and annual accounts.
 *   · Searching that screen for the magazine's name would match nothing.
 *   · The download would land on a member's disk as `april-2012.pdf`, for ever,
 *     next to the journal PDFs it is meant not to be confused with.
 * Every other file in the library names itself this way — "2019 <short name> Accounts"
 * names the organisation inside a folder called Annual accounts. The name leads so that all
 * 26 sort together in the flat all-files list and under one search.
 *
 * 🛑 THE ARCHIVE PAGE PAYS FOR THIS, DELIBERATELY. On the archive page
 * every row repeats a name its own h1, its h2 and its body prose already say,
 * and on a phone, beside the cover, "Newsletter, April 2025" wraps
 * to three lines with the date alone on the third. That is the accepted cost,
 * chosen over a render-time trim and an "HC" short form; it is not a bug.
 *
 * So do not "tidy" it away. The page and the library want different strings and
 * `site_files` has ONE: `filename` is derived from `title` (filenameFor) and
 * `updateFile` accepts no filename of its own. Shortening this to a bare
 * date to clean up the page would silently rename 26 stored objects to
 * april-2012.pdf and put them back on members' disks unidentifiable. If the page
 * really must read better, the fix is a display field or a change in
 * DocumentList — never a shorter title.
 */
export const issueTitle = (issue: Pick<NewsletterIssue, "title">): string => `${NEWSLETTER_NAME}, ${issue.title}`;

/**
 * The folder's name, which is also the HEADING above the list — DocumentList
 * reads it at render time.
 *
 * It names the magazine because the folder also sits in the Files library,
 * beside "Annual accounts", "Member forms" and "Policies", where "Back issues"
 * alone would not say back issues OF WHAT.
 */
export const NEWSLETTER_FOLDER_NAME = `${NEWSLETTER_NAME} back issues`;

/**
 * Where an issue sits in the list.
 *
 * A folder listing is ordered by `sortOrder` then title, so the number has to
 * DESCEND with age: newest smallest. Deriving it from the issue's own date
 * rather than from its position in the array means the array can be reordered,
 * or an issue inserted into the middle of it, without renumbering anything.
 *
 * 🛑 AND IT LEAVES ZERO FREE, deliberately. `site_files.sort_order` defaults to
 * 0, so the next issue the Society uploads through the Files screen — October 2025,
 * with nobody touching a number — lands at the TOP of the list, which is where
 * a new issue belongs. Every value here is at least 1.
 */
export const issueSortOrder = (issue: Pick<NewsletterIssue, "month" | "year">): number => 999_999 - (issue.year * 100 + issue.month);

/**
 * Where the 26 cover pictures live in the Files library.
 *
 * 🛑 A SEPARATE FOLDER, AND NOT A SUBFOLDER OF "BACK ISSUES". A documents list
 * recurses into subfolders — that is what makes `membersOnly` inherit downward —
 * so covers filed under the archive folder would be listed BY the archive, and
 * the archive page would show 26 issues followed by 26 pictures of their
 * own covers. They are a sibling for that reason, not for tidiness.
 *
 * Not members-only, deliberately: a cover is not gated, only the issue's bytes
 * are. A signed-out reader sees the covers and is told to sign in to read —
 * which is the whole point of putting them there, since that reader cannot open
 * an issue to find out what is in it.
 *
 * The id is pinned so the importer is re-runnable and lands the same folder on
 * every database, the same reason `NEWSLETTER_FOLDER_ID` is pinned.
 */
export const NEWSLETTER_COVERS_FOLDER_ID = "6fc4846d-1bba-403b-ad6f-f44326d5c69e";

/** Names the magazine, because this sits at the top level of ONE library beside
 *  policies, forms and page photographs, where "Covers" alone would not say
 *  covers of what. */
export const NEWSLETTER_COVERS_FOLDER_NAME = `${NEWSLETTER_NAME} covers`;

/**
 * The rendered cover for an issue, relative to the renderer's output directory.
 *
 * `scripts/dev/render-pdf-covers.py` mirrors the source tree it is given and
 * swaps `.pdf` for `.png`, so an issue's cover is found at its own `source`
 * path with the extension changed. Derived rather than listed: a second column
 * of 26 paths would be 26 more chances for one of them to be wrong, and the two
 * lists could drift without anything noticing.
 */
export const coverSourceFor = (issue: Pick<NewsletterIssue, "source">): string => issue.source.replace(/\.pdf$/i, ".png");

/**
 * What the cover picture is CALLED in the Files library.
 *
 * This is the string the whole storage identity hangs off: the service slugifies
 * a title into a filename and stores the object at
 * `website/files/<id>/<filename>`, so getting this right is what makes a cover
 * findable by a human in Website → Files rather than a uuid nobody can place.
 *
 * It names the magazine as well as the date because the library is ONE library.
 * A picture called "April 2019" sitting among policies, forms and page
 * photographs says nothing about what it is; the Society has to be able to search
 * the magazine's name and find all 26.
 */
export const coverTitleFor = (issue: Pick<NewsletterIssue, "title">): string => `${NEWSLETTER_NAME} ${issue.title} cover`;

/**
 * Alt text for a cover.
 *
 * A cover is not decorative here — it is doing the navigating, and it is the
 * only thing distinguishing one row from the next for somebody scanning. So it
 * gets a real description rather than an empty string, and it says what a
 * reader would otherwise miss: which issue this is a picture of.
 */
export const coverAltFor = (issue: Pick<NewsletterIssue, "title">): string => `Cover of the ${issue.title} ${NEWSLETTER_NAME}`;
