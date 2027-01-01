/**
 * "Filed away BECAUSE it lapsed", in one place: nobody decided it, so what the
 * person does next (paying for membership, an article or a recording) may bring the
 * record back. Any other reason was somebody's decision, and a person looks.
 *
 * Two wordings: the monthly job's (services/auto-archive.ts) and the one
 * backfilled at migration. Client-safe.
 */
export const LAPSE_ARCHIVE_REASON = /^Lapsed (more than \d+ months|24 months \(backfilled at migration\))$/;

export const lapseArchiveReason = (months: number): string => `Lapsed more than ${months} months`;
