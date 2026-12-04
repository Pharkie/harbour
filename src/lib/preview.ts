// Preview / "beta" mode — true only on the unpublicised committee-review deploy.
// Gated on a RUNTIME env var (read via process.env, not import.meta.env) so the
// banner + noindex can be toggled by the container's environment without a
// rebuild. Unset (e.g. local dev, eventual real production) → everything off.
export const isPreview = (): boolean => process.env.HARBOUR_ENV === "preview";

// Where the beta banner points visitors for the current, live website.
import { ORG_DOMAIN } from "./org.js";

export const CURRENT_SITE_URL = `https://${ORG_DOMAIN}`;
export const CURRENT_SITE_LABEL = ORG_DOMAIN;
