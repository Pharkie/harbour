/**
 * WHERE FIND A THERAPIST'S FAKE GEOCODER LISTENS, computed the same way by the
 * config that starts it and by the specs that switch it (as `_stripe-stub-url.ts`
 * does for the Stripe stub, and for the same reasons).
 *
 * +11000: outside the 4400-4799 worktree port range, and clear of the Stripe
 * stub's +10000, still unique per checkout because DEV_PORT is.
 */

/** The control path: GET reads the call log and modes, POST sets them. */
export const FAT_GEO_CONTROL_PATH = "/__fat_geo/control";

export function fatGeoPort(): number {
  return (Number(process.env.DEV_PORT) || 4321) + 11000;
}

export function fatGeoUrl(): string {
  return `http://127.0.0.1:${fatGeoPort()}`;
}

/** What the directory's server is pointed at: `DIRECTORY_NOMINATIM_BASE_URL`. */
export const fatNominatimUrl = () => `${fatGeoUrl()}/nominatim`;
/** And `DIRECTORY_POSTCODES_IO_BASE_URL`. */
export const fatPostcodesUrl = () => `${fatGeoUrl()}/postcodes-io`;
/** And `BASEMAP_STYLE_URL`: the plain style every map in the suite draws. */
export const fatBasemapStyleUrl = () => `${fatGeoUrl()}/basemap/style.json`;
