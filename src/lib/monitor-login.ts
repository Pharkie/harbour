import { ORG_ADMIN_HOST } from "./org.js";

/**
 * The monitor's own account (services/monitor-login.ts, docs/monitoring.md,
 * "The monitor's sign-in"): what the browser checks sign in as while the site
 * is Signed-in only. Client-safe, so the membership export can leave it out
 * without importing the service.
 */
export const MONITOR_LOGIN_NAME = "Harbour monitor";
export const MONITOR_LOGIN_EMAIL = `monitor@${ORG_ADMIN_HOST}`;
