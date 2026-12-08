import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const rpc = vi.fn();
  const signIn = vi.fn();
  return {
    rpc,
    signIn,
    recordConnectionEvent: vi.fn(),
    auth: () => ({
      supabaseService: () => ({ rpc }),
      supabaseAnon: () => ({ auth: { signInWithPassword: signIn } }),
      activateAppSession: vi.fn(),
    }),
  };
});

vi.mock("../../lib/auth", () => mocks.auth());
vi.mock("@/lib/auth", () => mocks.auth());
// Vitest has no "@/" alias here: route imports of real modules are pointed at
// the actual files.
vi.mock("@/lib/security/connection-events", async () => ({
  ...(await import("../../lib/security/connection-events")),
  recordConnectionEvent: mocks.recordConnectionEvent,
}));
vi.mock("@/lib/security/request-budget", () => import("../../lib/security/request-budget"));
vi.mock("@/lib/security/workload-budget", () => import("../../lib/security/workload-budget"));
vi.mock("@/lib/security/app-session", () => import("../../lib/security/app-session"));
vi.mock("@/lib/security/client-ip", () => import("../../lib/security/client-ip"));

import { POST } from "../../app/api/auth/login/route";

const SECRET = "unit-test-budget-secret";
const digest = (value: string) => createHmac("sha256", SECRET).update(value).digest("hex");

function wrongPassword(email: string, address: string) {
  return POST(
    new Request("https://stockpro.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": address },
      body: JSON.stringify({ email, password: "wrong-password" }),
    })
  );
}

function admissionKeys(call: number) {
  const parameters = mocks.rpc.mock.calls[call][1];
  return { principal: parameters.p_principal_hash, source: parameters.p_source_hash };
}

describe("sign-in quota keys", () => {
  beforeEach(() => {
    process.env.WORKLOAD_BUDGET_HASH_SECRET = SECRET;
    mocks.rpc.mockReset();
    mocks.rpc.mockImplementation(async (name: string) =>
      name === "acquire_workload_lease"
        ? { data: [{ allowed: true, lease_id: "lease-1" }], error: null }
        : { data: null, error: null }
    );
    mocks.signIn.mockReset();
    mocks.signIn.mockResolvedValue({
      data: { session: null, user: null },
      error: { status: 400, code: "invalid_credentials" },
    });
    mocks.recordConnectionEvent.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("counts attempts per email + address and per address, hashed", async () => {
    expect((await wrongPassword("Victim@Example.test", "203.0.113.7")).status).toBe(401);

    const keys = admissionKeys(0);
    expect(keys.principal).toBe(digest("victim@example.test from 203.0.113.7"));
    expect(keys.source).toBe(digest("203.0.113.7"));
    expect(JSON.stringify(mocks.rpc.mock.calls[0][1])).not.toContain("victim@example.test");
  });

  it("does not share an account's counter between two addresses", async () => {
    await wrongPassword("victim@example.test", "203.0.113.7");
    await wrongPassword("victim@example.test", "198.51.100.4");
    const attacker = admissionKeys(0);
    const victim = admissionKeys(2);

    expect(victim.principal).not.toBe(attacker.principal);
    expect(victim.source).not.toBe(attacker.source);
  });

  it("keeps one address counter across every email tried from it", async () => {
    await wrongPassword("first@example.test", "203.0.113.7");
    await wrongPassword("second@example.test", "203.0.113.7");

    expect(admissionKeys(2).source).toBe(admissionKeys(0).source);
    expect(admissionKeys(2).principal).not.toBe(admissionKeys(0).principal);
  });

  it("treats addresses of one IPv6 /64 as the same source", async () => {
    await wrongPassword("victim@example.test", "2001:db8:aa:bb::1");
    await wrongPassword("victim@example.test", "2001:db8:aa:bb::2");

    expect(admissionKeys(2)).toEqual(admissionKeys(0));
    expect(admissionKeys(0).source).toBe(digest("2001:db8:aa:bb::/64"));
  });

  it("refuses the attempt when the address quota is used up", async () => {
    mocks.rpc.mockResolvedValueOnce({
      data: [{ allowed: false, reason: "rate_limited", retry_after_seconds: 42 }],
      error: null,
    });

    const response = await wrongPassword("victim@example.test", "203.0.113.7");
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("42");
    expect(mocks.signIn).not.toHaveBeenCalled();
  });
});
