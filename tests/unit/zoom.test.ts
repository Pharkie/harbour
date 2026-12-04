import { describe, expect, it, vi } from "vitest";

// The Zoom service is dormant until the three Server-to-Server OAuth creds are set
// (same pattern as SES/Stripe). The critical property: while dormant it must make
// NO network call and never throw — a booking must succeed whether or not Zoom is
// configured. These tests run with the env unset, which is how CI runs.

describe("zoom service (dormant)", () => {
  it("reports itself unconfigured when the creds are absent", async () => {
    const { isZoomConfigured } = await import("../../src/services/zoom.js");
    expect(await isZoomConfigured()).toBe(false);
  });

  it("every call short-circuits to not_configured without touching the network", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const zoom = await import("../../src/services/zoom.js");

    const results = [
      await zoom.createEventMeeting({ topic: "t", startsAt: new Date("2027-01-01T10:00:00Z"), durationMinutes: 60 }),
      await zoom.updateEventMeeting("1", { topic: "x" }),
      await zoom.endMeeting("1"),
      await zoom.deleteEventMeeting("1"),
      await zoom.addRegistrant("1", { email: "a@example.com", firstName: "A" }),
      await zoom.cancelRegistrant("1", "a@example.com"),
      await zoom.meetingParticipants("1"),
    ];

    for (const r of results) {
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("not_configured");
    }
    // The whole point of the dormant gate: no outbound request is even attempted.
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// Checking the credentials the office just pasted, before claiming to be connected
// to Zoom. Wrong credentials should fail in the Add-ons screen while somebody is
// looking at it, not weeks later when publishing an event quietly creates no
// meeting.
describe("zoom credential check", () => {
  /** Run the check against a canned token-endpoint response, with the three creds
   *  supplied through the env (the resolver's fallback source — no database here). */
  async function check(reply: { status: number; body: unknown } | Error) {
    for (const [k, v] of Object.entries({ ZOOM_ACCOUNT_ID: "a", ZOOM_CLIENT_ID: "b", ZOOM_CLIENT_SECRET: "c" })) process.env[k] = v;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    if (reply instanceof Error) fetchSpy.mockRejectedValue(reply);
    else fetchSpy.mockResolvedValue(new Response(JSON.stringify(reply.body), { status: reply.status }));
    try {
      const { verifyZoomCredentials, resetZoomToken } = await import("../../src/services/zoom.js");
      resetZoomToken(); // never answer from a token an earlier case minted
      return await verifyZoomCredentials();
    } finally {
      fetchSpy.mockRestore();
      for (const k of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"]) delete process.env[k];
    }
  }

  it("passes when Zoom mints a token", async () => {
    expect(await check({ status: 200, body: { access_token: "tok", expires_in: 3600 } })).toEqual({ ok: true });
  });

  it("REJECTS on Zoom's own 400, and passes its reason through", async () => {
    // The live endpoint answers bad credentials with
    // `400 {"reason":"Invalid client_id or client_secret","error":"invalid_client"}`.
    // Zoom knows which of the three is wrong and we don't, so its words are the
    // useful ones to show.
    const r = await check({ status: 400, body: { reason: "Invalid client_id or client_secret", error: "invalid_client" } });
    expect(r).toEqual({ ok: false, rejected: true, detail: "Zoom rejected these credentials: Invalid client_id or client_secret." });
  });

  it("does NOT reject when Zoom is merely unreachable or unwell", async () => {
    // 🛑 The distinction the whole type exists for. An outage, a timeout or a rate
    // limit is not evidence about the credentials, and must never be able to stop
    // the office turning an add-on on — `rejected` is what the enable path gates
    // on, so a false one here locks them out for someone else's outage.
    for (const r of [await check({ status: 503, body: {} }), await check({ status: 429, body: {} }), await check(new Error("network down"))]) {
      expect(r).toMatchObject({ ok: false, rejected: false });
    }
  });

  it("rejects when the credentials aren't set at all", async () => {
    for (const k of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"]) delete process.env[k];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { verifyZoomCredentials } = await import("../../src/services/zoom.js");
    expect(await verifyZoomCredentials()).toMatchObject({ ok: false, rejected: true });
    // Dormant means dormant: nothing is asked of the network.
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// A seat is booked with Zoom's answer awaited (event-zoom.ts
// `registerTicketHolder`), so a Zoom that accepts the connection and never
// replies would hold the member's booking, and a paid place's hand-off to
// Stripe, for as long as the socket lived. Every call carries a deadline.
describe("zoom calls have a deadline", () => {
  it("the token and the registration each carry an abort signal", async () => {
    for (const [k, v] of Object.entries({ ZOOM_ACCOUNT_ID: "a", ZOOM_CLIENT_ID: "b", ZOOM_CLIENT_SECRET: "c" })) process.env[k] = v;
    const signals: unknown[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      signals.push(init?.signal);
      const url = String(input);
      return url.includes("/oauth/token")
        ? new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }))
        : new Response(JSON.stringify({ registrant_id: "r1", join_url: "https://zoom.us/w/1?tk=x" }), { status: 201 });
    });
    try {
      const { addRegistrant, resetZoomToken } = await import("../../src/services/zoom.js");
      resetZoomToken();
      expect(await addRegistrant("123", { email: "a@example.org", firstName: "A" })).toMatchObject({ ok: true });
      expect(signals).toHaveLength(2);
      for (const s of signals) expect(s).toBeInstanceOf(AbortSignal);
    } finally {
      fetchSpy.mockRestore();
      for (const k of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"]) delete process.env[k];
    }
  });

  it("a registration that timed out is a failure the booking carries on past, not a throw", async () => {
    for (const [k, v] of Object.entries({ ZOOM_ACCOUNT_ID: "a", ZOOM_CLIENT_ID: "b", ZOOM_CLIENT_SECRET: "c" })) process.env[k] = v;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    try {
      const { addRegistrant, resetZoomToken } = await import("../../src/services/zoom.js");
      resetZoomToken();
      expect(await addRegistrant("123", { email: "a@example.org", firstName: "A" })).toMatchObject({ ok: false, reason: "error" });
    } finally {
      fetchSpy.mockRestore();
      for (const k of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"]) delete process.env[k];
    }
  });
});

// Attendance decides CPD, so the report is read whole and by registrant.
describe("zoom participant report", () => {
  it("asks for registrant ids and follows next_page_token to the end", async () => {
    for (const [k, v] of Object.entries({ ZOOM_ACCOUNT_ID: "a", ZOOM_CLIENT_ID: "b", ZOOM_CLIENT_SECRET: "c" })) process.env[k] = v;
    const urls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/oauth/token")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }));
      urls.push(url);
      return url.includes("next_page_token=p2")
        ? new Response(JSON.stringify({ participants: [{ registrant_id: "r2", name: "Two", duration: 120 }], next_page_token: "" }))
        : new Response(JSON.stringify({ participants: [{ registrant_id: "r1", user_email: "One@Example.org", name: "One", duration: 60 }], next_page_token: "p2" }));
    });
    try {
      const { meetingParticipants, resetZoomToken } = await import("../../src/services/zoom.js");
      resetZoomToken();
      const r = await meetingParticipants("123");
      expect(r.ok && r.participants.map((p) => [p.registrantId, p.email])).toEqual([
        ["r1", "one@example.org"],
        ["r2", null],
      ]);
      expect(urls).toHaveLength(2);
      for (const u of urls) expect(u).toContain("include_fields=registrant_id");
    } finally {
      fetchSpy.mockRestore();
      for (const k of ["ZOOM_ACCOUNT_ID", "ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"]) delete process.env[k];
    }
  });
});
