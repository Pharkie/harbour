// Cloudflare's published address ranges, read 19 Oct 2026 from
// https://www.cloudflare.com/ips-v4 and https://www.cloudflare.com/ips-v6.
// Refresh from those two pages when Cloudflare announces a change, and
// deploy/Caddyfile's trusted_proxies with them (tests/unit/caddyfile-cloudflare.test.ts).
export const CLOUDFLARE_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];
export const CLOUDFLARE_V6 = ["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"];

function v4(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = (n << 8n) | BigInt(p);
  }
  return n;
}

function v6(ip: string): bigint | null {
  if (!/^[0-9a-f:]+$/i.test(ip) || ip.split("::").length > 2) return null;
  const [head, tail] = ip.includes("::") ? ip.split("::") : [ip, null];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const fill = tail === null ? 0 : 8 - h.length - t.length;
  if (fill < 0 || (tail === null && h.length !== 8)) return null;
  let n = 0n;
  for (const g of [...h, ...Array<string>(fill).fill("0"), ...t]) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

function within(ip: bigint, cidr: string, bits: number, parse: (s: string) => bigint | null): boolean {
  const [base, len] = cidr.split("/");
  const b = parse(base!);
  const shift = BigInt(bits - Number(len));
  return b != null && ip >> shift === b >> shift;
}

/** Is this peer address one of Cloudflare's? An IPv4-mapped IPv6 address
 *  (`::ffff:192.0.2.1`) is read as the IPv4 address it carries. */
export function isCloudflareAddress(ip: string): boolean {
  const plain = ip.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  const a4 = v4(plain);
  if (a4 != null) return CLOUDFLARE_V4.some((c) => within(a4, c, 32, v4));
  const a6 = v6(plain);
  return a6 != null && CLOUDFLARE_V6.some((c) => within(a6, c, 128, v6));
}
