// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { can, roleReaches, STAFF_ROLES } from "../../src/lib/capabilities";

// 🛑 THE AUDIENCE PICKER IS DRAWN ONLY FOR A ROLE THE SERVICE LETS CHOOSE ONE.
// A reminder to book goes to a saved view, which takes the Emails section as
// well as the event (services/event-reminders.ts `addEventReminder`,
// tests/integration/event-email-scope.integration.test.ts). An event's Emails
// tab renders for every role that reaches Events; for each of them this checks
// that the Add button and the list of audiences are there exactly when the
// table says so, and that an Events admin still sees a reminder to book its
// event already carries.

const EVENT = "22222222-2222-2222-2222-222222222222";
const REMINDER = {
  id: "33333333-3333-3333-3333-333333333333",
  offsetDays: 21,
  offsetLabel: "3 weeks before",
  audienceKey: "view:1",
  audienceLabel: "Active members",
  sendAt: "2027-01-06T09:00:00Z",
  sentAt: null,
  recipientCount: 0,
  status: "scheduled",
};

let bookRows: unknown[] = [];
const fetched: string[] = [];

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  bookRows = [];
  fetched.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      fetched.push(String(url));
      const body =
        url === `/api/events/${EVENT}/reminders`
          ? {
              reminders: bookRows,
              eventStartsAt: "2027-01-27T18:00:00Z",
              attend: { enabled: true, status: "scheduled", sendAt: "2027-01-26T18:00:00Z", sentAt: null, recipientCount: 0, bookedCount: 3, locked: false },
            }
          : url === "/api/events/reminder-audiences"
            ? { audiences: [{ key: "view:1", kind: "view", name: "Active members", scope: "system", count: 600 }] }
            : null;
      return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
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

const { EventReminders } = await import("../../src/admin/EventReminders");

async function render(ui: ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<MemoryRouter>{ui}</MemoryRouter>);
  });
  // Let the fetches land and the lists draw.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

const addButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Add a reminder"));
const text = () => document.body.textContent ?? "";

const EVENT_ROLES = STAFF_ROLES.filter((r) => roleReaches(r, "events"));

describe("an event's reminders to book, as each role that reaches Events", () => {
  it("covers the roles it should: at least the superadmin and both Events roles", () => {
    expect(EVENT_ROLES).toEqual(expect.arrayContaining(["superadmin", "events_admin", "conference_organiser"]));
  });

  for (const role of EVENT_ROLES) {
    const chooses = can(role, "emails", "edit");
    it(`${role}: ${chooses ? "offers" : "does not offer"} an audience`, async () => {
      await render(<EventReminders eventId={EVENT} online={false} roles={role} />);
      expect(Boolean(addButton())).toBe(chooses);
      expect(fetched.includes("/api/events/reminder-audiences")).toBe(chooses);
      // The event's own people stay reachable whatever the role.
      expect(text()).toContain("Reminders for attendees");
      // An empty list is drawn only for somebody who can add to it.
      expect(text().includes("Reminders to book")).toBe(chooses);
    });
  }

  it("the Events roles are the ones that do not: they email their event's own people", () => {
    expect(can("events_admin", "emails", "edit")).toBe(false);
    expect(can("conference_organiser", "emails", "edit")).toBe(false);
    expect(can("superadmin", "emails", "edit")).toBe(true);
  });

  for (const role of ["events_admin", "conference_organiser"] as const) {
    it(`${role}: sees a reminder to book the event already has, and may remove it, with no Add`, async () => {
      bookRows = [REMINDER];
      await render(<EventReminders eventId={EVENT} online={false} roles={role} />);
      expect(text()).toContain("Reminders to book");
      expect(text()).toContain("Active members");
      expect(document.querySelector('button[aria-label="Remove the 3 weeks before reminder to Active members"]')).not.toBeNull();
      expect(addButton()).toBeUndefined();
    });
  }
});
