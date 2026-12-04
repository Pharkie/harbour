import { describe, expect, it } from "vitest";

import { mapSesEvent, nextStatus } from "../../src/services/email-events.js";

describe("nextStatus", () => {
  it("upgrades along the positive path only", () => {
    expect(nextStatus("sent", "delivered")).toBe("delivered");
    expect(nextStatus("delivered", "clicked")).toBe("clicked");
  });

  it("never downgrades (a late 'delivered' after a click stays clicked)", () => {
    expect(nextStatus("clicked", "delivered")).toBe("clicked");
  });

  it("moves to a terminal bounce/complaint from a positive state", () => {
    expect(nextStatus("delivered", "bounced")).toBe("bounced");
    expect(nextStatus("clicked", "complained")).toBe("complained");
  });

  it("holds a terminal state against later events", () => {
    expect(nextStatus("bounced", "delivered")).toBe("bounced");
    expect(nextStatus("complained", "clicked")).toBe("complained");
  });
});

describe("mapSesEvent", () => {
  it("maps the positive events", () => {
    expect(mapSesEvent("Delivery").status).toBe("delivered");
    expect(mapSesEvent("Click").status).toBe("clicked");
  });

  it("records nothing for an open", () => {
    expect(mapSesEvent("Open").status).toBeNull();
  });

  it("suppresses only permanent bounces", () => {
    expect(mapSesEvent("Bounce", "Permanent")).toEqual({ status: "bounced", suppress: "bounce" });
    expect(mapSesEvent("Bounce", "Transient")).toEqual({ status: "bounced" });
  });

  it("suppresses complaints", () => {
    expect(mapSesEvent("Complaint")).toEqual({ status: "complained", suppress: "complaint" });
  });

  it("ignores unknown event types", () => {
    expect(mapSesEvent("SomethingElse").status).toBeNull();
  });
});
