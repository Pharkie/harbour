import postgres from "postgres";

/**
 * Remove the contacts a spec's guest speakers made.
 *
 * A guest speaker saved with an email is matched to the person with that
 * address, or made a contact (services/events.ts, `saveGuestSpeakers`), and
 * deleting the event leaves that person, as a booking's guest is left. A spec
 * that names a guest by an address of its own run would otherwise leave one
 * contact in the shared dev database every time. Only contacts, and only these
 * addresses: nothing else can have used a run's own address. Their rows on the
 * record (a note to speakers) go with them, ON DELETE CASCADE.
 *
 * DATABASE_URL is the server's: the gate sets it per shard, and the ad-hoc path
 * gets it from `.env` in global setup.
 */
export async function removeGuestContacts(emails: string[]): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url || emails.length === 0) return;
  const sql = postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} });
  try {
    await sql`delete from members where email in ${sql(emails.map((e) => e.toLowerCase()))} and filing_state = 'contact'`;
  } finally {
    await sql.end({ timeout: 2 });
  }
}
