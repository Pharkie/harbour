import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * 🛑 NO EM DASHES IN PROSE A MEMBER READS.
 *
 * The rule is absolute for member-facing copy. system-email-templates.test.ts
 * covers recipient-facing EMAIL copy; this file covers every string a member
 * reads on screen.
 *
 * 🛑 A REPO-WIDE GREP IS WRONG BY DESIGN, and that is why this file is longer
 * than one regex. Two things are deliberately NOT defects:
 *
 *   1. **Comments.** Most em dashes in this repo are in comments, including the
 *      ones explaining why a piece of copy reads as it does, and comments are
 *      not copy. So the text is stripped of comments before it is searched.
 *   2. **Symbolic uses.** An em dash as an empty-cell mark is the right glyph.
 *      The dash standing in for a value, or opening a list item, is not
 *      punctuation in a sentence — it IS the content. Those are exempted by
 *      PATTERN below, not by skipping a file.
 *
 * What is left after those two is prose, and prose loses the glyph. Replace it
 * with a full stop, colon, semicolon, comma, brackets or a middot, chosen case
 * by case.
 *
 * `decodeEscapes` also catches an em dash written as a `\u2014` escape, which
 * no grep for the character sees.
 */

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });

/**
 * 🛑 THE SCOPE IS DERIVED, NOT LISTED, because a listed one is a scope that is
 * right on the day it is written. A list of directory prefixes misses
 * `src/pages/account.astro`, the member DASHBOARD and the most-read screen in
 * the app, for a reason no reader would guess: `pages/account` matches the
 * directory and not the sibling file of the same name.
 *
 * A member template is: every `.astro` under `src/pages/` that is not
 * `pages/admin/`, everything in `components/site/**`, everything in
 * `layouts/**`, and the member islands, which are the files sitting directly in
 * `src/components/` (the directory, donations, event booking, 2FA, the
 * volunteer archive checker). The admin islands live in `src/admin/` and the
 * staff pages in `src/pages/admin/`; copy-style.md governs those, this rule
 * does not.
 */
const isMemberTemplate = (path: string): boolean => {
  const r = relative(SRC, path).split("\\").join("/");
  if (r.startsWith("pages/admin/")) return false;
  if (r.startsWith("pages/") && r.endsWith(".astro")) return true;
  if (r.startsWith("components/site/")) return true;
  if (r.startsWith("layouts/")) return true;
  return /^components\/[^/]+\.(astro|tsx)$/.test(r);
};

const resolveImport = (from: string, spec: string): string | null => {
  let base: string;
  if (spec.startsWith("~/")) base = join(SRC, spec.slice(2));
  else if (spec.startsWith(".")) base = resolve(dirname(from), spec);
  else if (spec.startsWith("src/")) base = join(ROOT, spec);
  else return null;
  base = base.replace(/\.js$/, "");
  for (const ext of ["", ".ts", ".tsx", ".astro"]) {
    const candidate = ext === "" ? base : base + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  const index = join(base, "index.ts");
  return existsSync(index) ? index : null;
};

const IMPORT = /(?:^|\n)\s*import[\s\S]{0,400}?from\s*["']([^"']+)["']/g;
const REEXPORT = /(?:^|\n)\s*export\s(?:\*|\{[\s\S]{0,400}?\})\s*from\s*["']([^"']+)["']/g;

/**
 * Scope = the member-facing templates, plus every component they reach and the
 * `src/lib/**` vocabulary they import. The last part matters because conventions.md puts every shared
 * label, option list and formatter in client-safe `src/lib/` — so a good deal
 * of what a member reads is a string in `lib/`, not in the page that shows it
 * (`work-locations.ts` writes the note on /account/profile; `contact-topics.ts`
 * writes the options on /contact).
 *
 * A `src/services/**` file is followed only through a re-export (`export … from
 * "../lib/x.js"`), never as a source of copy in its own right: a service's own
 * strings are mostly admin and machine-facing, but a re-export means the lib
 * module behind it renders on a member's screen.
 *
 * 🛑 Known gap, written down rather than papered over: a lib module reached ONLY
 * through the OTHER re-export shape — `import { X } from "../lib/x.js"` paired
 * with a bare `export { X };` — is not walked. `lib/cpd.ts` is the one instance
 * today (via services/accreditation.ts), and its member-facing twin is written
 * in lib/accreditation-display.ts (CPD_GUIDE), which IS walked. Widening the crawl to
 * catch it would pull in six modules of admin-only vocabulary, so the scope
 * stays narrow.
 */
const inScope = (): string[] => {
  const templates = walk(SRC).filter(isMemberTemplate);
  const seen = new Set<string>();
  const libs = new Set<string>();
  // Every component a member template reaches is checked, in whatever folder it
  // lives: `components/forms/` holds the public proposal form, and
  // `components/account/` a wizard step. A component is walked for what it
  // imports AND read for what it says.
  const components = new Set<string>();
  const queue = [...templates];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    const here = relative(SRC, file).split("\\").join("/");
    const patterns = here.startsWith("services/") ? [REEXPORT] : [IMPORT, REEXPORT];
    for (const pattern of patterns) {
      for (const m of src.matchAll(pattern)) {
        const spec = m[1];
        const target = spec ? resolveImport(file, spec) : null;
        if (!target) continue;
        const there = relative(SRC, target).split("\\").join("/");
        if (there.startsWith("lib/")) {
          libs.add(target);
          queue.push(target);
        } else if (there.startsWith("components/") || there.startsWith("layouts/")) {
          components.add(target);
          queue.push(target);
        } else if (there.startsWith("services/")) {
          queue.push(target);
        }
      }
    }
  }
  return [...new Set([...templates, ...components, ...libs])].sort();
};

/**
 * Strip JS comments while respecting quotes, so a `//` inside a string (every
 * `https://` in the file) is never read as the start of one, and a trailing
 * `// note — like this` is. Replaced with spaces rather than removed, so line
 * numbers in the failure message point at the real line.
 */
const stripJsComments = (src: string): string => {
  const out = src.split("");
  let mode: "code" | "'" | '"' | "`" | "line" | "block" = "code";
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const next = src[i + 1];
    if (mode === "code") {
      if (c === "\\") { i += 2; continue; }
      if (c === "/" && next === "/") { mode = "line"; out[i] = out[i + 1] = " "; i += 2; continue; }
      if (c === "/" && next === "*") { mode = "block"; out[i] = out[i + 1] = " "; i += 2; continue; }
      if (c === "'" || c === '"' || c === "`") mode = c;
      i += 1;
      continue;
    }
    if (mode === "line") {
      if (c === "\n") mode = "code";
      else out[i] = " ";
      i += 1;
      continue;
    }
    if (mode === "block") {
      if (c === "*" && next === "/") { mode = "code"; out[i] = out[i + 1] = " "; i += 2; continue; }
      if (c !== "\n") out[i] = " ";
      i += 1;
      continue;
    }
    if (c === "\\") { i += 2; continue; }
    if (c === mode) mode = "code";
    else if (mode !== "`" && c === "\n") mode = "code"; // unterminated quote: give up rather than eat the file
    i += 1;
  }
  return out.join("");
};

const blank = (s: string): string => s.replace(/[^\n]/g, " ");

/**
 * 🛑 `\u2014` IS AN EM DASH, and a guard that searches for the character alone
 * walks straight past it: six ASCII characters in the source, one em dash on
 * the member's screen. Nothing about the string looks wrong in a grep, an
 * editor, or a review.
 *
 * Same width, so line numbers and column offsets survive the substitution and
 * the failure message still points at the real line.
 */
const decodeEscapes = (s: string): string => s.replace(/\\u2014/gi, "  —   ");

/**
 * The markup half of a component. `{/* … *␘/}` and `<!-- … -->` are the two
 * comment forms Astro renders nothing for; a bare `/* … *␘/` and a whole-line
 * `//` are JS comments inside an expression block, which is how most of the
 * long explanations in these files are written. `<style>` holds no copy.
 */
const stripMarkupComments = (s: string): string =>
  s
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, blank)
    .replace(/<!--[\s\S]*?-->/g, blank)
    .replace(/<style[\s\S]*?<\/style>/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/^[ \t]*\/\/.*$/gm, blank);

const stripScriptComments = (s: string): string =>
  s.replace(/(<script[^>]*>)([\s\S]*?)(<\/script>)/g, (_m, open: string, body: string, close: string) => open + stripJsComments(body) + close);

/** What the file actually renders, comments gone and line numbers intact. */
const renderedText = (path: string, src: string): string => {
  if (path.endsWith(".astro")) {
    const fm = /^---\n([\s\S]*?)\n---/.exec(src);
    if (!fm) return stripScriptComments(stripMarkupComments(src));
    // The frontmatter is TypeScript; the rest is markup, and each has its own
    // idea of what a comment looks like.
    return blank("---\n") + stripJsComments(fm[1] ?? "") + blank("\n---") + stripScriptComments(stripMarkupComments(src.slice(fm[0].length)));
  }
  if (path.endsWith(".tsx")) return stripJsComments(stripMarkupComments(src));
  return stripJsComments(src);
};

/**
 * The symbolic uses, kept as PATTERNS so no file is ever skipped wholesale.
 * Each is the dash standing for something rather than punctuating a sentence.
 */
const SYMBOLIC: { name: string; pattern: RegExp; why: string }[] = [
  {
    name: "empty-cell mark",
    pattern: /(["'`])\s*—\s*\1|>\s*—\s*</g,
    why: "A rendered value that is only the dash: the mark for a field with nothing in it (§99), as in `provider ?? \"—\"` or an empty <option>.",
  },
  {
    name: "list marker",
    pattern: /<li\b[^>]*>\s*—/g,
    why: "The dash opening a list item is the bullet, on a list-none <ul> — the journal contents lists on /account and the homepage.",
  },
  {
    name: "missing figure",
    pattern: /—\s*\/\s*\d/g,
    why: 'The "— / 150" form: a count that has no number yet, beside one that does.',
  },
];

/**
 * Explicit exemptions. Each names its strings and carries the reason IN it, and
 * each is checked below for still matching something — a stale exemption fails
 * the suite rather than quietly widening it.
 *
 * 🛑 A FILE-WIDE SKIP IS NEVER AN ENTRY HERE. Exempt the string, not the file:
 * `snippets` is a list because one reason can cover several lines of one
 * module, never because a module is waved through.
 *
 * 🛑 WHAT THESE ARE, AND WHY THERE ARE ANY. The crawl above resolves an import
 * to a MODULE, and `src/lib/` is where conventions.md puts every shared string,
 * so a module holding one label a member reads is pulled in whole — bringing
 * with it any line beside it that only staff will ever see. That is a false
 * positive of the crawl, not a defect in the copy: this rule is about prose a
 * MEMBER reads, and copy-style.md says the admin is out of its scope. The
 * alternative would be rewriting copy on the tiers admin screen, which no
 * member can reach, and moving four e2e and integration assertions with it.
 */
const ALLOWED: { file: string; snippets: string[]; why: string }[] = [
  {
    file: "src/lib/membership-tiers.ts",
    snippets: [
      "Not on the Membership page — archived.",
      "Not on the Membership page — granted, not sold.",
      "Not on the Membership page — switched off.",
      "Not on the Membership page — not on sale to the public.",
      "Nobody can join this tier — it costs nothing.",
      "listing switched on — none is shown while this is off.",
      "listing switched on — it is not shown while this is off.",
    ],
    why: "The tiers ADMIN screen's own lines (src/admin/MembershipTiersPage.tsx): why a tier is absent from the Membership page, why a £0 tier refuses every join and how many listings a switch is holding back. This module is in scope because /account and /membership import its member vocabulary from the same file. Their wording is pinned by tier-facts.test.ts, membership-tiers-admin.integration.test.ts and two e2e specs.",
  },
  {
    file: "src/lib/orcid.ts",
    snippets: ['.replace(/–|—/g, "-")'],
    why: "Not copy: the ORCID check turns a dash pasted into an iD into the hyphen the iD is made of. In scope because the article page imports displayOrcid from this module.",
  },
];

const withoutSymbolic = (text: string): string => SYMBOLIC.reduce((acc, s) => acc.replace(s.pattern, blank), text);

type Offence = { file: string; line: number; text: string };

const offences = (): Offence[] => {
  const found: Offence[] = [];
  for (const file of inScope()) {
    const src = decodeEscapes(readFileSync(file, "utf8"));
    if (!src.includes("—")) continue;
    const rel = relative(ROOT, file).split("\\").join("/");
    const cleaned = withoutSymbolic(renderedText(file, src)).split("\n");
    const raw = src.split("\n");
    cleaned.forEach((line, i) => {
      if (!line.includes("—")) return;
      const text = (raw[i] ?? "").trim();
      if (ALLOWED.some((a) => a.file === rel && a.snippets.some((snippet) => text.includes(snippet)))) return;
      found.push({ file: rel, line: i + 1, text });
    });
  }
  return found;
};

describe("no em dashes in prose a member reads", () => {
  const files = inScope();

  it("finds the member-facing surfaces to check (guards the guard)", () => {
    const rel = files.map((f) => relative(ROOT, f).split("\\").join("/"));
    // One real file of each KIND the crawl is supposed to reach, so a walk that
    // silently stops covering one fails here rather than passing with less to
    // check. Named files, not counts: a count goes green on the wrong set.
    expect(rel).toContain("src/pages/account/profile.astro"); // an account form
    expect(rel).toContain("src/components/site/onboarding/StepDetails.astro"); // the wizard's steps
    expect(rel).toContain("src/components/EventBooking.tsx"); // a member island
    // Components in their own folders, reached only by import: the public
    // proposal form and a wizard step. A scope of `components/*` alone walks
    // past them.
    expect(rel).toContain("src/components/forms/FormFields.tsx");
    expect(rel).toContain("src/components/forms/ProposalForm.tsx");
    expect(rel).toContain("src/components/account/StepNext.astro");
    expect(rel).toContain("src/layouts/SiteLayout.astro"); // the layout's own meta description
    expect(rel).toContain("src/lib/contact-topics.ts"); // shared vocabulary, reached by import
    expect(rel).toContain("src/pages/membership.astro"); // a public page
    // 🛑 THE ONE A PREFIX SCOPE MISSES. `pages/account` matches the directory
    // and not the file, so the most-read member screen in the app would be the
    // only account page unchecked. It is named here so a scope that goes back to
    // prefixes fails.
    expect(rel).toContain("src/pages/account.astro");
    expect(rel.length).toBeGreaterThan(100);
    // The admin, which this rule does not govern, stays out.
    expect(rel.filter((f) => f.startsWith("src/admin/") || f.startsWith("src/pages/admin/"))).toEqual([]);
  });

  it("no member-facing string punctuates with an em dash", () => {
    const found = offences();
    const report = found.map((o) => `${o.file}:${o.line}  ${o.text.slice(0, 160)}`).join("\n");
    expect(
      found,
      `Em dashes in copy a member reads. Rewrite each with a full stop, colon, ` +
        `semicolon, comma, brackets or a middot — see docs/copy-style.md. If one ` +
        `is genuinely symbolic (the dash IS the value, or the bullet), it belongs ` +
        `in SYMBOLIC or ALLOWED in this file, with the reason:\n${report}`,
    ).toEqual([]);
  });

  it("every explicit exemption still matches something", () => {
    for (const a of ALLOWED) {
      const path = join(ROOT, a.file);
      expect(existsSync(path), `${a.file} is exempted here and no longer exists`).toBe(true);
      const src = readFileSync(path, "utf8");
      for (const snippet of a.snippets) {
        expect(src, `${a.file} no longer contains the exempted string: ${snippet}`).toContain(snippet);
      }
      expect(a.snippets.length, `${a.file}: an exemption with no strings in it exempts nothing`).toBeGreaterThan(0);
      expect(a.why.length, `${a.file}: an exemption needs its reason written in`).toBeGreaterThan(20);
    }
  });
});

/**
 * The half that matters most: a guard whose pattern matches nothing passes
 * forever. These are the real strings, on both sides of the line.
 */
describe("the em-dash guard tells prose from symbol", () => {
  // Each of the three file kinds in scope has its own comment rules, so each is
  // exercised: an .astro has a TypeScript frontmatter and a markup body, a .tsx
  // island is TypeScript with JSX comments in it, and a lib .ts is neither.
  const flagged = (s: string): boolean => withoutSymbolic(renderedText("x.astro", decodeEscapes(`---\n---\n${s}`))).includes("—");
  const flaggedTsx = (s: string): boolean => withoutSymbolic(renderedText("x.tsx", decodeEscapes(s))).includes("—");
  const flaggedTs = (s: string): boolean => withoutSymbolic(renderedText("x.ts", decodeEscapes(s))).includes("—");

  it("flags an em dash written as a \\u escape, which a grep cannot see", () => {
    // /account/profile's string shape: six ASCII characters in the file and one
    // em dash on the member's screen.
    expect(flagged(String.raw`const m = "…like a web address \u2014 check it for typos.";`)).toBe(true);
    // …and the same escape inside a comment is still a comment.
    expect(flagged(String.raw`// a note \u2014 like this`)).toBe(false);
  });

  it("flags an em dash in markup, a message string and a label", () => {
    for (const live of [
      `<p>Sorry — that couldn’t be changed.</p>`,
      `const MSG = { nocred: "This account has no password set — please use a sign-in link instead." };`,
      `<span>My legal name is different — for Gift Aid and UKCP</span>`,
      `label: "Events — bookings, accessibility, CPD certificates",`,
    ]) {
      expect(flagged(live), live).toBe(true);
    }
  });

  it("leaves the symbolic uses alone", () => {
    for (const ok of [
      `<dd>{view.insurance.provider ?? "—"}</dd>`,
      `<option value="">—</option>`,
      `<li>\n  — {t.byline} · <em>{t.title}</em>\n</li>`,
      `<p class="figure">— / 150</p>`,
    ]) {
      expect(flagged(ok), ok).toBe(false);
    }
  });

  it("leaves comments alone, in every shape these files use", () => {
    for (const comment of [
      `{/* The dash went from this line — see §99. */}`,
      `<!-- an em dash — in markup -->`,
      `/* a bare block comment — inside an expression */`,
      `  // a whole-line comment — like this`,
    ]) {
      expect(flagged(comment), comment).toBe(false);
    }
    // A trailing comment on a line of TypeScript, which whole-line stripping misses.
    expect(withoutSymbolic(stripJsComments(`const t = 1; // intentional mixed case — don't touch`)).includes("—")).toBe(false);
    // …while a `//` inside a string stays a string, comment-looking or not.
    expect(stripJsComments(`const s = "https://example.org — the site";`).includes("—")).toBe(true);
  });

  // 🛑 The .astro path is the easy one to test. Most of the scope is not .astro
  // — the member islands are .tsx and the shared vocabulary is plain .ts — and
  // a stripper that quietly ate everything in those two would pass every
  // assertion above.
  it("reads a .tsx island the same way", () => {
    expect(flaggedTsx(`<p className="note">Store them somewhere safe — they won't be shown again.</p>`)).toBe(true);
    expect(flaggedTsx(`{/* the dash went from here — see §99 */}`)).toBe(false);
    expect(flaggedTsx(`// a whole-line comment — like this`)).toBe(false);
    expect(flaggedTsx(`<dd>{provider ?? "—"}</dd>`)).toBe(false);
  });

  it("reads a lib .ts the same way", () => {
    expect(flaggedTs(`export const LABEL = "Events — bookings, accessibility";`)).toBe(true);
    expect(flaggedTs(`/** A doc comment — kept, per §99. */`)).toBe(false);
    expect(flaggedTs(`const x = 1; // trailing — also a comment`)).toBe(false);
    expect(flaggedTs(`export const tierLabel = (c: string) => TIERS[c] ?? "—";`)).toBe(false);
  });

  // The failure message is the whole product when this fires inside a gate: it
  // has to name the file, the line and the string, or the next person greps a
  // hundred files by hand.
  it("reports an offence with its file, line and text", () => {
    for (const row of offences()) {
      expect(row.file).toMatch(/^src\//);
      expect(row.line).toBeGreaterThan(0);
      expect(row.text.length).toBeGreaterThan(0);
    }
  });
});
