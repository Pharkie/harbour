/**
 * EMAIL_DESPITE_SUPPRESSION: the SHA-256 (hex) of each lower-cased address that
 * is written to although it is on the do-not-email list, comma separated. Read
 * by the transport (services/email-suppression.ts) and by `email:check`.
 */
export function parseDespite(raw: string | null | undefined): { hashes: string[]; malformed: number } {
  const entries = (raw ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const hashes = entries.filter((s) => /^[0-9a-f]{64}$/.test(s));
  return { hashes: [...new Set(hashes)], malformed: entries.length - hashes.length };
}
