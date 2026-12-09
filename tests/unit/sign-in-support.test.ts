import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { pausedSentence, waitFromQuery, waitText } from "../../src/lib/sign-in-pause.js";
import { passwordProblem, PASSWORD_MESSAGES, rangeHasSuffix } from "../../src/lib/password-rules.js";
import { addressOf, networkOf } from "../../src/services/rate-limit.js";
import { deviceCookieValid, deviceCookieValue } from "../../src/services/device-cookie.js";
import { isBreachedPassword } from "../../src/services/breached-passwords.js";

describe("the paused message", () => {
  it("reads the wait as a minute, minutes or an hour", () => {
    expect(waitText(1)).toBe("1\u00a0minute");
    expect(waitText(60)).toBe("1\u00a0minute");
    expect(waitText(61)).toBe("2\u00a0minutes");
    expect(waitText(900)).toBe("15\u00a0minutes");
    expect(waitText(3540)).toBe("59\u00a0minutes");
    expect(waitText(3541)).toBe("1\u00a0hour");
    expect(waitText(7200)).toBe("2\u00a0hours");
    expect(waitText(7201)).toBe("3\u00a0hours");
    expect(waitText(86400)).toBe("24\u00a0hours");
    expect(waitText(999999)).toBe("24\u00a0hours");
  });
  it("is the agreed sentence", () => {
    expect(pausedSentence(60)).toBe("For your security, sign-in is paused. Try again in 1\u00a0minute");
  });
  it("falls back to 15 minutes for a query it cannot read", () => {
    expect(waitFromQuery(null)).toBe(900);
    expect(waitFromQuery("abc")).toBe(900);
    expect(waitFromQuery("60")).toBe(60);
  });
});

describe("networkOf", () => {
  it("gives the /24 of an IPv4 address", () => expect(networkOf("198.51.100.77")).toBe("198.51.100.0/24"));
  it("gives the /48 of an IPv6 address, compressed or not", () => {
    expect(networkOf("2001:db8:1:5::7")).toBe("2001:db8:1::/48");
    expect(networkOf("2001:0db8:0001:ffff:0:0:0:1")).toBe("2001:db8:1::/48");
    expect(networkOf("::1")).toBe("0:0:0::/48");
  });
  it("treats an IPv4-mapped address as its IPv4 address", () => expect(networkOf("::ffff:198.51.100.9")).toBe("198.51.100.0/24"));
  it("is null for what is not an address", () => {
    expect(networkOf("unknown")).toBeNull();
    expect(networkOf("999.1.1.1")).toBeNull();
    expect(networkOf("")).toBeNull();
  });
});

describe("addressOf", () => {
  it("is the IPv4 address itself, and the /64 of an IPv6 one", () => {
    expect(addressOf("198.51.100.77")).toBe("198.51.100.77");
    expect(addressOf("2001:db8:1:5:a:b:c:d")).toBe("2001:db8:1:5::/64");
    expect(addressOf("2001:db8:1:5::7")).toBe("2001:db8:1:5::/64");
    expect(addressOf("::ffff:198.51.100.9")).toBe("198.51.100.9");
    expect(addressOf("unknown")).toBe("unknown");
  });
});

describe("the device cookie", () => {
  const email = "ada.harrow@example.org";
  const stamp = "0123456789abcdef";
  beforeEach(() => vi.stubEnv("UNSUBSCRIBE_SECRET", "test-device-cookie-secret-value"));
  afterEach(() => vi.unstubAllEnvs());
  it("is good for its own account and password until it expires, and for nobody else", () => {
    const now = Date.now();
    const value = deviceCookieValue(email, stamp, now)!;
    expect(deviceCookieValid(value, email, stamp, now)).toBe(true);
    expect(deviceCookieValid(value, " ADA.Harrow@example.org ", stamp, now)).toBe(true);
    expect(deviceCookieValid(value, "someone.else@example.org", stamp, now)).toBe(false);
    expect(deviceCookieValid(value, email, "fedcba9876543210", now)).toBe(false);
    expect(deviceCookieValid(value, email, stamp, now + 91 * 24 * 3600 * 1000)).toBe(false);
  });
  it("is refused when forged, truncated or empty", () => {
    const value = deviceCookieValue(email, stamp)!;
    const [expires] = value.split(".");
    expect(deviceCookieValid(`${expires}.forged`, email, stamp)).toBe(false);
    expect(deviceCookieValid(`${Number(expires) + 1000}.${value.split(".")[1]}`, email, stamp)).toBe(false);
    expect(deviceCookieValid("", email, stamp)).toBe(false);
    expect(deviceCookieValid(null, email, stamp)).toBe(false);
  });
  it("does not exist without a real signing secret", () => {
    vi.stubEnv("UNSUBSCRIBE_SECRET", "");
    vi.stubEnv("TWO_FACTOR_KEY", "");
    expect(deviceCookieValue(email, stamp)).toBeNull();
    expect(deviceCookieValid("1999999999.anything", email, stamp)).toBe(false);
  });
});

describe("breached passwords", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  // SHA-1("hunter2-example") is irrelevant: the stub answers by the suffix it is asked about.
  const stub = (answer: (url: string) => Response | Promise<Response>) => {
    vi.stubEnv("HIBP_RANGE_URL", "https://hibp.test/range/");
    const f = vi.fn(async (url: string, _init?: RequestInit) => answer(url));
    vi.stubGlobal("fetch", f);
    return f;
  };

  it("matches a suffix with a real count, not padding", () => {
    expect(rangeHasSuffix("AAA:0\r\nBBB:12\r\n", "BBB")).toBe(true);
    expect(rangeHasSuffix("AAA:0\r\nBBB:12\r\n", "AAA")).toBe(false);
    expect(rangeHasSuffix("", "AAA")).toBe(false);
  });

  it("sends only five hex characters, asks for padding, and refuses a listed password", async () => {
    // The first five hex characters of this password's SHA-1 are 5BAA6.
    const f = stub(() => new Response("1E4C9B93F3F0682250B6CF8331B7"+"EE68FD8:9545824\r\n0000000000000000000000000000000000A:0\r\n"));
    expect(await isBreachedPassword("password")).toBe(true);
    const [url, init] = f.mock.calls[0]!;
    expect(url).toBe("https://hibp.test/range/5BAA6");
    expect((init!.headers as Record<string, string>)["Add-Padding"]).toBe("true");
  });

  it("allows a password that is not listed", async () => {
    stub(() => new Response("0000000000000000000000000000000000A:0\r\n"));
    expect(await isBreachedPassword("a long and unguessable sentence")).toBe(false);
  });

  it("allows the password, and logs, when HIBP cannot be reached or refuses", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    stub(() => Promise.reject(new Error("offline")));
    expect(await isBreachedPassword("password")).toBe(false);
    stub(() => new Response("busy", { status: 503 }));
    expect(await isBreachedPassword("password")).toBe(false);
    expect(log).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  it("is switched off by HIBP_RANGE_URL=off (the suites)", async () => {
    vi.stubEnv("HIBP_RANGE_URL", "off");
    const f = vi.fn();
    vi.stubGlobal("fetch", f);
    expect(await isBreachedPassword("password")).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it("keeps the local rules as they were and has a message for the new problem", () => {
    expect(passwordProblem("password")).toBe("common");
    expect(passwordProblem("short")).toBe("short");
    expect(PASSWORD_MESSAGES.breached).toBe("That password has appeared in a data breach. Please choose another.");
  });
});
