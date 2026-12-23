import { expect } from "@playwright/test";

import { withDb } from "./_db";
import { FAT_MEMBERS, type FatMember } from "./_fat-members";

/**
 * FIND A THERAPIST'S SYNTHETIC THERAPISTS (`_fat-members.ts`, which says why
 * each is there), arranged in the server's database for the browser specs.
 *
 * Arranged at the START of each spec file (`arrangeFatRegister`), which first
 * sweeps any left by an earlier run, and removed at the end
 * (`removeFatRegister`), its count asserted. All carry an @fat-e2e.example.org
 * address, which is what the sweep keys on.
 */

export const FAT_EMAIL_DOMAIN = "fat-e2e.example.org";

export { FAT_MEMBERS, shownName, type FatKey, type FatMember } from "./_fat-members";

const email = (m: FatMember) => `${m.key}@${FAT_EMAIL_DOMAIN}`;

/** Sweep any earlier run's, then insert the register, listed, with a live membership. */
export async function arrangeFatRegister(): Promise<void> {
  await withDb(async (sql) => {
    await sql`delete from memberships where member_id in (select id from members where email like ${"%@" + FAT_EMAIL_DOMAIN})`;
    await sql`delete from members where email like ${"%@" + FAT_EMAIL_DOMAIN}`;
    const [tier] = await sql<{ id: string }[]>`select id from membership_tiers where slug = 'uk-member'`;
    expect(tier, "the seeded uk-member tier").toBeTruthy();
    for (const m of Object.values(FAT_MEMBERS) as FatMember[]) {
      const [row] = await sql<{ id: string }[]>`
        insert into members (id, email, first_name, last_name, full_name, slug, directory_opt_in, directory_use_home_address,
          accreditation, registered_with, bio, languages, town, country, postcode, latitude, longitude, placed_country)
        values (coalesce(${m.id ?? null}::uuid, gen_random_uuid()), ${email(m)}, ${m.first}, ${m.last}, ${m.fullName ?? null}, ${`fat-${m.key}`}, true, true,
          ${m.accreditation}, ${sql.json(m.accreditation === "Other" ? [{ body: "another", name: "" }] : [{ body: m.accreditation }])}, ${m.bio}, ${m.languages}, ${m.town}, ${m.country}, ${m.postcode ?? null}, ${m.lat}, ${m.lng}, ${m.country})
        returning id`;
      await sql`
        insert into memberships (member_id, tier_id, status, renewal_type, started_at, current_period_end)
        values (${row!.id}, ${tier!.id}, 'active', 'manual', now() - interval '1 year', now() + interval '1 year')`;
    }
    const [count] = await sql<{ n: number }[]>`select count(*)::int as n from members where email like ${"%@" + FAT_EMAIL_DOMAIN}`;
    expect(count?.n, "every synthetic therapist inserted").toBe(Object.keys(FAT_MEMBERS).length);
  });
}

/** Remove them, and assert they went. */
export async function removeFatRegister(): Promise<void> {
  await withDb(async (sql) => {
    await sql`delete from memberships where member_id in (select id from members where email like ${"%@" + FAT_EMAIL_DOMAIN})`;
    await sql`delete from members where email like ${"%@" + FAT_EMAIL_DOMAIN}`;
    const [count] = await sql<{ n: number }[]>`select count(*)::int as n from members where email like ${"%@" + FAT_EMAIL_DOMAIN}`;
    expect(count?.n, "the synthetic register removed").toBe(0);
  });
}
