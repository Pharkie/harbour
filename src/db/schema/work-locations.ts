import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, real, text, timestamp, uuid } from "drizzle-orm/pg-core";

import { members } from "./members.js";

/**
 * Where a therapist practises. Zero to many per member; ten is the cap, enforced
 * in services/work-locations.ts rather than here so it can change without a
 * migration.
 *
 * Separate from `members.postcode`, which is the member's OWN location and is
 * published only when `directoryUseHomeAddress` is true, so a therapist working
 * away from home is not placed at home.
 */
export const memberWorkLocations = pgTable(
  "member_work_locations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    memberId: uuid("member_id")
      .notNull()
      .references(() => members.id, { onDelete: "cascade" }),
    /** Optional, e.g. "Clapham practice". Shown when a member has more than one. */
    label: text("label"),
    addressLine: text("address_line"),
    town: text("town"),
    /** Nullable: an overseas practice is placed by its town. An address needs a
     *  postcode OR a town; the pairing is enforced in services/work-locations.ts,
     *  which can say which one is missing. */
    postcode: text("postcode"),
    /** Postcode centroid, as on members. Null until geocoded, so a save never
     *  fails because the lookup was slow or the service was unreachable. */
    latitude: real("latitude"),
    longitude: real("longitude"),
    /** Access to THIS address — step-free entrance, lift, accessible WC, hearing
     *  loop, ground-floor room, parking, waiting room, assistance dogs.
     *  Canonical values: ACCESS_OPTIONS in lib/directory-fields.ts.
     *
     *  🛑 PER LOCATION, and that is the whole point (design notice §78). A
     *  therapist with a step-free room in Clapham and a first-floor one in Soho
     *  has two different answers; one flag on the person would be wrong about
     *  one of them, in the direction that sends somebody on a journey they
     *  cannot complete. The directory facet takes the UNION across a member's
     *  addresses and the listing then says which address. */
    accessFeatures: jsonb("access_features").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("member_work_locations_member_idx").on(t.memberId)],
);

/**
 * Enquiries sent through the public directory relay (migration 0125).
 *
 * 🛑 THE ENQUIRER'S NAME, ADDRESS AND MESSAGE ARE DELIBERATELY ABSENT. They are
 * a member of the public who consented to one message reaching one therapist —
 * which the relay does, and which the therapist keeps in their own inbox. A
 * second copy held by the Society would be personal data with no lawful basis,
 * no retention period, and nobody able to ask for it back.
 *
 * The hashes answer the question the office actually has — is one sender
 * hitting many members? — without holding what they sent or who they are.
 */
export const directoryEnquiries = pgTable(
  "directory_enquiries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** `set null`, not cascade: an erased member leaves the log countable. */
    memberId: uuid("member_id").references(() => members.id, { onDelete: "set null" }),
    /** sent · email_dormant · rate_limited · honeypot · invalid · no_recipient · send_failed
     *  — `sent` means DELIVERED; see EnquiryOutcome in services/directory-enquiries.ts. */
    outcome: text("outcome").notNull(),
    senderEmailSha256: text("sender_email_sha256"),
    senderIpSha256: text("sender_ip_sha256"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("directory_enquiries_member_created_idx").on(t.memberId, t.createdAt),
    index("directory_enquiries_created_idx").on(t.createdAt),
    index("directory_enquiries_sender_idx").on(t.senderEmailSha256),
  ],
);
