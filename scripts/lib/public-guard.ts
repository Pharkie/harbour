/**
 * The public guard (docs/open-source-split.md, phase 1): which files will go
 * public, and what in them must not.
 *
 * Layer 1 is generic and will ship with the public repo: email addresses off
 * the example domains, IPv4 addresses off the documentation ranges, UK
 * postcodes and phone numbers, SOPS and private-key blocks, and a few secret
 * shapes. Layer 2 is the private denylist (`private/public-denylist.txt`,
 * SOPS-encrypted): the Society's names, domains, hosts, ids and people. Its
 * contents are the secret part, so nothing here names them.
 *
 * Pure functions only: the CLIs in scripts/dev/public-*.ts do the I/O.
 */

export type Layer = "generic" | "denylist";

export interface Detector {
  category: string;
  layer: Layer;
  pattern: RegExp;
  /** A match the pattern finds that is nonetheless allowed. */
  allow?: (match: string) => boolean;
}

export interface Finding {
  file: string;
  line: number;
  category: string;
  layer: Layer;
  match: string;
}

// ---------------------------------------------------------------- manifest

export interface ManifestRule {
  include: boolean;
  pattern: string;
  regex: RegExp;
}

/** A gitignore-style glob, anchored at the repo root, as a regex. */
export function globToRegex(glob: string): RegExp {
  let g = glob.replace(/^\/+/, "");
  const dir = g.endsWith("/");
  if (dir) g = g.slice(0, -1);
  let out = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // `dir/` covers everything under it; a bare name covers itself and, if it
  // is a directory, everything under it.
  return new RegExp(`^${out}${dir ? "/.*" : "(?:/.*)?"}$`);
}

export function parseManifest(text: string): ManifestRule[] {
  const rules: ManifestRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const include = !line.startsWith("!");
    const pattern = include ? line : line.slice(1).trim();
    rules.push({ include, pattern, regex: globToRegex(pattern) });
  }
  return rules;
}

/** The last rule that matches decides, as in .gitignore. */
export function inManifest(rules: ManifestRule[], file: string): boolean {
  let inside = false;
  for (const r of rules) if (r.regex.test(file)) inside = r.include;
  return inside;
}

// ---------------------------------------------------------------- layer 1

const EXAMPLE_EMAIL_DOMAIN = /(?:^|\.)(?:example\.(?:org|com|net)|invalid|test|localhost|example)$/i;
/** Commit trailers name these: a bot's no-reply address is nobody's. */
const NOREPLY_EMAIL = /^(?:noreply@anthropic\.com|[\w.+-]+@users\.noreply\.github\.com)$/i;

function ipAllowed(ip: string): boolean {
  const o = ip.split(".").map(Number);
  if (o.some((n) => n > 255)) return true; // not an address at all
  const [a, b, c] = o as [number, number, number, number];
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a === 127 || a === 0) return true; // loopback, unspecified
  if (ip === "255.255.255.255") return true;
  return false;
}

/** Ofcom's numbers reserved for drama, the phone equivalent of TEST-NET. */
const OFCOM_DRAMA = [
  "0207946", "01134960", "01144960", "01154960", "01164960", "01174960", "01184960",
  "01214960", "01314960", "01414960", "01514960", "01614960", "01914980",
  "01632960", "02896496", "02920180", "07700900", "08081570", "09098790", "03069990",
];

export function phoneAllowed(m: string): boolean {
  const digits = m.replace(/^\+44\s?(?:\(0\)\s?)?/, "0").replace(/\D/g, "");
  return OFCOM_DRAMA.some((p) => digits.startsWith(p));
}

export const GENERIC_DETECTORS: Detector[] = [
  {
    category: "email",
    layer: "generic",
    pattern: /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})\b/g,
    allow: (m) => EXAMPLE_EMAIL_DOMAIN.test(m.slice(m.lastIndexOf("@") + 1)) || NOREPLY_EMAIL.test(m),
  },
  {
    category: "ipv4",
    layer: "generic",
    // Not part of a longer dotted run (a version such as 1.2.3.4.5).
    pattern: /(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?![\w.]*\d)/g,
    allow: ipAllowed,
  },
  {
    category: "uk-postcode",
    layer: "generic",
    pattern: /\b(?:[A-PR-UWYZ][A-HK-Y]?\d[A-Z\d]?) \d[ABD-HJLNP-UW-Z]{2}\b/g,
  },
  {
    category: "uk-phone",
    layer: "generic",
    // Written UK style, with a space: 020 7946 0000, 07700 900123, +44 20 7946 0000.
    // Not an ORCID (0000-0002-1825-0097) or a bare run of digits.
    pattern: /(?<![\d-])(?:\+44 ?(?:\(0\) ?)?[1-9]\d{1,4}|0[1-9]\d{1,3}) \d{3,4} ?\d{3,4}(?![\d-])/g,
    allow: phoneAllowed,
  },
  {
    category: "secret-block",
    layer: "generic",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----|ENC\[AES256_GCM,|"?sops"?:\s*\{|AGE-SECRET-KEY-(?:PQ-)?1[0-9A-Z]{20,}/g,
  },
  {
    category: "secret-token",
    layer: "generic",
    pattern:
      /\b(?:AKIA[0-9A-Z]{16}|sk_live_[0-9A-Za-z]{10,}|rk_live_[0-9A-Za-z]{10,}|whsec_[0-9A-Za-z]{20,}|gh[pousr]_[0-9A-Za-z]{30,}|xox[abprs]-[0-9A-Za-z-]{10,})\b/g,
    allow: (m) => /EXAMPLE|X{6,}/.test(m),
  },
];

// ---------------------------------------------------------------- layer 2

/**
 * The denylist's plaintext: `[category]` headers, then one entry a line. An
 * entry is a literal, matched case-insensitively as a whole word, or
 * `/regex/flags`. `#` starts a comment line.
 */
export function parseDenylist(text: string): Detector[] {
  const byCategory = new Map<string, string[]>();
  let category = "denylist";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^\[([\w-]+)\]$/.exec(line);
    if (header) {
      category = header[1]!;
      continue;
    }
    const list = byCategory.get(category) ?? [];
    list.push(line);
    byCategory.set(category, list);
  }
  const detectors: Detector[] = [];
  for (const [cat, entries] of byCategory) {
    const literals: string[] = [];
    for (const e of entries) {
      const re = /^\/(.+)\/([a-z]*)$/.exec(e);
      if (re) {
        const flags = re[2]!.includes("g") ? re[2]! : `${re[2]}g`;
        let pattern: RegExp;
        try {
          pattern = new RegExp(re[1]!, flags);
        } catch {
          // 🛑 Never the engine's own message: it quotes the entry, and the entries are the secret part.
          throw new Error(`the denylist's [${cat}] category holds a /regex/ entry that is not a valid regular expression`);
        }
        detectors.push({ category: cat, layer: "denylist", pattern });
      } else {
        literals.push(e.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      }
    }
    if (literals.length) {
      // Longest first, so a name wins over a prefix of it.
      literals.sort((a, b) => b.length - a.length);
      detectors.push({
        category: cat,
        layer: "denylist",
        pattern: new RegExp(`(?<![A-Za-z0-9])(?:${literals.join("|")})(?![A-Za-z0-9])`, "gi"),
      });
    }
  }
  return detectors;
}

// ---------------------------------------------------------------- scanning

/** A line carrying this is not scanned: a detector's own test case, say. */
export const ALLOW_MARKER = "public-guard: allow";

export function scanText(file: string, text: string, detectors: Detector[]): Finding[] {
  const findings: Finding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.includes(ALLOW_MARKER)) continue;
    for (const d of detectors) {
      d.pattern.lastIndex = 0;
      for (const m of line.matchAll(d.pattern)) {
        if (d.allow?.(m[0])) continue;
        findings.push({ file, line: i + 1, category: d.category, layer: d.layer, match: m[0] });
      }
    }
  }
  return findings;
}

export interface CategorySummary {
  category: string;
  layer: Layer;
  hits: number;
  files: number;
  topPaths: { path: string; hits: number }[];
}

export function summarise(findings: Finding[], top = 5): CategorySummary[] {
  const byCat = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = byCat.get(f.category) ?? [];
    list.push(f);
    byCat.set(f.category, list);
  }
  const out: CategorySummary[] = [];
  for (const [category, list] of byCat) {
    const perFile = new Map<string, number>();
    for (const f of list) perFile.set(f.file, (perFile.get(f.file) ?? 0) + 1);
    out.push({
      category,
      layer: list[0]!.layer,
      hits: list.length,
      files: perFile.size,
      topPaths: [...perFile]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, top)
        .map(([path, hits]) => ({ path, hits })),
    });
  }
  return out.sort((a, b) => b.hits - a.hits);
}

/** Files outside the manifest, counted by their first two path segments. */
export function groupOutside(files: string[]): { group: string; files: number }[] {
  const counts = new Map<string, number>();
  for (const f of files) {
    const parts = f.split("/");
    const group = parts.length > 2 ? `${parts[0]}/${parts[1]}/` : parts.length === 2 ? `${parts[0]}/` : f;
    counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  return [...counts].map(([group, n]) => ({ group, files: n })).sort((a, b) => b.files - a.files);
}

/** NUL in the first 8 KB: a binary file, not scanned. */
export function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}
