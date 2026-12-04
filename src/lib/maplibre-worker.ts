import { setWorkerUrl } from "maplibre-gl";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";

// 🛑 THE WORKER URL, AND WHY IT IS NOT MAPLIBRE'S DEFAULT.
//
// MapLibre parses vector tiles off the main thread, so it needs a Web Worker.
// Left to itself it builds that worker's URL at RUNTIME —
// `new URL('./maplibre-gl-worker.mjs', import.meta.url)` — which no bundler can
// see, so the file is never emitted and the request 404s. The map then draws a
// blank grey rectangle with the right attribution and the right controls and
// says nothing in the console: the tiles simply never arrive. It is the first
// thing to check if any map goes blank.
//
// `?worker&url` is the fix and it is Vite's: it bundles the worker with the
// shared chunk it imports and hands back an emitted, hashed asset URL.
//
// It is also the answer to the CSP question. MapLibre only reaches for a
// `blob:` worker when the URL is CROSS-ORIGIN (it inlines a shim to import it);
// an emitted asset is same-origin, so it takes the plain `new Worker(url)` path
// and rides the `'self'` already in Astro's script-src. No CSP change, nothing
// to keep in step in astro.config.mjs — see docs/conventions.md on the
// production CSP, which the dev server hides.
//
// 🛑 IT IS A MODULE, NOT FOUR LINES IN A COMPONENT, because two maps use it:
// the directory's map and the record's venue tile. The call is idempotent, so
// importing it twice costs nothing, and one copy is one thing to remember on
// the day maplibre changes how it resolves its worker.
setWorkerUrl(maplibreWorkerUrl);
