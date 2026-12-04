// The admin's canonical address is the harbour hostname; newsite (and, after
// cut-over, the bare domain) are the public site. Links into the admin from
// public pages map the current public hostname to its admin counterpart, and
// fall back to the relative path everywhere else (localhost, the harbour host
// itself) so dev and previews keep working unchanged.
//
// The path is the role's own landing (`adminHome`, staff permissions D2): the
// door into the admin opens where that member of staff works.
import { adminHome, type Who } from "./capabilities.js";
import { ORG_ADMIN_HOST, ORG_PUBLIC_HOSTS } from "./org.js";

const PUBLIC_HOSTS = new Set(ORG_PUBLIC_HOSTS);

export function adminUrl(hostname: string, who?: Who): string {
  const path = adminHome(who);
  return PUBLIC_HOSTS.has(hostname) ? `https://${ORG_ADMIN_HOST}${path}` : path;
}
