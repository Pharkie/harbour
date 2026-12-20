import type { AccessLevel, Capability, Level } from "../../../src/lib/capabilities.js";

// The words staff-actions-table.ts's needs are written in: the doc comment
// there says what each means. Not a test file.

export type Need =
  | `${Capability} ${AccessLevel | "part"}`
  | `People ${Level}`
  | `event ${AccessLevel}`
  | "record"
  | "superadmin"
  | "staff"
  | "notification holder"
  | "self"
  | "none";
/** `a + b`: both gates asked. `a or b`: either lets the caller through. */
export type Needs = Need | `${Need} + ${Need}` | `${Need} or ${Need}`;
/** What an action needs, or that and the arguments to call it with (after the
 *  actor), where the world cannot say. */
export type Entry = Needs | [Needs, ...unknown[]];

export const NOTHING = "00000000-0000-4000-8000-00000000dead";
