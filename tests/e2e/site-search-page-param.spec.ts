import { expect, test } from "@playwright/test";

// A crafted page value is read as a whole page number, never passed on raw:
// 1.5, 1e20 and 1e400 once gave a 500 from the database offset.
test("search with a crafted page value still answers", async ({ request }) => {
  for (const page of ["1.5", "1e20", "1e400", "-3", "abc"]) {
    const res = await request.get(`/search?q=the&source=pages&page=${page}`);
    expect(res.status(), `page=${page}`).toBe(200);
  }
});
