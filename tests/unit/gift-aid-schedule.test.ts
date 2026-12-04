import { describe, expect, it } from "vitest";

import {
  HMRC_SCHEDULE_COLUMNS,
  scheduleAmount,
  scheduleDate,
  scheduleHouse,
  scheduleName,
  scheduleRow,
  ukSchedulePostcode,
} from "../../src/lib/gift-aid-claims.js";

// HMRC's Gift Aid donations schedule (Charities Online): what each cell of a
// row must hold. The rules are the spreadsheet's own, printed above its table.

describe("the HMRC donations schedule", () => {
  it("has the spreadsheet's columns, in its order", () => {
    expect(HMRC_SCHEDULE_COLUMNS).toEqual([
      "Item",
      "Title",
      "First name",
      "Last name",
      "House name or number",
      "Postcode",
      "Aggregated donations",
      "Sponsored event",
      "Donation date",
      "Amount",
    ]);
  });

  describe("names", () => {
    it("files the first word as the first name, with no spaces, and the rest as the last", () => {
      expect(scheduleName("Imogen Thwaite")).toEqual({ title: "", first: "Imogen", last: "Thwaite" });
      expect(scheduleName("Jan van der Berg")).toEqual({ title: "", first: "Jan", last: "van der Berg" });
    });

    it("uses the donor's own last name when their record makes up the declared name", () => {
      expect(scheduleName("Mary Ann Hart", { firstName: "Mary Ann", lastName: "Hart" })).toEqual({ title: "", first: "Mary", last: "Hart" });
      // A name declared differently from the record is filed as declared.
      expect(scheduleName("Mary Hart-Lowe", { firstName: "Mary Ann", lastName: "Hart" })).toEqual({ title: "", first: "Mary", last: "Hart Lowe" });
    });

    it("turns a hyphen in a double-barrelled last name into a space", () => {
      expect(scheduleName("Nadia Okoro-Clarke").last).toBe("Okoro Clarke");
    });

    it("moves a typed title into Title, without its full stop", () => {
      expect(scheduleName("Dr. Nadia Okoro")).toEqual({ title: "Dr", first: "Nadia", last: "Okoro" });
      expect(scheduleName("Prof Henry House Martin")).toEqual({ title: "Prof", first: "Henry", last: "House Martin" });
    });

    it("files a single name as the last name", () => {
      expect(scheduleName("Madonna")).toEqual({ title: "", first: "", last: "Madonna" });
    });

    it("keeps to 35 characters", () => {
      const { last } = scheduleName(`Ann ${"Featherstonehaugh ".repeat(3)}`);
      expect(last.length).toBeLessThanOrEqual(35);
    });
  });

  describe("addresses", () => {
    it("takes the house number from the start of the first line", () => {
      expect(scheduleHouse("14 Wrenfold Lane, Ashby Cleeve", true)).toBe("14");
      expect(scheduleHouse("152A Mill Road, Leeds", true)).toBe("152A");
      expect(scheduleHouse("14-16 High Street, Bath", true)).toBe("14-16");
    });

    it("takes the house name when the first line has no number", () => {
      expect(scheduleHouse("Rose Cottage, Mill Lane, Ludlow", true)).toBe("Rose Cottage");
    });

    it("files a donor outside the UK with their address and X for the postcode", () => {
      expect(ukSchedulePostcode("75001")).toBeNull();
      expect(scheduleHouse("100 Champs Elysees, Paris", false, "75001")).toBe("100 Champs Elysees, Paris, 75001");
      // Forty characters at most, ending on a whole word.
      const long = scheduleHouse("Apartment 12, 300 Avenue des Champs-Elysees, Paris, France", false);
      expect(long.length).toBeLessThanOrEqual(40);
      expect(long).toBe("Apartment 12, 300 Avenue des");
    });

    it("writes a UK postcode in capitals with one space", () => {
      expect(ukSchedulePostcode("kx72pl")).toBe("KX7 2PL");
      expect(ukSchedulePostcode(" sw1a  1aa ")).toBe("SW1A 1AA");
    });

    it("carries no postcode for the Isle of Man or the Channel Islands", () => {
      expect(ukSchedulePostcode("IM1 1AA")).toBeNull();
      expect(ukSchedulePostcode("JE2 3AB")).toBeNull();
      expect(ukSchedulePostcode("GY1 1AA")).toBeNull();
    });
  });

  it("writes the date as DD/MM/YY and the amount with two places and no £", () => {
    expect(scheduleDate("2026-04-03")).toBe("03/04/26");
    expect(scheduleAmount(2500)).toBe("25.00");
    expect(scheduleAmount(636)).toBe("6.36");
  });

  it("builds a row Item first, leaving Aggregated donations and Sponsored event blank", () => {
    expect(
      scheduleRow(3, {
        declarantName: "Imogen Thwaite",
        address: "14 Wrenfold Lane, Ashby Cleeve",
        postcode: "KX7 2PL",
        donatedOn: "2026-09-30",
        amountPennies: 4000,
      }),
    ).toEqual(["3", "", "Imogen", "Thwaite", "14", "KX7 2PL", "", "", "30/09/26", "40.00"]);
    expect(
      scheduleRow(1, { declarantName: "Nadia Okoro", address: "100 Champs Elysees, Paris, France", postcode: null, donatedOn: "2026-09-01", amountPennies: 1000 }),
    ).toEqual(["1", "", "Nadia", "Okoro", "100 Champs Elysees, Paris, France", "X", "", "", "01/09/26", "10.00"]);
  });
});
