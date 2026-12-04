// What an issue of the journal is called, for every surface that names one.
//
// 🛑 VOLUME AND NUMBER, NEVER A TITLE: issues have no title, they are
// "Journal of Example Studies 36.2". The `title` column exists and holds something
// for the imported back issues, but it is not what an issue is called.

import { JOURNAL_TITLE } from "./org.js";

type Numbering = { volume: number | null; number: number | null };

/** "38.1", where the journal is already named (an email's "Existential
 *  Analysis {issue}"). "38" before it has a number; "the next issue" before it
 *  has a volume. */
export function issueRef(iss: Numbering): string {
  if (iss.volume != null && iss.number != null) return `${iss.volume}.${iss.number}`;
  if (iss.volume != null) return String(iss.volume);
  return "the next issue";
}

/** "Journal of Example Studies 38.1": the issue's name, on a page, in a list, in an email. */
export function issueName(iss: Numbering): string {
  return iss.volume == null ? JOURNAL_TITLE : `${JOURNAL_TITLE} ${issueRef(iss)}`;
}
