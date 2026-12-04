/**
 * THE ONE CHECKER OF FIND A THERAPIST'S COUNT LINE (docs/find-a-therapist-spec.md,
 * 1.4 and 2.3), with no test runner in it: the browser specs (`_fat.ts`
 * `readPlaceLine`, reading the page) and the server table
 * (tests/integration/find-a-therapist-search-table.integration.test.ts,
 * reading the page's own answer) hand it the line and the rows, and their own
 * `expect`.
 *
 * The seeded register is 700 fixture members in 26 cities, so most rows of the
 * spec's section 10 cannot reproduce the beta's NUMBER here; they pin its RULE.
 * `checkPlaceLine` parses the line into its form and numbers, and checks them
 * against the rows listed: the count is the rows, the reach is the
 * 10th-nearest's distance rounded up to the mile, nobody listed is past it,
 * "near" means the list reaches 25 miles or less, "No therapists listed near"
 * means nobody within 25. A test then says which form its row must be.
 */

export type Row = { name: string; detail: string; town: string; miles: number | null };

export type LineForm =
  | "near" // 17 therapists near N5 2TX
  | "within-of" // 10 therapists within 34 miles of Brighton
  | "listed-near" // No therapists listed near Cambridge. 11 therapists within 43 miles
  | "listed-in-within" // No therapists listed in Watford. 13 therapists within 13 miles
  | "in" // 93 therapists in London
  | "in-and-more" // 4 therapists in Hackney and 15 more within 3 miles
  | "in-showing" // 2 therapists in Kent. Showing the 10 nearest outside it.
  | "in-nobody-else" // 3 therapists in Scotland. Nobody else within 150 miles.
  | "none-in-showing" // No therapists listed in Yorkshire. Showing the 10 nearest outside it.
  | "none-in-capped" // No therapists listed in Northern Ireland. Showing the 1 within 150 miles.
  | "beyond-cap"; // No therapists within 150 miles of X. The nearest are in A, B and C.

export type PlaceLine = { form: LineForm; total: number; inside?: number; reach?: number; text: string; rows: Row[] };

/** The matchers this file uses, which Playwright's and Vitest's `expect` both have. */
type Matchers = {
  toBe(v: unknown): void;
  toEqual(v: unknown): void;
  toBeTruthy(): void;
  toBeLessThan(n: number): void;
  toBeLessThanOrEqual(n: number): void;
  toBeGreaterThan(n: number): void;
  toBeGreaterThanOrEqual(n: number): void;
};
export type Expect = (actual: unknown, message?: string) => Matchers;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const n = "(\\d+) therapists?";

/**
 * Parse the count line for a place or point search named `name`, and check
 * its numbers against the rows. Fails on a line in none of the spec's forms.
 */
export function checkPlaceLine(expect: Expect, text: string, list: Row[], name: string): PlaceLine {
  const N = esc(name);
  const forms: [LineForm, RegExp][] = [
    ["near", new RegExp(`^${n} near ${N}$`)],
    ["within-of", new RegExp(`^${n} within (\\d+) miles of ${N}$`)],
    ["listed-near", new RegExp(`^No therapists listed near ${N}\\. ${n} within (\\d+) miles$`)],
    ["listed-in-within", new RegExp(`^No therapists listed in ${N}\\. ${n} within (\\d+) miles$`)],
    ["in", new RegExp(`^${n} in ${N}$`)],
    ["in-and-more", new RegExp(`^${n} in ${N} and (\\d+) more within (\\d+) miles?$`)],
    ["in-showing", new RegExp(`^${n} in ${N}\\. Showing the (\\d+) nearest outside it\\.$`)],
    ["in-nobody-else", new RegExp(`^${n} in ${N}\\. Nobody else within 150 miles\\.$`)],
    ["none-in-showing", new RegExp(`^No therapists listed in ${N}\\. Showing the (\\d+) nearest outside it\\.$`)],
    ["none-in-capped", new RegExp(`^No therapists listed in ${N}\\. Showing the (\\d+) within 150 miles\\.$`)],
    ["beyond-cap", new RegExp(`^No therapists within 150 miles of ${N}\\. The nearest (?:is|are) in (.+)\\.$`)],
  ];
  const hit = forms.map(([form, re]) => [form, text.match(re)] as const).find(([, m]) => m);
  expect(hit, `the count line "${text}" is one of the spec's forms (1.4) for "${name}"`).toBeTruthy();
  const [form, m] = hit!;
  const miles = list.map((r) => r.miles).filter((d): d is number => d != null);
  const sorted = [...miles].sort((a, b) => a - b);
  const g = (i: number) => Number(m![i]);
  let line: PlaceLine;
  switch (form) {
    case "near":
      line = { form, total: g(1), text, rows: list };
      expect(list.length, "the count is the rows").toBe(g(1));
      expect(Math.max(...miles), "a list 'near' a place reaches 25 miles or less").toBeLessThanOrEqual(25);
      break;
    case "within-of":
    case "listed-near":
    case "listed-in-within":
      line = { form, total: g(1), reach: g(2), text, rows: list };
      expect(list.length, "the count is the rows").toBe(g(1));
      expect(Math.max(...miles), "nobody listed is past the reach").toBeLessThanOrEqual(g(2) + 0.05);
      if (form === "within-of") {
        expect(g(2), "'within N miles of' is a reach past 25").toBeGreaterThan(25);
        expect(sorted[0], "someone is within 25").toBeLessThanOrEqual(25);
      }
      if (form === "listed-near") expect(sorted[0], "'No therapists listed near' means nobody within 25").toBeGreaterThan(25);
      if (list.length >= 10) expect(Math.abs(g(2) - Math.ceil(sorted[9]!)), "the reach is the 10th-nearest's distance rounded up").toBeLessThanOrEqual(1);
      break;
    case "in":
      line = { form, total: g(1), inside: g(1), text, rows: list };
      expect(list.length, "the count is the rows").toBe(Math.min(g(1), 500));
      expect(g(1), "'N therapists in X' is everyone inside, when that is 10 or more").toBeGreaterThanOrEqual(10);
      break;
    case "in-and-more":
      line = { form, total: g(1) + g(2), inside: g(1), reach: g(3), text, rows: list };
      expect(list.length, "the count is the rows").toBe(g(1) + g(2));
      expect(g(1)).toBeLessThan(10);
      // Those inside are listed however far from the middle; the rest reach no further.
      expect(miles.filter((d) => d > g(3) + 0.05).length, "only those inside lie past the reach").toBeLessThanOrEqual(g(1));
      break;
    case "in-showing":
      line = { form, total: g(1) + g(2), inside: g(1), text, rows: list };
      expect(list.length, "the count is the rows").toBe(g(1) + g(2));
      expect(g(1)).toBeLessThan(10);
      break;
    case "in-nobody-else":
      line = { form, total: g(1), inside: g(1), text, rows: list };
      expect(list.length, "the count is the rows").toBe(g(1));
      break;
    case "none-in-showing":
    case "none-in-capped":
      line = { form, total: g(1), inside: 0, text, rows: list };
      expect(list.length, "the count is the rows").toBe(g(1));
      break;
    case "beyond-cap":
      line = { form, total: list.length, text, rows: list };
      expect(list.length, "nobody within 150 miles: the nearest 3").toBe(3);
      break;
  }
  if (["near", "within-of", "listed-near", "listed-in-within", "in-and-more"].includes(form)) {
    expect(miles.length, "every row of a distance search shows its miles").toBe(list.length);
    expect(miles, "nearest first").toEqual(sorted);
  }
  return line;
}

/** A county, nation or country's rows show their town and no miles (spec 1.4). */
export function checkNoMiles(expect: Expect, line: PlaceLine): void {
  expect(line.rows.every((r) => r.miles == null), "a county, nation or country's rows show no miles").toBe(true);
}
