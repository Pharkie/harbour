// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StaffRole } from "../../src/lib/capabilities";
import type { Me } from "../../src/admin/data";
import { MeContext } from "../../src/admin/me-context";

// A section's side menu is drawn on every screen its buttons open, with that
// screen's button current, and a button that opens ANOTHER section carries the
// ↗ and is never current (docs/harbour-ia.md).

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ groups: [] }), { status: 200, headers: { "content-type": "application/json" } })),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

const meAs = (...roles: StaffRole[]): Me => ({ name: "Ed Itor", initials: "EI", email: "ed@example.org", role: roles.join(", "), roles, ukcpRenewals: true });

async function render(at: string, me: Me, ui: ReactElement): Promise<void> {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <MemoryRouter initialEntries={[at]}>
        <MeContext.Provider value={me}>{ui}</MeContext.Provider>
      </MemoryRouter>,
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
}

const link = (starts: string): HTMLAnchorElement => {
  const a = [...document.querySelectorAll("a")].find((el) => el.textContent?.startsWith(starts));
  if (!a) throw new Error(`no link starting "${starts}" in: ${document.body.textContent}`);
  return a;
};
const current = (starts: string) => link(starts).getAttribute("aria-current");
const leaves = (starts: string) => {
  const a = link(starts);
  // Hidden from the accessible name: the icon is aria-hidden too, so look for
  // the hidden element that IS the arrow.
  const arrow = [...a.querySelectorAll("[aria-hidden='true']")].some((el) => el.textContent === " ↗");
  return a.textContent?.endsWith(" ↗") === true && arrow;
};

const { EventsSidebar, JournalSidebar, PeopleSidebar, usePeopleRail } = await import("../../src/admin/SectionRails");
const { WebsiteSidebar } = await import("../../src/admin/WebsiteNav");

describe("the Journal's side menu", () => {
  it("marks Journal settings current on its own screen", async () => {
    await render("/journal/settings", meAs("journal_admin"), <JournalSidebar />);
    expect(current("Journal settings")).toBe("page");
    expect(current("Authors")).toBeNull();
  });

  it("marks Journal readership as leaving the section, and never current", async () => {
    await render("/reports/journal-readership", meAs("superadmin"), <JournalSidebar />);
    expect(leaves("Journal readership")).toBe(true);
    expect(current("Journal readership")).toBeNull();
    expect(leaves("Authors")).toBe(false);
  });
});

describe("Website's side menu", () => {
  it("marks Redirects current on its screen, and Broken links as leaving", async () => {
    await render("/website/redirects", meAs("website_editor"), <WebsiteSidebar />);
    expect(current("Redirects")).toBe("page");
    expect(current("Pages")).toBeNull();
    expect(leaves("Broken links")).toBe(true);
  });

  it("never marks Broken links current, even on Broken links", async () => {
    await render("/reports/broken-links", meAs("website_editor"), <WebsiteSidebar />);
    expect(current("Broken links")).toBeNull();
  });
});

describe("People's side menu", () => {
  it("marks the screen it is on, and counts the duplicates it is given", async () => {
    await render("/duplicates", meAs("superadmin"), <PeopleSidebar dupCount={3} />);
    expect(current("Resolve duplicates (3)")).toBe("page");
    expect(current("Add person")).toBeNull();
  });

  it("offers UKCP renewals only while the UKCP renewals switch shows them", async () => {
    await render("/duplicates", meAs("superadmin"), <PeopleSidebar dupCount={0} />);
    expect(document.body.textContent).toContain("UKCP renewals");
    act(() => root?.unmount());
    host?.remove();
    root = null;
    await render("/duplicates", { ...meAs("superadmin"), ukcpRenewals: false }, <PeopleSidebar dupCount={0} />);
    expect(document.body.textContent).not.toContain("UKCP renewals");
  });

  it("is not drawn for a role with no People list", async () => {
    function Probe() {
      return <>{usePeopleRail() ?? "no menu"}</>;
    }
    await render("/renewals", meAs("registration_officer"), <Probe />);
    expect(document.body.textContent).toBe("no menu");
  });
});

describe("a section's own settings", () => {
  it("is current on its own screen and not on the list", async () => {
    await render("/events/settings", meAs("superadmin"), <EventsSidebar />);
    expect(current("Event settings")).toBe("page");
    act(() => root?.unmount());
    host?.remove();
    root = null;
    await render("/events", meAs("superadmin"), <EventsSidebar />);
    expect(current("Event settings")).toBeNull();
  });
});
