// Which of a group of duplicate records the Duplicates screen picks to keep,
// and tags "Most recent": the one that holds the current membership, then the
// one whose membership started last. An archived record is never picked, and a
// tie picks nothing: the office chooses. `updated_at` is not used: imports and
// the placement retry write it, so it measures writes, not use.

export type KeepCandidate = { id: string; archived: boolean; current: boolean; lastStart: number | null };

export function suggestKeep(candidates: readonly KeepCandidate[]): string | null {
  const open = candidates.filter((c) => !c.archived);
  if (open.length === 0) return null;
  const rank = (c: KeepCandidate): [number, number] => [c.current ? 1 : 0, c.lastStart ?? -Infinity];
  const sorted = [...open].sort((a, b) => {
    const [ac, as] = rank(a);
    const [bc, bs] = rank(b);
    return bc - ac || (bs === as ? 0 : bs > as ? 1 : -1);
  });
  const [first, second] = sorted;
  if (!first) return null;
  if (!second) return first.id;
  const [fc, fs] = rank(first);
  const [sc, ss] = rank(second);
  return fc === sc && fs === ss ? null : first.id;
}
