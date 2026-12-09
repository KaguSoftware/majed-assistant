import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Resolves a hostname to all its addresses. Replaced in tests. */
export type Resolver = (hostname: string) => Promise<string[]>;

export const systemResolver: Resolver = async (hostname) => (await lookup(hostname, { all: true })).map((a) => a.address);

export function isPrivateAddress(address: string): boolean {
  const ip = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 192 && b === 0) || a >= 224
    );
  }
  if (isIP(ip) === 6) {
    const g = ipv6Groups(ip);
    if (!g) return true;
    const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
    // Addresses that carry an IPv4 address inside them are judged by that address. The URL parser writes
    // [::ffff:127.0.0.1] as [::ffff:7f00:1], so the dotted form alone is not enough.
    if (zero(0, 5) && g[5] === 0xffff) return isPrivateAddress(v4(g[6]!, g[7]!)); // ::ffff:a.b.c.d
    if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return isPrivateAddress(v4(g[6]!, g[7]!)); // ::ffff:0:a.b.c.d
    if (zero(0, 6)) return true; // ::, ::1 and the old ::a.b.c.d form
    if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return isPrivateAddress(v4(g[6]!, g[7]!)); // NAT64
    if (g[0] === 0x2002) return isPrivateAddress(v4(g[1]!, g[2]!)); // 6to4
    const first = g[0]!;
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0 || (first & 0xff00) === 0xff00;
  }
  return true;
}

/** The eight 16-bit groups of an IPv6 address, with "::" and a trailing dotted IPv4 expanded. */
function ipv6Groups(ip: string): number[] | undefined {
  let text = ip.split("%")[0] ?? "";
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const [a = 0, b = 0, c = 0, d = 0] = dotted[1]!.split(".").map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array<string>(Math.max(fill, 0)).fill("0"), ...right].map((h) => parseInt(h, 16));
  return groups.length === 8 && groups.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? groups : undefined;
}

/** Throws unless the URL is http(s) to a public address. Keeps a tricked model away from the Mac and the LAN. */
export async function assertPublicUrl(raw: string, resolve: Resolver): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("That is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http and https pages can be fetched.");
  if (url.username || url.password) throw new Error("URLs with a login in them are not fetched.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Local addresses are not fetched.");
  }
  const addresses = isIP(host) ? [host] : await resolve(host);
  if (addresses.length === 0 || addresses.some(isPrivateAddress)) throw new Error("Local and private network addresses are not fetched.");
  return url;
}
