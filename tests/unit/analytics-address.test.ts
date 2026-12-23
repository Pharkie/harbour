import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it } from "vitest";

import { mayBeCounted } from "../../src/lib/analytics-address.js";

// The analytics service records a page's full address, so a page whose address
// holds a secret link must not carry its tag (lib/analytics-address.ts). This
// walks the page files, so a new one is checked without anyone listing it.

const SRC = join(__dirname, "../../src");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
const pages = walk(join(SRC, "pages")).filter((f) => f.endsWith(".astro"));
const routeOf = (file: string): string => `/${relative(join(SRC, "pages"), file).replace(/\.astro$/, "").replace(/(^|\/)index$/, "")}`;
const SECRET = "made-up-token-".repeat(3);
/** The address of a route, each parameter filled with something secret-shaped. */
const at = (route: string, query = "") => new URL(`https://harbour.example${route.replace(/\[[^\]]+\]/g, SECRET)}${query}`);

/** A query parameter whose value is somebody's secret, or signs them in. */
const PRIVATE_QUERY = /^(t|m|token|key|code|secret|sig|signature|hmac|session|session_id|auth)$/;
/** The dynamic segments that name public content. */
const PUBLIC_PARAM = /^\[(slug|\.\.\.slug|\.\.\.path|place|step)\]$/;

const secretRoutes = pages.map(routeOf).filter((r) => (r.match(/\[[^\]]+\]/g) ?? []).some((p) => !PUBLIC_PARAM.test(p)));

describe("which pages the analytics tag may be on", () => {
  it("finds the pages it is about", () => {
    expect(secretRoutes).toContain("/welcome/[token]");
    expect(secretRoutes.length).toBeGreaterThanOrEqual(8);
  });

  it.each(secretRoutes)("🛑 never %s, nor its address wherever it is served or repeated", (route) => {
    expect(mayBeCounted(route, at(route))).toBe(false);
    // A mistyped or longer address that another route answers, a module that is
    // off, and a sign-in return path all carry it too.
    expect(mayBeCounted("/[...slug]", at(route))).toBe(false);
    expect(mayBeCounted("/sign-in", at("/sign-in", `?next=${encodeURIComponent(at(route).pathname)}`))).toBe(false);
  });

  const readers = pages.flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(/searchParams\.get\(["']([A-Za-z_]+)["']\)/g)].filter((m) => PRIVATE_QUERY.test(m[1]!)).map((m) => [routeOf(file), m[1]!] as const),
  );

  it.each(readers)("🛑 never %s with its ?%s=", (route, name) => {
    const personal = at(route, `?${name}=${SECRET}`);
    expect(mayBeCounted(route, personal)).toBe(false);
    expect(mayBeCounted("/sign-in", at("/sign-in", `?next=${encodeURIComponent(encodeURIComponent(personal.pathname + personal.search))}`))).toBe(false);
  });

  it("counts the public pages", () => {
    for (const [route, path] of [
      ["/", "/"],
      ["/[...slug]", "/about/history"],
      ["/journal/[slug]", "/journal/a-long-article-title-about-existential-therapy"],
      ["/welcome/step/[step]", "/welcome/step/details"],
      ["/find-a-therapist", "/find-a-therapist?county=Devon&q=anxiety"],
      ["/sign-in", "/sign-in?next=%2Faccount"],
    ] as const) {
      expect(mayBeCounted(route, at(path)), path).toBe(true);
    }
  });

  it("does not count the not-found and error pages, whose address may be anything", () => {
    expect(mayBeCounted("/404", at("/anything"))).toBe(false);
    expect(mayBeCounted("/500", at("/anything"))).toBe(false);
  });

  it("🛑 puts the tag in one component, which asks first", () => {
    const tagged = walk(SRC).filter((f) => f.endsWith(".astro") && readFileSync(f, "utf8").includes("data-website-id"));
    expect(tagged.map((f) => relative(SRC, f))).toEqual(["components/site/Analytics.astro"]);
    const component = readFileSync(tagged[0]!, "utf8");
    expect(component).toContain("mayBeCounted(Astro.routePattern, Astro.url)");
    expect(component).toContain('<meta name="referrer" content="strict-origin"');
  });
});
