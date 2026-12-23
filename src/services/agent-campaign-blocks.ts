import { createHash } from "node:crypto";

import { ServiceError } from "./authz.js";
import { canonicalJson } from "./campaigns-schedule.js";
import { parseBlocks, type EmailBlock } from "./email-templates.js";

// ONE PART OF A DRAFT EMAIL, EDITED, MOVED OR REMOVED BY A KEY, as the composer
// does to it (services/mcp-emails.ts `change_campaign_block`). A part is named
// by where it is and a hash of what it holds, so a call made against a draft
// changed since is refused rather than applied to another part.

/** What the composer lets somebody type into each kind of part. */
const FIELDS: Record<EmailBlock["type"], readonly string[]> = {
  text: ["text"],
  heading: ["text"],
  callout: ["text"],
  image: ["alt", "caption", "href"],
  imageText: ["alt", "text"],
  button: ["label", "url"],
  divider: [],
};
export const BLOCK_FIELDS = ["text", "alt", "caption", "href", "label", "url"] as const;

export const BLOCK_ACTIONS = ["edit", "move", "remove"] as const;
export type BlockArgs = { position: number; block_ref: string; action: (typeof BLOCK_ACTIONS)[number]; to?: number } & Partial<Record<(typeof BLOCK_FIELDS)[number], string>>;

export const blockRef = (block: EmailBlock): string => createHash("sha256").update(canonicalJson(block)).digest("hex").slice(0, 12);

/** Where the part with `ref` is now, at `position` if it is still there; -1 if gone. */
export const findBlock = (blocks: EmailBlock[], ref: string, position: number): number =>
  blocks[position] && blockRef(blocks[position]) === ref ? position : blocks.findIndex((b) => blockRef(b) === ref);

export type BlockChange = { blocks: EmailBlock[]; was: EmailBlock; now: EmailBlock | null; from: number; to: number };

/** The draft's parts with this one change, or the refusal. */
export function changedBlocks(blocks: EmailBlock[], a: BlockArgs): BlockChange {
  const was = blocks[a.position];
  if (!was || blockRef(was) !== a.block_ref) throw new ServiceError("invalid", "That part of the email has changed since you read it: read it again with get_campaign. Nothing was changed.");
  const given = BLOCK_FIELDS.filter((f) => a[f] !== undefined);
  if (a.action !== "edit" && given.length) throw new ServiceError("invalid", `${a.action} takes no ${given.join(" or ")}. Nothing was changed.`);
  if (a.action !== "move" && a.to !== undefined) throw new ServiceError("invalid", "to is for action move. Nothing was changed.");
  if (a.action === "remove") return { blocks: blocks.toSpliced(a.position, 1), was, now: null, from: a.position, to: a.position };
  if (a.action === "move") {
    if (a.to === undefined || a.to >= blocks.length) throw new ServiceError("invalid", `Give to, the position to move it to, from 0 to ${blocks.length - 1}. Nothing was changed.`);
    return { blocks: blocks.toSpliced(a.position, 1).toSpliced(a.to, 0, was), was, now: was, from: a.position, to: a.to };
  }
  const takes = FIELDS[was.type];
  const wrong = given.filter((f) => !takes.includes(f));
  if (!given.length || wrong.length) throw new ServiceError("invalid", takes.length ? `A part of type ${was.type} takes ${takes.join(", ")}. Nothing was changed.` : "A divider has nothing to edit. Nothing was changed.");
  // Through the composer's own reading of a block, which keeps only a link an
  // inbox may follow.
  const [now] = parseBlocks([{ ...was, ...Object.fromEntries(given.map((f) => [f, a[f]])) }]);
  for (const f of ["href", "url"] as const) {
    if (a[f] && (now as Record<string, unknown>)[f] !== a[f]) throw new ServiceError("invalid", "A link starts http://, https:// or mailto:. Nothing was changed.");
  }
  return { blocks: blocks.toSpliced(a.position, 1, now!), was, now: now!, from: a.position, to: a.position };
}
