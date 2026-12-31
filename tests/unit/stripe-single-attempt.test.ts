import { createServer, type Server } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

// A refund is sent ONCE. A first try lost on the connection may have been made,
// and a second try's "rate limited" would be read as a refusal: the claim
// released, and the same money refunded again. Stripe is a local socket here.

const REFUSAL = JSON.stringify({ error: { type: "invalid_request_error", message: "Too many requests" } });
let server: Server | undefined;

/** The real client, pointed at a server that drops the first POST unanswered and
 *  answers any other with a 429. */
async function client() {
  const posts = { n: 0 };
  server = createServer((socket) =>
    socket.on("data", (data) => {
      if (!data.toString().startsWith("POST")) return;
      if ((posts.n += 1) === 1) return void socket.resetAndDestroy();
      socket.end(`HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: ${REFUSAL.length}\r\n\r\n${REFUSAL}`);
    }),
  );
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  vi.resetModules();
  vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_single_attempt");
  vi.stubEnv("STRIPE_API_BASE", `http://127.0.0.1:${(server.address() as { port: number }).port}`);
  const { getStripe } = await import("../../src/services/stripe-client.js");
  return { stripe: getStripe(), posts };
}

const refund = (stripe: Awaited<ReturnType<typeof client>>["stripe"]) =>
  stripe.refunds.create({ payment_intent: "pi_1", amount: 100 }, { idempotencyKey: "k", maxNetworkRetries: 0 });

afterEach(() => {
  server?.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("a Stripe request with no retries", () => {
  it("is sent once when the connection is reset, and reads as no answer", async () => {
    const { stripe, posts } = await client();
    await expect(refund(stripe)).rejects.toMatchObject({ type: "StripeConnectionError" });
    expect(posts.n).toBe(1);
  });

  // The runtime the app serves on (Bun) names the reset on the error itself.
  it.each(["ECONNRESET", "EPIPE"])("is sent once when fetch fails with %s", async (code) => {
    const send = vi.fn().mockRejectedValueOnce(Object.assign(new Error("socket closed"), { code })).mockResolvedValue(new Response(REFUSAL, { status: 429 }));
    vi.stubGlobal("fetch", send);
    const { stripe } = await client();
    await expect(refund(stripe)).rejects.toMatchObject({ type: "StripeConnectionError" });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
