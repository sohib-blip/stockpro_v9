import { isIP } from "node:net";

// Client address of a request served by Vercel. Vercel overwrites
// x-forwarded-for with the address it received the request from (its
// documented anti-spoofing rule) and x-real-ip carries the same value.
// x-vercel-forwarded-for is not read: Vercel does not document stripping a
// copy sent by the client. If a list ever arrives, the last entry is the one
// added by the nearest proxy; earlier entries are whatever the client sent.
const CLIENT_IP_HEADERS = ["x-forwarded-for", "x-real-ip"] as const;

export function clientIp(req: Request): string | null {
  for (const name of CLIENT_IP_HEADERS) {
    const raw = req.headers.get(name);
    if (!raw) continue;
    const address = normalizeIp(raw.split(",").pop()?.trim() ?? "");
    if (address) return address;
  }
  return null;
}

// Key used for per-address quotas. An IPv6 client usually owns a whole /64,
// so every address in it counts as the same source.
export function clientQuotaKey(req: Request): string {
  const address = clientIp(req);
  if (!address) return "unknown";
  if (isIP(address) === 4) return address;
  return `${ipv6Groups(address).slice(0, 4).join(":")}::/64`;
}

function normalizeIp(value: string): string | null {
  const address = value.replace(/^\[(.*)\]$/, "$1");
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return null;

  const groups = ipv6Groups(address);
  // IPv4-mapped IPv6 (::ffff:192.0.2.1) is the IPv4 client.
  if (groups.slice(0, 5).every((group) => group === "0") && groups[5] === "ffff") {
    const high = parseInt(groups[6], 16);
    const low = parseInt(groups[7], 16);
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
  }
  return address.toLowerCase();
}

// The 8 groups of a valid IPv6 address, lowercase without leading zeros.
function ipv6Groups(address: string): string[] {
  let text = address.toLowerCase().split("%")[0];
  const dotted = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text =
      text.slice(0, -dotted[0].length) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }

  const [head, tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const fill =
    tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((group) => group.replace(/^0+(?=.)/, ""));
}
