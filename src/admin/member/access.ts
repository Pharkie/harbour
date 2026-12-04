import { can, type Capability, type StaffRole } from "../../lib/capabilities";
import { memberFieldVisible } from "../../lib/member-admin";
import type { AdminMemberFull } from "../data";
import type { RecordAccess } from "./types";

/**
 * 🛑 THE RECORD IS DRAWN BY GROUP. A field the role may not read never
 * arrives, so a region of them would draw "Not held" over an address that is
 * held. Every tab, region and row asks the table, the same one the server cut
 * the record with, for its own row of the matrix: never "People-write". A
 * region the role may not read is not drawn; one it reads and may not change
 * is text, with no edit control. The fetches ask the same questions as the
 * regions they fill, so no region waits on a fetch that was never made.
 *
 * Most of the edits behind these controls are People-write at the service;
 * tests/integration/staff-actions.integration.test.ts holds each service to
 * the capability asked here, for every role.
 */
export function recordAccess(roles: StaffRole[], archived: boolean): RecordAccess {
  const seesField = (field: keyof AdminMemberFull) => memberFieldVisible(roles, field);
  const reads = (cap: Capability) => can(roles, cap, "read");
  const mayEdit = (cap: Capability) => can(roles, cap, "edit");
  /** An edit control for `cap`'s group: the role may change it, and the record
   *  is live. AN ARCHIVED RECORD IS A DEAD RECORD (see MemberDetail): what
   *  changes it is removed, not disabled. */
  const edits = (cap: Capability) => mayEdit(cap) && !archived;
  return { seesField, reads, mayEdit, edits };
}
