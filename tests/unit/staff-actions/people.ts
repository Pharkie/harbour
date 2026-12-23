// What People's staff actions need, by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import { NOTHING, type Entry } from "./types.js";

export const PEOPLE_ACTIONS: Record<string, Record<string, Entry>> = {
  "agent-people-changes": { countRead: "none", assertMerge: "People write", mergeForKey: "People write", assertFiling: "People write", filingForKey: "People write" },
  "agent-member-changes": { assertMembershipDates: "People write + person.membership edit", membershipDatesForKey: "People write + person.membership edit",
    assertListing: "People write + person.listing edit", listingForKey: "People write + person.listing edit", assertOptOut: "People write + person.comms edit",
    optOutForKey: "People write + person.comms edit", assertMessage: "People write", messageForKey: "People write",
    assertAddressWords: "none", assertPublicAddress: "none", assertKeyName: "none", onFile: "none" },
  // Called on nobody, so the checks after the gate (an address nobody has shown is theirs) answer not_found rather than forbidden.
  "agent-sign-in-link": { assertSignInLink: ["People write + superadmin", NOTHING], signInLinkPreview: ["People write + superadmin", NOTHING], signInLinkForKey: ["People write + superadmin", NOTHING] },
  "agent-people-records": { assertNoteDelete: "People write", noteDeleteForKey: "People write", assertUkcpRegister: ["person.ukcp-status edit + record", NOTHING, { registered: true }],
    ukcpRegisterForKey: ["person.ukcp-status edit + record", NOTHING, { registered: true }] },
  "communications": { directMessageTarget: "person.comms edit", sendDirectMessage: "person.comms edit" },
  "directory-stats": { shouldCountListingUsage: "none", recordListingView: "none", recordWebsiteClick: "none", getOwnListingStats: "self" },
  "email-change": { confirmEmailChange: "self" },
  "email-prefs": { setOnboardingMarketing: "self", getOwnMarketing: "self", setOwnMarketing: "self", getMemberMarketing: "person.comms read", setMemberEmailPref: "person.comms edit",
    setMemberMarketingMaster: "person.comms edit" },
  "erasure-requests": { logErasureRequest: "person.records edit", erasureRequestsFor: "person.records read", openErasureRequests: "people.list read",
    dischargeErasureRequest: "person.records edit" },
  "exports": { exportPeople: "people.export read" },
  "home-address": { retryHomePlacement: "person.contact edit" },
  "member-archive": { archiveMember: "person.records edit", reinstateMember: "person.records edit" },
  "member-erase": { eraseInventory: "person.records edit", eraseMember: "person.records edit" },
  "member-export": { exportMemberRecord: "person.records edit" },
  "member-merge": { countDuplicateGroups: "people.list read + person.records read", findDuplicateGroups: "people.list read", mergeMembers: "person.records edit" },
  "members": { setMemberRole: "person.signin edit", setMemberRoles: "person.signin edit",
    listNotes: "person.notes read", addNote: "person.notes edit", deleteNote: "person.notes edit", paymentsByMemberForAdmin: "person.payments read" },
  "members-create": { createMember: "people.list edit", createSpeakerContact: ["events part", { name: "Ada Nkemelu", email: "ada.nkemelu@example.org" }] },
  "members-history": { getMemberHistory: "record" },
  "members-list": { listMembers: "people.list part", listMembersForMap: "people.list read" },
  "members-photo": { uploadMemberPhoto: "person.basic edit", removeMemberPhoto: "person.basic edit", restoreMemberPhoto: "person.basic edit", getMemberPhoto: "none" },
  "members-record": { assertOpensRecord: "record", getMemberForAdmin: "record" },
  "members-update": { updateMember: "People write", assertKeyMayChangeMember: "none" },
  "people-facets": { listSpokeAtEvents: "people.list read" },
  // An empty search: nothing to look up, so no geocoder is asked.
  "people-map-place": { findMapPlace: ["people.list read + person.contact read", ""] },
  "people-lookup": { lookupPeople: "person.basic read", peopleByIds: "person.basic read" },
  "record-history": { recordChangeHistory: "record + person.records read" },
  "saved-views": { assertSavedViewsAccess: "people.list part", listSavedViews: "staff", listSavedViewsForPeople: "people.list part", createSavedView: "people.list part", deleteSavedView: "people.list part" },
  "work-location-save": { saveWorkLocationsFromForm: "none" },
  "work-locations": { addWorkLocation: "person.listing edit", removeWorkLocation: "person.listing edit", updateWorkLocation: "person.listing edit",
    setHomeAccessFeatures: "person.listing edit", setUseHomeAddress: "person.listing edit", auditAddressEdit: "none" },
};
