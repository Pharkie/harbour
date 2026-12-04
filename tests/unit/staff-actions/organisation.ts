// What Organisation's staff actions need, by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import type { Entry } from "./types.js";

export const ORGANISATION_ACTIONS: Record<string, Record<string, Entry>> = {
  "agent-committee": { assertAppoint: "People write", appointForKey: "People write", assertEndAppointment: "People write", endAppointmentForKey: "People write",
    assertPostChange: "People write", postChangeForKey: "People write" },
  "affiliations": { createInstitution: "People write", updateInstitution: "People write", reorderInstitutions: "People write", deleteInstitution: "People write" },
  "committee": { listCommitteeForAdmin: "People read", createPosition: "People write", updatePosition: "People write", deletePosition: "People write", addAppointment: "People write",
    updateAppointment: "People write", deleteAppointment: "People write", setOwnCommitteePhoto: "self" },
};
