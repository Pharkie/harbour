/// <reference types="astro/client" />

import type { SessionMember } from "./services/auth.js";
import type { Actor } from "./services/authz.js";
import type { RenewalNotice } from "./lib/renewal-notice.js";

declare global {
  namespace App {
    interface Locals {
      /** The signed-in member, or null. Set by the auth middleware. */
      member: SessionMember | null;
      /** Service-layer actor derived from the member (null when signed out). */
      actor: Actor;
      /** What a member whose renewal is due is told (lib/renewal-notice.ts), or
       *  null. Set by the middleware for page requests. */
      renewalNotice: RenewalNotice | null;
    }
  }
}
