// The places two texts differ, word by word: each a range of `before` and the
// range of `after` that replaces it, in order. Places closer than `gap`
// characters are one place. Pure, so a hold's card and its check agree.

export type SpanRange = { bFrom: number; bTo: number; aFrom: number; aTo: number };

/** Words, runs of space, and each other character on its own. */
const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;

/** Past this many words added or taken out, the texts are one place: so many
 *  changes are too many to show anyway, and the diff stays cheap. */
const MAX_EDITS = 4000;

function tokens(s: string): { t: string[]; at: number[] } {
  const t: string[] = [];
  const at: number[] = [];
  for (const m of s.matchAll(TOKEN)) {
    t.push(m[0]);
    at.push(m.index);
  }
  at.push(s.length);
  return { t, at };
}

/** Myers' shortest edit script over `a` and `b`: for each token of each, whether it is kept. Null past `MAX_EDITS`. */
function kept(a: string[], b: string[]): { a: boolean[]; b: boolean[] } | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, MAX_EDITS); d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found >= 0) break;
  }
  if (found < 0) return null;
  const ka = new Array<boolean>(n).fill(false);
  const kb = new Array<boolean>(m).fill(false);
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const vd = trace[d]!; // v as it stood before step d, indexed from k = -d - 1
    const at = (k: number) => vd[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ka[--x] = true;
      kb[--y] = true;
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ka[--x] = true;
    kb[--y] = true;
  }
  return { a: ka, b: kb };
}

/** The places `before` and `after` differ, merged where closer than `gap` characters. */
export function changedRanges(before: string, after: string, gap: number): SpanRange[] {
  if (before === after) return [];
  const A = tokens(before);
  const B = tokens(after);
  // The common start and end, before the diff.
  let s = 0;
  while (s < A.t.length && s < B.t.length && A.t[s] === B.t[s]) s++;
  let e = 0;
  while (e < A.t.length - s && e < B.t.length - s && A.t[A.t.length - 1 - e] === B.t[B.t.length - 1 - e]) e++;
  const a = A.t.slice(s, A.t.length - e);
  const b = B.t.slice(s, B.t.length - e);
  const k = kept(a, b);
  if (!k) return [{ bFrom: A.at[s]!, bTo: A.at[A.t.length - e]!, aFrom: B.at[s]!, aTo: B.at[B.t.length - e]! }];
  const out: SpanRange[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && k.a[i] && k.b[j]) {
      i++;
      j++;
      continue;
    }
    const r = { bFrom: A.at[s + i]!, aFrom: B.at[s + j]!, bTo: 0, aTo: 0 };
    while (i < a.length && !k.a[i]) i++;
    while (j < b.length && !k.b[j]) j++;
    r.bTo = A.at[s + i]!;
    r.aTo = B.at[s + j]!;
    const last = out[out.length - 1];
    if (last && r.bFrom - last.bTo < gap) {
      last.bTo = r.bTo;
      last.aTo = r.aTo;
    } else out.push(r);
  }
  return out;
}
