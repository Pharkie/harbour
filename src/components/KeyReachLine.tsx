import { Fragment } from "react";

import { keyReachLine, type KeyGrants } from "../lib/api-key-grants";

/** A key's reach line, wrapping only between permissions, so "Membership
 *  figures: View" never breaks across two lines. */
export function KeyReachLine({ grants }: { grants: KeyGrants }) {
  return (
    <>
      {keyReachLine(grants)
        .split(" · ")
        .map((part, i) => (
          <Fragment key={part}>
            {i > 0 && " · "}
            <span className="whitespace-nowrap">{part}</span>
          </Fragment>
        ))}
    </>
  );
}
