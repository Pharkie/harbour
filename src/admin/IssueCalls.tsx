import { useState } from "react";

import { ScheduledCalls, useCallsView, type CallKind, type CallRow } from "./ScheduledCalls";
import { audienceLabel } from "../lib/audience-label";
import { roleCan, type Who } from "../lib/capabilities";
import { JOURNAL_CALL_STATUS_LABEL, JOURNAL_CALL_TEMPLATES } from "../lib/journal-calls";
import { canOpenSystemEmail } from "../lib/system-email-templates";

// THE EMAILS AN ISSUE SENDS: the "Scheduled emails" block on the issue record.
//
// 🛑 THE ROW IS THE SAME SHAPE AS JOURNAL SETTINGS: numbered "Email 1,
// Email 2…", an email, a timing, a bin. One vocabulary across the two
// screens, because they are the same decision made twice: once as a default
// and once for this issue.

type Audience = { key: string; kind: "view"; name: string; scope: string; count: number };
type NextIssue = { show: boolean; issueId: string | null; label: string };

const JOURNAL: CallKind = {
  templates: JOURNAL_CALL_TEMPLATES,
  statusLabel: JOURNAL_CALL_STATUS_LABEL,
  closes: "submissions close",
  reach: (n) => `${n.toLocaleString("en-GB")} ${n === 1 ? "person" : "people"}`,
  namesAudience: true,
  blocked: (name) => `${name} scheduled this and no longer has journal access, so it will not send. A journal admin can delete it and add it again.`,
};

export function IssueCalls({ issueId, submissionsCloseDate, roles }: { issueId: string; submissionsCloseDate: string; roles: Who }) {
  const url = `/api/journal/issues/${issueId}/calls`;
  const load = useCallsView<{ calls: CallRow[]; audiences: Audience[]; nextIssue: NextIssue }>(url, "Couldn’t load this issue’s emails");
  const [picked, setPicked] = useState("");
  const audiences = load.view?.audiences ?? [];
  const audienceKey = picked || audiences[0]?.key || "";
  const nextIssue = load.view?.nextIssue ?? null;

  // 🛑 NO DEADLINE, NO EMAILS, AND THE BLOCK STILL SHOWS IT: "this issue sends
  // nothing" is a fact worth seeing on an issue being prepared. The same empty
  // box as a list with nothing in it; the Submissions close field is on Details.
  if (!submissionsCloseDate) {
    return (
      <>
        <p className="rounded border border-dashed border-border px-3 py-4 text-ui-sm text-foreground-subtle">None</p>
        <NextIssuePrompt next={nextIssue} />
      </>
    );
  }

  return (
    <>
      <ScheduledCalls
        kind={JOURNAL}
        url={url}
        load={load}
        closeOn={submissionsCloseDate}
        // 🛑 A LINK IS DRAWN ONLY FOR SOMEBODY IT WILL NOT REFUSE. A template's
        // page is superadmin's; a sent campaign opens only with Emails, which a
        // Journal admin does not hold.
        seesWording={canOpenSystemEmail(roles)}
        seesCampaign={roleCan(roles, "emails", "read")}
        canWrite
        // The route sends the audiences only to somebody who can add one.
        canAdd={audiences.length > 0}
        addBody={audienceKey ? { audienceKey } : null}
        who={
          <label className="mt-4 flex flex-col gap-1.5">
            <span className="kicker">Who</span>
            <select className="field text-ui-sm" aria-label="Who the email goes to" value={audienceKey} onChange={(e) => setPicked(e.target.value)}>
              {audiences.map((a) => (
                <option key={a.key} value={a.key}>
                  {audienceLabel(a)}
                </option>
              ))}
            </select>
          </label>
        }
      />
      <NextIssuePrompt next={nextIssue} />
    </>
  );
}

/**
 * "This issue is out — set up the next one."
 *
 * 🛑 THE PROCESS RULE, AS A CONTROL: the next issue is set up as soon as the
 * current one is published. It shows only on a published issue whose
 * successor has no deadline yet, so it stops asking the moment it has been
 * done — the difference between a prompt and a nag.
 */
function NextIssuePrompt({ next }: { next: NextIssue | null }) {
  if (!next?.show) return null;
  return (
    <div className="mt-4 rounded border border-dashed border-border px-3 py-3">
      <p className="text-ui-sm text-foreground">This issue is published. Set when submissions close on the next one, and its emails are scheduled from it.</p>
      <a
        href={next.issueId ? `/admin/journal/issues/${next.issueId}` : "/admin/journal/add-issue"}
        className="btn btn-ghost mt-2 inline-flex px-3 py-1.5 text-ui-xs no-underline"
      >
        {next.issueId ? `Set up ${next.label}` : "Set up the next issue"}
      </a>
    </div>
  );
}
