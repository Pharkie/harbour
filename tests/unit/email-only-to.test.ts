import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { deliveryStamp, emailModeRefusal, isDiverting, isStaffOnly, modeRefusalOf, onlyTo, onlyToAddresses, onlyToWarning, parseOnlyTo, reachedMember, STAFF_ONLY_STAMP } from "../../src/lib/email-only-to";

/**
 * EMAIL_ONLY_TO=staff: the pure half. Who counts as staff needs the database
 * and is in tests/integration/email-staff-only.integration.test.ts, with the
 * transport, the record and a campaign.
 */

const withEnv = <T,>(vars: Record<string, string | undefined>, fn: () => T): T => {
  const before: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) before[k] = process.env[k];
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    return fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

describe("parseOnlyTo", () => {
  it("knows one value, in any case and with any surrounding space", () => {
    expect(parseOnlyTo("staff")).toBe("staff");
    expect(parseOnlyTo(" Staff ")).toBe("staff");
  });

  it("reads empty as unset: the compose file's `${VAR:-}`", () => {
    expect(parseOnlyTo(undefined)).toBeNull();
    expect(parseOnlyTo("")).toBeNull();
    expect(parseOnlyTo("   ")).toBeNull();
  });

  it("calls anything else unknown, which refuses sending rather than guessing", () => {
    expect(parseOnlyTo("committee")).toBe("unknown");
    expect(parseOnlyTo("alan@example.org, not-an-address")).toBe("unknown");
  });
});

describe("one mode at a time", () => {
  it("refuses both modes together", () => {
    expect(modeRefusalOf("staff", ["alan@example.org"])).toContain("both set");
  });

  it("refuses an unknown value, naming it", () => {
    expect(modeRefusalOf("committee", [])).toContain('"committee"');
  });

  it("accepts either mode alone, and neither", () => {
    expect(modeRefusalOf("staff", [])).toBeNull();
    expect(modeRefusalOf(null, ["alan@example.org"])).toBeNull();
    expect(modeRefusalOf(null, [])).toBeNull();
  });

  it("reads the environment at call time", () => {
    expect(withEnv({ EMAIL_ONLY_TO: "staff", EMAIL_REDIRECT_TO: "alan@example.org" }, emailModeRefusal)).toContain("both set");
    expect(withEnv({ EMAIL_ONLY_TO: "staff", EMAIL_REDIRECT_TO: undefined }, emailModeRefusal)).toBeNull();
    expect(withEnv({ EMAIL_ONLY_TO: "staff", EMAIL_REDIRECT_TO: undefined }, onlyTo)).toBe("staff");
    expect(withEnv({ EMAIL_ONLY_TO: "", EMAIL_REDIRECT_TO: undefined }, isStaffOnly)).toBe(false);
  });
});

describe("the stamp a row is written with", () => {
  it("is the staff-only marker in staff-only mode, the redirect's addresses under a redirect, and null otherwise", () => {
    expect(withEnv({ EMAIL_ONLY_TO: "staff", EMAIL_REDIRECT_TO: undefined }, deliveryStamp)).toBe(STAFF_ONLY_STAMP);
    expect(withEnv({ EMAIL_ONLY_TO: undefined, EMAIL_REDIRECT_TO: "alan@example.org" }, deliveryStamp)).toBe("alan@example.org");
    expect(withEnv({ EMAIL_ONLY_TO: undefined, EMAIL_REDIRECT_TO: undefined }, deliveryStamp)).toBeNull();
  });

  it("is not an address, so it can never be read as one", () => {
    expect(STAFF_ONLY_STAMP).not.toContain("@");
  });

  it("counts as diverting in either mode, and not otherwise", () => {
    expect(withEnv({ EMAIL_ONLY_TO: "staff", EMAIL_REDIRECT_TO: undefined }, isDiverting)).toBe(true);
    expect(withEnv({ EMAIL_ONLY_TO: undefined, EMAIL_REDIRECT_TO: "alan@example.org" }, isDiverting)).toBe(true);
    expect(withEnv({ EMAIL_ONLY_TO: undefined, EMAIL_REDIRECT_TO: undefined }, isDiverting)).toBe(false);
  });
});

describe("reachedMember: the one reading of the stamp", () => {
  it("an unstamped row reached them", () => {
    expect(reachedMember(null, false)).toBe(true);
  });

  it("a staff-only row reached a staff member and nobody else", () => {
    expect(reachedMember(STAFF_ONLY_STAMP, true)).toBe(true);
    expect(reachedMember(STAFF_ONLY_STAMP, false)).toBe(false);
  });

  it("a redirected row reached nobody it was addressed to, staff or not", () => {
    expect(reachedMember("alan@example.org", true)).toBe(false);
    expect(reachedMember("alan@example.org", false)).toBe(false);
  });
});

describe("a list of addresses", () => {
  it("parses a comma-separated list, trimmed, lower-cased and deduped", () => {
    expect(parseOnlyTo("alan@example.org")).toBe("list");
    expect(parseOnlyTo(" Alan@Example.org , ben@example.org,")).toBe("list");
    expect(withEnv({ EMAIL_ONLY_TO: " Alan@Example.org , ben@example.org, alan@example.org", EMAIL_REDIRECT_TO: undefined }, onlyToAddresses)).toEqual(["alan@example.org", "ben@example.org"]);
    expect(withEnv({ EMAIL_ONLY_TO: "staff", EMAIL_REDIRECT_TO: undefined }, onlyToAddresses)).toEqual([]);
  });

  it("refuses junk in the list, and a list beside the redirect", () => {
    expect(modeRefusalOf("alan@example.org, ben", [])).toContain("comma-separated list");
    expect(modeRefusalOf("alan@example.org", ["ben@example.org"])).toContain("both set");
    expect(modeRefusalOf("alan@example.org", [])).toBeNull();
  });

  it("stamps the list on the row, is diverting, and is not staff-only", () => {
    const env = { EMAIL_ONLY_TO: "alan@example.org, ben@example.org", EMAIL_REDIRECT_TO: undefined };
    expect(withEnv(env, deliveryStamp)).toBe("only to: alan@example.org, ben@example.org");
    expect(withEnv(env, isDiverting)).toBe(true);
    expect(withEnv(env, isStaffOnly)).toBe(false);
  });

  it("reads a list-mode row as reached only by a listed member, staff or not", () => {
    const stamp = "only to: alan@example.org, ben@example.org";
    expect(reachedMember(stamp, false, "Alan@Example.org")).toBe(true);
    expect(reachedMember(stamp, true, "erin@example.org"), "a staff role does not let her through").toBe(false);
    expect(reachedMember(stamp, false, null)).toBe(false);
  });

  it("names a few addresses in its warning and only counts many", () => {
    expect(onlyToWarning(["alan@example.org"])).toContain("(alan@example.org)");
    expect(onlyToWarning(["a@example.net", "b@example.net", "c@example.net", "d@example.net"])).not.toContain("a@example.net");
  });
});

describe("the pure module", () => {
  it("holds no client, no fetch and no database", () => {
    const src = readFileSync(join(import.meta.dirname, "../../src/lib/email-only-to.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const forbidden of ["fetch(", "AwsClient", "postgres(", "db/client"]) expect(code).not.toContain(forbidden);
  });

  it("is applied in the transport, before the SES request is built", () => {
    const ses = readFileSync(join(import.meta.dirname, "../../src/services/ses.ts"), "utf8");
    const filtered = ses.indexOf("staffAddressesAmong(");
    expect(filtered).toBeGreaterThan(-1);
    expect(filtered).toBeLessThan(ses.indexOf("applyEmailRedirect({"));
    expect(filtered).toBeLessThan(ses.indexOf("const body = {"));
  });
});
