import { Link } from "react-router-dom";

import { committeeBadgeText } from "../../lib/committee-badge";
import { CommitteeIcon } from "./CommitteeIcon";

/** One badge per committee post the person holds, exec and subcommittee alike,
 *  each naming the post and its group. Each IS the link to the committee page
 *  (§44) and carries hm-control for a full tap target on a phone (§61). */
export function CommitteeBadges({ committee }: { committee: { title: string; grouping: string }[] }) {
  return (
    <>
      {committee.map((c) => (
        <Link key={`${c.grouping}:${c.title}`} to="/committee" className="tag hm-control no-underline hover:text-primary" data-committee-badge>
          <CommitteeIcon grouping={c.grouping} />
          {committeeBadgeText(c)} ↗
        </Link>
      ))}
    </>
  );
}
