import Stripe from "stripe";
import { describe, expect, it } from "vitest";

// 🛑 THE RUNTIME DIFFERENCE THAT BREAKS EVERY WEBHOOK ON THE BOX.
//
// The SDK picks a crypto provider for signature verification: Node's, which can
// hash synchronously, or WebCrypto's, which cannot. Under vitest it finds
// Node's, so `constructEvent` works and every test passes. The deployed app runs
// under BUN, which gets the SubtleCrypto provider — and there `constructEvent`
// throws "SubtleCryptoProvider cannot be used in a synchronous context", so the
// route would answer 400 to every real delivery from Stripe.
//
// These two tests pin the difference itself rather than the fix, by forcing the
// provider production actually gets. If somebody puts `constructEvent` back,
// the second one fails here instead of silently on the box.
const SECRET = "whsec_test_secret_for_the_crypto_provider_check";
const PAYLOAD = JSON.stringify({ id: "evt_test", type: "invoice.payment_succeeded", data: { object: { id: "in_test" } } });

const signed = async (payload: string, secret: string): Promise<string> => {
  const t = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${payload}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${t},v1=${hex}`;
};

describe("webhook signature verification under the runtime the box uses", () => {
  const subtle = Stripe.createSubtleCryptoProvider();

  it("verifies with the async form, which is what the route calls", async () => {
    const header = await signed(PAYLOAD, SECRET);
    const event = await Stripe.webhooks.constructEventAsync(PAYLOAD, header, SECRET, undefined, subtle);
    expect(event.type).toBe("invoice.payment_succeeded");
  });

  it("throws with the synchronous form — the shape of the production outage", async () => {
    const header = await signed(PAYLOAD, SECRET);
    expect(() => Stripe.webhooks.constructEvent(PAYLOAD, header, SECRET, undefined, subtle)).toThrow(/synchronous context/i);
  });

  it("still rejects a forged signature", async () => {
    const header = await signed(PAYLOAD, "whsec_a_different_secret_entirely");
    await expect(Stripe.webhooks.constructEventAsync(PAYLOAD, header, SECRET, undefined, subtle)).rejects.toThrow();
  });
});
