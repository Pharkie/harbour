import { siteConfig } from "../site/config.js";

/** The person the development seed makes superadmin: the site configuration's
 *  `devOwner`, or an example.org login. */
export const DEV_OWNER = siteConfig.devOwner ?? { email: "admin@example.org", firstName: "Ada", lastName: "Admin" };

/** A LIKE pattern for the dev owner's mail domain, which the seed's real-data
 *  check counts as a fixture address. */
export const DEV_OWNER_LIKE = `%@${DEV_OWNER.email.slice(DEV_OWNER.email.lastIndexOf("@") + 1)}`;
