import { createHash } from "node:crypto";

import { env } from "../lib/env.js";
import { rangeHasSuffix } from "../lib/password-rules.js";

// Is this password in a known breach? Asked of Have I Been Pwned's range API
// with k-anonymity: only the first five hex characters of the SHA-1 leave the
// server, and `Add-Padding` hides how many hashes share them. The password and
// its full hash never do.
//
// 🛑 FAILS OPEN. HIBP being down, slow or refusing must never stop somebody
// choosing a password: the answer is "not breached" and the miss is one log line.

// HIBP_RANGE_URL points the check at another server (the tests' stub), or "off"
// to skip it: no suite touches the network.
const RANGE_URL = "https://api.pwnedpasswords.com/range/";

export async function isBreachedPassword(password: string): Promise<boolean> {
  const base = env("HIBP_RANGE_URL") ?? RANGE_URL;
  if (base === "off") return false;
  try {
    const sha1 = createHash("sha1").update(password).digest("hex").toUpperCase();
    const res = await fetch(`${base}${sha1.slice(0, 5)}`, {
      headers: { "Add-Padding": "true", "user-agent": "harbour-password-check" },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw new Error(`HIBP answered ${res.status}`);
    return rangeHasSuffix(await res.text(), sha1.slice(5));
  } catch (err) {
    console.error("breached-password check skipped (allowing the password):", err instanceof Error ? err.message : err);
    return false;
  }
}
