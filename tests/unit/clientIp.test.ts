import { describe, expect, it } from "vitest";
import { clientIp, clientQuotaKey } from "../../lib/security/client-ip";

function request(headers: Record<string, string>) {
  return new Request("https://stockpro.test/api/auth/login", { headers });
}

describe("client address behind Vercel", () => {
  it("reads x-forwarded-for, which Vercel overwrites, then x-real-ip", () => {
    expect(clientIp(request({ "x-forwarded-for": "203.0.113.7" }))).toBe("203.0.113.7");
    expect(clientIp(request({ "x-real-ip": "198.51.100.4" }))).toBe("198.51.100.4");
    expect(
      clientIp(request({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "198.51.100.4" }))
    ).toBe("203.0.113.7");
  });

  it("ignores a client-sent x-vercel-forwarded-for", () => {
    expect(
      clientIp(
        request({ "x-vercel-forwarded-for": "192.0.2.66", "x-forwarded-for": "203.0.113.7" })
      )
    ).toBe("203.0.113.7");
    expect(clientIp(request({ "x-vercel-forwarded-for": "192.0.2.66" }))).toBeNull();
  });

  it("keeps the entry added by the nearest proxy, not the client's own list", () => {
    expect(clientIp(request({ "x-forwarded-for": "192.0.2.66, 203.0.113.7" }))).toBe(
      "203.0.113.7"
    );
  });

  it("rejects values that are not addresses", () => {
    expect(clientIp(request({ "x-forwarded-for": "203.0.113.7, not-an-ip" }))).toBeNull();
    expect(clientIp(request({ "x-forwarded-for": "" }))).toBeNull();
    expect(clientIp(request({}))).toBeNull();
    expect(clientQuotaKey(request({}))).toBe("unknown");
  });

  it("normalizes IPv6 and IPv4-mapped addresses", () => {
    expect(clientIp(request({ "x-forwarded-for": "2001:DB8::1" }))).toBe("2001:db8::1");
    expect(clientIp(request({ "x-forwarded-for": "[2001:db8::1]" }))).toBe("2001:db8::1");
    expect(clientIp(request({ "x-forwarded-for": "::ffff:203.0.113.7" }))).toBe("203.0.113.7");
    expect(clientIp(request({ "x-forwarded-for": "::ffff:cb00:7107" }))).toBe("203.0.113.7");
  });

  it("counts a whole IPv6 /64 as one quota source", () => {
    const key = (address: string) => clientQuotaKey(request({ "x-forwarded-for": address }));
    expect(key("2001:db8:aa:bb::1")).toBe("2001:db8:aa:bb::/64");
    expect(key("2001:0db8:00aa:00bb:1234:5678:9abc:def0")).toBe("2001:db8:aa:bb::/64");
    expect(key("2001:db8:aa:bc::1")).toBe("2001:db8:aa:bc::/64");
    expect(key("::1")).toBe("0:0:0:0::/64");
    expect(key("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
    expect(key("203.0.113.7")).toBe("203.0.113.7");
    expect(key("::ffff:203.0.113.7")).toBe("203.0.113.7");
  });
});
