// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 🛑 AFTER THE EVENT THE ATTENDED BOX STAYS, TICKED BY DEFAULT. Once an event
// has passed every untouched place counts as attended (lib/event-attendance.ts
// `ticketAttended`), so the list after the event is where a no-show is
// unticked, and the certificates follow the boxes. A past list of fixed
// Attended / No-show tags left nobody able to correct it.

const EVENT = "22222222-2222-2222-2222-222222222222";

const row = (id: string, name: string, attended: boolean, extra: Record<string, unknown> = {}) => ({
  id,
  memberId: `00000000-0000-0000-0000-00000000000${id.slice(-1)}`,
  name,
  email: `${name.split(" ")[0]!.toLowerCase()}@example.org`,
  ticketType: "Member",
  bookedAt: "2026-09-01T10:00:00Z",
  pricePennies: 1200,
  accessNeeds: null,
  attended,
  cancelledAt: null,
  cancellationReason: null,
  isMember: true,
  isConcession: false,
  certificateIssued: false,
  ownSeat: true,
  ...extra,
});

const list = (past: boolean) => ({
  event: { id: EVENT, title: "Wonder, dread, attunement", slug: "wonder", date: "Tue 22 Sept 2026", startsAt: "2026-09-22T18:00:00Z", capacity: 80, cpdHours: 1.5, cancelled: false, past },
  counts: { booked: 3, cancelled: 1, placesLeft: 77, attended: 2, noShows: 1, members: 3, nonMembers: 0, concessions: 0, withAccessNeeds: 0, certificatesDue: 2 },
  rows: [
    row("11111111-1111-1111-1111-111111111111", "Xavier Abbott", true),
    row("11111111-1111-1111-1111-111111111112", "Cora Achkinadze", true),
    row("11111111-1111-1111-1111-111111111113", "Imogen Pellow", false),
    row("11111111-1111-1111-1111-111111111114", "Maria Dellow", false, { cancelledAt: "2026-09-10T10:00:00Z" }),
  ],
});

let past = true;
const posted: unknown[] = [];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  past = true;
  posted.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") posted.push(JSON.parse(String(init.body)));
      const body = url === `/api/events/${EVENT}/attendees` ? (init?.method === "POST" ? { ok: true } : list(past)) : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    }),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

const { AttendeesPanel } = await import("../../src/admin/EventAttendees");

async function render(): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <MemoryRouter>
        <AttendeesPanel id={EVENT} />
      </MemoryRouter>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

// Both drawings are in the DOM (the phone cards and the table), one hidden by
// breakpoint, so each person has two boxes that must agree.
const boxes = (name: string) => [...document.querySelectorAll<HTMLInputElement>(`input[type="checkbox"][aria-label="${name} attended"]`)];
const buttons = (label: string) => [...document.querySelectorAll("button")].filter((b) => b.textContent?.trim() === label);

describe("the attendee list after the event", () => {
  it("keeps a box on every booking, ticked where the place counts as attended", async () => {
    await render();
    for (const [name, ticked] of [
      ["Xavier Abbott", true],
      ["Cora Achkinadze", true],
      ["Imogen Pellow", false],
    ] as const) {
      const b = boxes(name);
      expect(b.length, name).toBe(2);
      for (const box of b) expect(box.checked, name).toBe(ticked);
    }
    // A cancelled place has no box: nobody was in it.
    expect(boxes("Maria Dellow")).toHaveLength(0);
  });

  it("unticking a no-show writes it, so the certificates follow", async () => {
    await render();
    await act(async () => {
      boxes("Cora Achkinadze")[0]!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(posted).toEqual([{ ticketId: "11111111-1111-1111-1111-111111111112", attended: false }]);
  });

  it("offers no Cancel once the event is over, and does before it", async () => {
    await render();
    expect(buttons("Cancel")).toHaveLength(0);
    expect(buttons("Cancel this booking")).toHaveLength(0);
    act(() => root?.unmount());
    host?.remove();
    past = false;
    await render();
    expect(buttons("Cancel").length).toBeGreaterThan(0);
  });
});
