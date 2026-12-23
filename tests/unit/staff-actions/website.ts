// What Website's staff actions need, by the service file that holds
// each (staff-actions-table.ts). Not a test file.

import { NOTHING, type Entry } from "./types.js";

export const WEBSITE_ACTIONS: Record<string, Record<string, Entry>> = {
  "agent-menu": { menuTree: "website read", assertMenuReorder: "website edit", reorderMenuForKey: "website edit", assertMenuMove: "website edit", moveMenuEntryForKey: "website edit",
    assertMenuAdd: "website edit", addMenuEntryForKey: "website edit", assertMenuRemove: "website edit", removeMenuEntryForKey: "website edit" },
  "agent-website": { assertPageMove: "website edit", movePageForKey: "website edit", assertPageUnpublish: "website edit", unpublishPageForKey: "website edit",
    assertPageDelete: "website edit", deletePageForKey: "website edit", assertRedirectStop: "website edit", stopRedirectForKey: "website edit", assertOrganise: "website edit",
    assertNamedPageChange: "website edit", changeNamedPageForKey: "website edit", assertSectionSwitch: "website edit", switchSectionForKey: "website edit",
    assertSiteSwitchForKey: "settings edit", switchSiteForKey: "settings edit" },
  "agent-website-files": { assertFileDelete: "website edit", deleteFileForKey: "website edit", assertFolderAccess: "website edit", folderAccessForKey: "website edit",
    // content_base64 with no content_type: refused as invalid once the door is passed.
    uploadCheck: ["website part or journal edit", NOTHING, { file_name: "x.csv", content_base64: "YQ==" }],
    uploadForKey: ["website part or journal edit", NOTHING, { file_name: "x.csv", content_base64: "YQ==" }] },
  "site-file-bin": { listBin: "website edit", restoreFile: "website edit", purgeFile: "website edit", emptyBin: "website edit" },
  "content-links": { brokenLinkReport: "website read", brokenLinkCounts: "website read", markLink: "website edit" },
  "site-addresses": { auditAddresses: "none", assertMayActOnJournalPage: "none", assertKeyKeepsForward: "none", assertAddressesFree: "none", auditDroppedForwards: "none" },
  "site-export": { exportWebsite: "website read" },
  "site-media": { listFolders: "website read", listFoldersWithLists: "website part or journal edit", listFilesWithLists: "website part or journal edit", assertLibraryUpload: "website part or journal edit", createFolder: "website edit", renameFolder: "website edit", setFolderMembersOnly: "website edit", moveFolder: "website edit",
    moveFolderTo: "website edit", deleteFolder: "website edit", ensureFolder: "website edit", ensureFolderById: "website edit", listFiles: "website read", uploadFile: "website part or journal edit", checkUpload: ["website part or journal edit", { bytes: new Uint8Array(), mime: "text/csv" }],
    updateFile: "website edit", replaceFile: "website edit", replaceFileKeeping: "website edit", moveFiles: "website edit", fileLinkLines: "website edit", deleteFile: "website edit", canReadMembersOnly: "none", listImages: "website read", listPictures: ["website read", "website"],
    uploadPicture: ["website edit", "website"], describePicture: ["website edit", "website"] },
  "site-nav": { listNavTree: "website read", listNav: "website read", navTargets: "website read", setNav: "website edit", reorderNavLevel: "website edit", moveNavEntry: "website edit", planNavMove: "website edit",
    addNavEntry: "website edit", removeNavEntry: "website edit", planNavAdd: "website edit", planNavRemoval: "website edit" },
  // 🛑 A JOURNAL PAGE IS THE JOURNAL'S (services/site-pages.ts `assertPageAccess`):
  // Website or Journal reads it, only Journal changes it. The sweep calls these
  // on an id that names no page, which answers as a Website page; their gate on
  // a journal page is swept in journal-pages-access.integration.test.ts.
  "site-pages": { listPages: "website part", getPage: "website read", createPage: "website edit", saveDraft: "website edit", movePage: "website edit", publishPage: "website edit",
    unpublishPage: "website edit", setSectionsOffline: "website edit", deletePage: "website edit", ensureFieldPage: "website edit", getDraftPageFields: "none",
    getDraftPage: "website read", listVersions: "website read", restoreVersion: "website edit", pagesLinkingTo: "website read", listLinkablePages: "website part",
    listLinkablePagesForJournal: "journal edit", listJournalPages: "journal read", findablePages: "website part or journal read", assertPageAccess: "none", assertCarriesOnlyWhatItMay: "none", listRedirects: "website read",
    listAllRedirects: "website read", deleteRedirect: "website edit", editablePageFor: "none" },
};
