# Harbour — single Bun process: Astro (output: server) + @astrojs/node standalone.
#
# THREE STAGES, and the middle one is the whole point: the image that ships
# installs `dependencies` ONLY. A production container serving real member
# records has no business carrying vitest, playwright, eslint, prettier,
# typescript, @astrojs/check or the seed's faker.
#
# 🛑 THE CONSTRAINT THAT MAKES THIS AWKWARD: the SAME image runs the one-off
# migrate and data-hygiene steps of a deploy, starting with
#   bun run db:migrate                                   -> drizzle-kit migrate
# So a plain `--production` prune breaks the deploy at the FIRST step:
# `db:migrate` is `drizzle-kit migrate`, and drizzle-kit is a devDependency.
#
# What the one-offs need from devDependencies:
#   - data-hygiene scripts import only from src/ + drizzle-orm, all runtime
#     dependencies;
#   - src/db/seed.ts uses the committed fixture src/db/fixtures/members.json and
#     NOT faker — @faker-js/faker is imported by scripts/dev/generate-members.ts
#     alone, which regenerates that fixture on a laptop and is never run in the
#     image. So the seed still works here with faker gone.
# Which leaves drizzle-kit as the only devDependency the runtime genuinely needs.

# 🛑 ONE EXACT BUN, the same as every workflow's `bun-version`: a floating tag
# shipped whatever Bun was newest on the day of the release. Bump them together
# in one PR; tests/unit/bun-version-pin.test.ts holds them together.
FROM oven/bun:1.4.5-alpine AS base
WORKDIR /app
# Deps first for layer caching. Both install stages start from this.
COPY package.json bun.lock ./


# ── build: every dependency, dev included. Nothing from here ships except dist/.
FROM base AS build
RUN bun install --frozen-lockfile
# App source (see .dockerignore for exclusions).
COPY . .
# The db client resolves DATABASE_URL at module load, so hand the build a dummy
# — no connection is opened while building.
ENV DATABASE_URL=postgres://build:build@localhost:5432/build
RUN bun run build


# ── deps: `dependencies` only, about two thirds the size of a full install
# (roughly 340 MB / 400 packages against 505 MB / 640).
FROM base AS deps
RUN bun install --frozen-lockfile --production


# ── runtime: what actually ships.
FROM base AS runtime

COPY --from=deps /app/node_modules ./node_modules

# drizzle-kit and the six top-level paths its closure needs that a production
# install does NOT bring. Taken from the FULL install, so every version is the
# one bun.lock pinned — not a second, unpinned `bun add` resolving at build time.
#
# The list is `comm -23` of the two trees above, restricted to drizzle-kit's
# dependency closure (bun.lock: drizzle-kit -> @drizzle-team/brocli,
# @esbuild-kit/esm-loader, esbuild, tsx; esm-loader -> @esbuild-kit/core-utils +
# a nested get-tsconfig; core-utils -> source-map-support -> buffer-from,
# source-map). esbuild, tsx, get-tsconfig and resolve-pkg-maps are already in the
# production tree via astro/vite, so they are not repeated here.
#
# 🛑 NONE OF THESE SIX EXISTS IN THE PRODUCTION TREE, which is what makes adding
# them safe: there is no version of any of them for this to overwrite. If a
# drizzle-kit bump ever adds a seventh, the `check` below fails the BUILD — it
# does not wait to fail the deploy.
COPY --from=build /app/node_modules/drizzle-kit        ./node_modules/drizzle-kit
COPY --from=build /app/node_modules/@drizzle-team      ./node_modules/@drizzle-team
COPY --from=build /app/node_modules/@esbuild-kit       ./node_modules/@esbuild-kit
COPY --from=build /app/node_modules/source-map-support ./node_modules/source-map-support
COPY --from=build /app/node_modules/source-map         ./node_modules/source-map
COPY --from=build /app/node_modules/buffer-from        ./node_modules/buffer-from
COPY --from=build /app/node_modules/.bin/drizzle-kit   ./node_modules/.bin/drizzle-kit

# Source, for the migrate/seed/ops one-offs the deploy runs in this image, and
# for src/db/migrations/ which drizzle-kit reads.
COPY . .
COPY --from=build /app/dist ./dist
# The site overlay's own files, as the build's compose step laid them out
# (scripts/lib/compose-site.mjs): server code reads a few from disk
# (src/services/site-files.ts), e.g. the mark printed on CPD certificates.
COPY --from=build /app/public/site ./public/site
# The installation's src/site/ files as the build left them: one an installation
# never wrote was written from its example (scripts/lib/site-extension-points.mjs).
COPY --from=build /app/src/site ./src/site

# 🛑 PROVE THE MIGRATION TOOLCHAIN SURVIVED THE PRUNE, HERE, AT BUILD TIME.
# `check` is the closest thing to `migrate` that needs no database: it loads
# drizzle.config.ts (so the whole tsx/esbuild-kit transpile path runs) and reads
# src/db/migrations. Without this the first sign of a broken prune would be the
# migrate step of a real deploy.
RUN ./node_modules/.bin/drizzle-kit check

# ── Non-root. Every stage above ends as root; the shipped image must not.
#
# 🛑 THE UID IS 10001 BECAUSE THAT IS THE PIPELINE'S UID, and the two containers
# share a volume. `harbour-pipeline-work` is mounted by BOTH (this image at
# /data/pipeline, Dockerfile.pipeline's at /work): the pipeline creates each
# build directory, 0755 and owned by ITS uid 10001, and the app then writes the
# uploaded PDF into <build>/input/. The kernel compares uid NUMBERS, not names,
# so giving this image the same number is what keeps the handover working with
# neither container privileged. A different uid here (1000, say, or the base
# image's `bun`) fails with EACCES on the first upload, and only on the box,
# only with the pipeline profile switched on. Change one of these two numbers
# and you must change the other.
#
# 10001 is also above the 1000-range host accounts occupy, so it collides with
# no real user on the box.
#
# Creating /data/uploads and /data/pipeline HERE is not decoration: docker seeds
# a new EMPTY named volume with the ownership of the image directory it is
# mounted over, so a fresh box gets 10001-owned volumes with nothing to fix. A
# volume that already has content is never re-seeded, so the deploy step
# chowns those instead.
#
# /app itself stays root-owned and read-only to this user, deliberately: nothing
# in the runtime writes to it (uploads go to /data/uploads, builds to
# /data/pipeline), and code the process cannot rewrite is one less thing an RCE
# can turn into persistence. HOME is set because bun and drizzle-kit's tsx
# loader both want a writable cache dir, and an unset HOME is `/`.
RUN addgroup -g 10001 harbour \
 && adduser -u 10001 -G harbour -h /home/harbour -D harbour \
 && mkdir -p /data/uploads /data/pipeline \
 && chown harbour:harbour /home/harbour /data/uploads /data/pipeline
USER harbour

ENV HOME=/home/harbour \
    HOST=0.0.0.0 \
    PORT=4321 \
    NODE_ENV=production
# Above 1024, so binding it needs no privilege.
EXPOSE 4321

# Astro's standalone Node server. Honours HOST/PORT and X-Forwarded-* (we trust
# the proxy via security.allowedDomains in astro.config.mjs).
# The setting tells Bun's engine it has 700 MB, so it collects garbage sooner than
# on a big machine: a smaller, steadier process, and pages as quick. Bun does not
# promise to keep it, and will not start with one it does not know, so
# scripts/dev/bun-runtime-smoke.ts starts the built app with this very line.
CMD ["env", "BUN_JSC_forceRAMSize=734003200", "bun", "./dist/server/entry.mjs"]
