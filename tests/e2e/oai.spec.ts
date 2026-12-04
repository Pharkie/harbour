import { expect, test } from "@playwright/test";
import { ORG_DOMAIN } from "../../src/lib/org";

// The OAI-PMH endpoint is public (metadata harvesting). These drive it over HTTP
// like a real harvester would, data-agnostically (the journal has published
// articles in every environment). The XML shapes are pinned in
// tests/unit/oai.test.ts; this proves the route reads the database.

test("a harvester identifies the repository, lists records and fetches one", async ({ request }) => {
  const identify = await request.get("/oai?verb=Identify");
  expect(identify.ok()).toBeTruthy();
  expect(identify.headers()["content-type"]).toContain("xml");
  expect(await identify.text()).toContain(`<repositoryIdentifier>${ORG_DOMAIN}</repositoryIdentifier>`);

  const records = await (await request.get("/oai?verb=ListRecords&metadataPrefix=oai_dc")).text();
  expect(records).toContain("<ListRecords>");
  expect(records).toContain("<dc:title>");

  const id = records.match(/<identifier>(oai:[^<]+)<\/identifier>/)?.[1];
  expect(id).toBeTruthy();
  const rec = await (await request.get(`/oai?verb=GetRecord&metadataPrefix=oai_dc&identifier=${encodeURIComponent(id!)}`)).text();
  expect(rec).toContain("<GetRecord>");
  expect(rec).toContain(`<identifier>${id}</identifier>`);
});

test("a date-only until is whole-day inclusive (no dropped final day)", async ({ request }) => {
  // Harvest a single-day window from==until on the newest record's date: it
  // must come back, not only the records stamped 00:00:00Z that day.
  const list = await (await request.get("/oai?verb=ListRecords&metadataPrefix=oai_dc")).text();
  const m = list.match(/<identifier>(oai:[^<]+)<\/identifier>\s*<datestamp>(\d{4}-\d{2}-\d{2})T/);
  expect(m).toBeTruthy();
  const [, id, day] = m!;
  const windowed = await (await request.get(`/oai?verb=ListIdentifiers&metadataPrefix=oai_dc&from=${day}&until=${day}`)).text();
  expect(windowed).toContain(`<identifier>${id}</identifier>`);
});

test("an identifier the repository does not hold is refused in protocol", async ({ request }) => {
  const res = await request.get(`/oai?verb=GetRecord&metadataPrefix=oai_dc&identifier=oai:${ORG_DOMAIN}:nope`);
  expect(await res.text()).toContain('<error code="idDoesNotExist"');
});
