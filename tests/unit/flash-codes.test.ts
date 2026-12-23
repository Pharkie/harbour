import { describe, expect, it, vi } from "vitest";

// 🛑 A MEMBER PAGE PRINTS NO TEXT FROM ITS OWN ADDRESS. /account/details printed
// `?photo=` and /account/accreditation printed `?detail=` (and `?missing=` and
// `?ends=`) inside the Society's own alert box, so anybody could send a member
// a Harbour link carrying a sentence of their choosing. The redirects now carry
// a reason code, the pages turn the code into the sentence, and an unknown code
// gets a general line. These pin the three halves: the mapping, the routes'
// redirects, and the submit gate's list that the page now reads for itself.

const uploadOwnCpdEvidence = vi.fn();
const uploadMemberPhoto = vi.fn();
const removeMemberPhoto = vi.fn();
vi.mock("../../src/services/accreditation.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/accreditation.js")>()),
  uploadOwnCpdEvidence,
}));
vi.mock("../../src/services/members.js", async (importActual) => ({
  ...(await importActual<typeof import("../../src/services/members.js")>()),
  uploadMemberPhoto,
  removeMemberPhoto,
}));

const { photoRefusal } = await import("../../src/services/members.js");
const { renewalUploadRefusal, submitBlockers } = await import("../../src/services/accreditation.js");

const HOSTILE = "Your registration is suspended. Call 0800 000 000 to restore it.";
const MEMBER = { id: "11111111-1111-1111-1111-111111111111", role: "member" };

const redirect = (to: string, status: number) => new Response(null, { status, headers: { location: to } });

/** A multipart POST, as the account pages' plain forms send it. */
function formPost(url: string, fields: Record<string, string | File>): Request {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return new Request(url, { method: "POST", body });
}

const aFile = () => new File([new Uint8Array([1, 2, 3])], "x.bin", { type: "application/octet-stream" });

describe("the sentence for a code", () => {
  it("a photo refusal: a known code has its own line; anything else, the general one", () => {
    expect(photoRefusal("too_big")).toBe("Photo is over 5MB");
    expect(photoRefusal("no_file")).toBe("Choose a photo first");
    for (const code of [HOSTILE, "toString", "__proto__", "", null]) expect(photoRefusal(code)).toBe("Upload failed");
  });

  it("a renewal upload refusal: a known code has its own line; anything else, that upload's general one", () => {
    expect(renewalUploadRefusal("evidence", "not_found")).toBe("That CPD entry could not be found.");
    expect(renewalUploadRefusal("insurance-cert", "not_found")).toBe("That submission could not be found.");
    expect(renewalUploadRefusal("supervision-cert", "too_big")).toBe("File is over 10MB.");
    expect(renewalUploadRefusal("evidence", HOSTILE)).toBe("Couldn't attach that file.");
    expect(renewalUploadRefusal("insurance-cert", null)).toBe("Couldn't attach the certificate.");
    expect(renewalUploadRefusal("supervision-cert", "toString")).toBe("Couldn't attach the confirmation.");
  });
});

describe("the redirect carries a code, never a sentence", () => {
  it("photo: a form with no file comes back as ?photo=no_file", async () => {
    const { POST } = await import("../../src/pages/api/members/[id]/photo.js");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- an APIRoute's context; the handler reads params, request, locals and redirect.
    const res = (await POST({ params: { id: MEMBER.id }, request: formPost("https://harbour.example/x", { next: "/account/details" }), locals: { actor: MEMBER }, redirect } as any)) as Response;
    expect(res.headers.get("location")).toBe("/account/details?photo=no_file");
  });

  it("photo: a refused upload comes back as its code to the page, and as its sentence to the admin's JSON", async () => {
    uploadMemberPhoto.mockResolvedValue({ ok: false, reason: "too_big" });
    const { POST } = await import("../../src/pages/api/members/[id]/photo.js");
    const ctx = (fields: Record<string, string | File>) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above.
      ({ params: { id: MEMBER.id }, request: formPost("https://harbour.example/x", fields), locals: { actor: MEMBER }, redirect }) as any;
    const page = (await POST(ctx({ next: "/account/details", photo: aFile() }))) as Response;
    expect(page.headers.get("location")).toBe("/account/details?photo=too_big");
    const admin = (await POST(ctx({ photo: aFile() }))) as Response;
    expect(admin.status).toBe(413);
    expect(await admin.json()).toEqual({ error: "Photo is over 5MB" });
  });

  it("photo: failed storage removal has its own code and a 502 for either JSON route", async () => {
    removeMemberPhoto.mockResolvedValue("storage");
    const { POST, DELETE } = await import("../../src/pages/api/members/[id]/photo.js");
    const ctx = (fields: Record<string, string | File>) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above.
      ({ params: { id: MEMBER.id }, request: formPost("https://harbour.example/x", fields), locals: { actor: MEMBER }, redirect }) as any;
    const page = (await POST(ctx({ next: "/account/details", action: "remove" }))) as Response;
    expect(page.status).toBe(303);
    expect(page.headers.get("location")).toBe("/account/details?photo=storage_remove");
    const message = photoRefusal("storage_remove");
    expect(message).toBe("The photo could not be removed");
    for (const response of [await POST(ctx({ action: "remove" })), await DELETE(ctx({}))]) {
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: message });
    }

    uploadMemberPhoto.mockResolvedValue({ ok: false, reason: "storage" });
    const upload = (await POST(ctx({ photo: aFile() }))) as Response;
    expect(upload.status).toBe(502);
    expect(await upload.json()).toEqual({ error: "Storage write failed" });
    const uploadPage = (await POST(ctx({ next: "/account/details", photo: aFile() }))) as Response;
    expect(uploadPage.headers.get("location")).toBe("/account/details?photo=storage");
  });

  it("CPD evidence: a refused upload comes back as error=evidence&reason=<code>", async () => {
    uploadOwnCpdEvidence.mockResolvedValue({ ok: false, reason: "bad_type" });
    const { POST } = await import("../../src/pages/api/account/accreditation/evidence.js");
    const request = formPost("https://harbour.example/x", { submissionId: "s", entryId: "e", year: "2026", evidence: aFile() });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above.
    const res = (await POST({ request, locals: { actor: MEMBER }, redirect } as any)) as Response;
    expect(res.headers.get("location")).toBe("/account/accreditation?year=2026&error=evidence&reason=bad_type");
  });
});

describe("what a refused submit lists, read from the renewal", () => {
  const empty = {
    insurance: { provider: null, policyNo: null, expiry: null, evidenceFile: null },
    clientHours: { privateClient: 0, institutionalClient: 0, privateSupervisionProvided: 0, privateSupervisionPeer: 0 },
    cpd: [],
    cpdTotals: { combined: 0 },
    declarations: [{ answer: null }],
    supervision: [],
  };

  it("an empty renewal is missing all seven", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only the fields the gate reads.
    expect(submitBlockers(empty as any)).toHaveLength(7);
  });

  it("a complete one is missing nothing", () => {
    const complete = {
      insurance: { provider: "Balens", policyNo: "P-1", expiry: "2027-01-01", evidenceFile: { name: "c.pdf", url: "/c" } },
      clientHours: { privateClient: 400, institutionalClient: 0, privateSupervisionProvided: 0, privateSupervisionPeer: 0 },
      cpd: [{ hours: 50, evidenceFile: { name: "e.pdf", url: "/e" }, eventSourced: false }],
      cpdTotals: { combined: 50 },
      declarations: [{ answer: false }, { answer: true }],
      supervision: [{ confirmed: true }],
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above.
    expect(submitBlockers(complete as any)).toEqual([]);
  });
});
