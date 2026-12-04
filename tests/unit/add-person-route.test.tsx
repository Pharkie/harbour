// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { landingPath, STAFF_ROLES, type StaffRole } from "../../src/lib/capabilities";
import { assertSection, type Actor } from "../../src/services/authz";

// /admin/people/new draws the Add person form only for a role `createMember`
// would let save it: People write. A typed URL from any other role goes to its
// own home rather than to a form refused on submit.

const allows = (gate: () => void): boolean => {
  try {
    gate();
    return true;
  } catch {
    return false;
  }
};

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 404, headers: { "content-type": "application/json" } })),
  );
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

const { default: AdminApp } = await import("../../src/admin/AdminApp");

async function openAs(role: StaffRole): Promise<void> {
  window.history.replaceState(null, "", "/admin/people/new");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<AdminApp me={{ name: "Sam Staff", initials: "SS", email: "sam@example.org", role, roles: [role], ukcpRenewals: true }} />);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

const formDrawn = () => [...document.querySelectorAll("h1")].some((h) => h.textContent?.trim() === "Add a person");

describe("/admin/people/new", () => {
  for (const role of STAFF_ROLES) {
    const saves = allows(() => assertSection({ id: "00000000-0000-0000-0000-000000000001", role } as Actor, "people", "write"));
    it(`${saves ? "draws the form" : "sends away"}: ${role}`, async () => {
      await openAs(role);
      expect(formDrawn()).toBe(saves);
      expect(window.location.pathname).toBe(saves ? "/admin/people/new" : `/admin${landingPath({ role })}`);
    });
  }
});
