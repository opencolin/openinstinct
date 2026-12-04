import { lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/** Expand an IPv6 string to 8 hextets, or null if it isn't valid IPv6. */
function ipv6Hextets(address: string): number[] | null {
  let v6 = address.toLowerCase().split("%")[0] ?? "";
  // Trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) becomes two hextets.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
  if (dotted?.[1]) {
    const o = dotted[1].split(".").map(Number);
    if (o.some((n) => n > 255)) return null;
    v6 = v6.slice(0, -dotted[1].length) + `${((o[0]! << 8) | o[1]!).toString(16)}:${((o[2]! << 8) | o[3]!).toString(16)}`;
  }
  const halves = v6.split("::");
  if (halves.length > 2) return null;
  const parse = (h: string) => (h ? h.split(":") : []);
  const head = parse(halves[0] ?? "");
  const tail = parse(halves[1] ?? "");
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parts = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const nums = parts.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

function ipv4Private(o: number[]): boolean {
  const [a = 0, b = 0] = o;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

/**
 * True unless the address is clearly public unicast. Unparseable input is
 * treated as private (default deny). IPv4-mapped, IPv4-compatible and NAT64
 * forms are unwrapped and checked as IPv4.
 */
export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return ipv4Private(address.split(".").map(Number));
  const h = ipv6Hextets(address);
  if (!h) return true;
  const embedded = [h[6]! >> 8, h[6]! & 255, h[7]! >> 8, h[7]! & 255];
  const zeros = (n: number) => h.slice(0, n).every((x) => x === 0);
  if (zeros(5) && (h[5] === 0xffff || h[5] === 0)) return h[5] === 0 && h[6] === 0 && h[7]! <= 1 ? true : ipv4Private(embedded); // ::ffff:a.b.c.d, ::a.b.c.d, ::, ::1
  if (h[0] === 0x64 && h[1] === 0xff9b && zeros(0)) return ipv4Private(embedded); // NAT64 64:ff9b::/96
  const first = h[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x2001 && h[1] === 0x0db8) return true; // documentation
  return (first & 0xe000) !== 0x2000; // only 2000::/3 is global unicast
}

async function assertPublicUrl(raw: string): Promise<URL> {
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http(s) URLs can be fetched.");
  if (url.username || url.password) throw new Error("URLs with credentials are not allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error("That host resolves to a private or internal address.");
  }
  return url;
}

/**
 * DNS lookup used for the actual socket: it resolves and validates in one step,
 * so the address that is connected to is the one that was checked (no
 * rebinding window between check and connect).
 */
const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true, verbatim: true }, (error, addresses) => {
    if (error) return callback(error, "", 4);
    const list = addresses as unknown as { address: string; family: number }[];
    if (list.length === 0 || list.some((a) => isPrivateAddress(a.address))) {
      return callback(new Error(`${hostname} resolves to a private or internal address.`), "", 4);
    }
    if ((options as { all?: boolean }).all) {
      return (callback as unknown as (e: null, a: typeof list) => void)(null, list);
    }
    return callback(null, list[0]!.address, list[0]!.family);
  });
};

const pinnedAgent = new Agent({ connect: { lookup: publicOnlyLookup } });

/**
 * Fetch a public URL. Every hop (including redirects) is validated up front for
 * a clear error, and the socket itself can only connect to public addresses.
 * Stops reading after `maxBytes`.
 */
export async function safeFetchText(raw: string, { maxBytes = 2_000_000, maxRedirects = 5 } = {}) {
  let url = await assertPublicUrl(raw);
  for (let hop = 0; ; hop++) {
    const response = await undiciFetch(url, {
      dispatcher: pinnedAgent,
      redirect: "manual",
      headers: { "user-agent": "Mozilla/5.0 (compatible; OpenInstinct/1.0)" },
      signal: AbortSignal.timeout(20_000),
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      if (hop >= maxRedirects) throw new Error("Too many redirects.");
      url = await assertPublicUrl(new URL(location, url).toString());
      continue;
    }
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      chunks.push(value);
      if (total >= maxBytes) {
        await reader.cancel();
        break;
      }
    }
    return { status: response.status, url: url.toString(), text: Buffer.concat(chunks).toString("utf8") };
  }
}
