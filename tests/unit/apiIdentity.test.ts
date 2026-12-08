import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getApiIdentity, ownApiUserEmail, ownUserEmail } from "../../lib/api-identity";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "./support/signed-request";

// The fake client has no methods: any query would throw and answer 500.
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({}) }));
// Vitest has no "@/" alias here: route imports of real modules are pointed at
// the actual files, the others are replaced by small fakes.
vi.mock("@/lib/api-identity", () => import("../../lib/api-identity"));
vi.mock("@/lib/api-error", () => import("../../lib/api-error"));
vi.mock("@/lib/nrd-time", () => import("../../lib/nrd-time"));
vi.mock("@/lib/nrd-sync", () => ({
  syncNrdForReader: vi.fn(),
  trySyncNrdForUser: vi.fn(),
}));

const NRD_ROUTES = ["start", "stop", "current", "history", "stats", "export"];

function request(role: string, email = "operator@example.com", init: RequestInit = {}, url = "https://stockpro.test/api/nrd/current") {
  return new Request(url, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-stockpro-user-id": "00000000-0000-4000-8000-000000000001",
      "x-stockpro-user-email": email,
      "x-stockpro-user-role": role,
    },
  });
}

describe("authenticated API identity", () => {
  it("uses the trusted identity injected by the proxy", () => {
    expect(getApiIdentity(request("operator"))).toEqual({
      userId: "00000000-0000-4000-8000-000000000001",
      email: "operator@example.com",
      role: "operator",
    });
  });

  it("returns the signed-in email when none or the same one is passed", () => {
    expect(ownApiUserEmail(request("operator"))).toBe("operator@example.com");
    expect(ownApiUserEmail(request("operator"), null)).toBe("operator@example.com");
    expect(ownApiUserEmail(request("operator"), "")).toBe("operator@example.com");
    expect(ownApiUserEmail(request("operator"), " Operator@Example.com ")).toBe(
      "operator@example.com"
    );
  });

  it("refuses another email, for administrators too", () => {
    expect(ownApiUserEmail(request("operator"), "other@example.com")).toBeNull();
    expect(ownApiUserEmail(request("admin"), "other@example.com")).toBeNull();
    expect(ownApiUserEmail(request("admin"), ["other@example.com"])).toBeNull();
    expect(ownUserEmail("admin@example.com", "other@example.com")).toBeNull();
    expect(ownUserEmail("admin@example.com", " ADMIN@example.com")).toBe("admin@example.com");
  });

  it("is the only way the NRD routes pick whose data they use", () => {
    for (const route of NRD_ROUTES) {
      const source = readFileSync(join(process.cwd(), "app/api/nrd", route, "route.ts"), "utf8");
      // The email comes from the identity the proxy signed (lib/api/route.ts).
      expect(source, route).toContain("ownUserEmail(identity.email, ");
      expect(source, route).toContain("if (!userEmail) return foreignEmailResponse();");
    }
    const identity = readFileSync(join(process.cwd(), "lib/api-identity.ts"), "utf8");
    expect(identity).not.toContain("resolveApiUserEmail");
  });

  it("answers 403 without touching the database when an admin asks for another account", async () => {
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
    const admin = { role: "admin" as const, email: "admin@example.com" };
    const history = await import("../../app/api/nrd/history/route");
    const read = await history.GET(
      signedRequest("/api/nrd/history?user_email=other%40example.com", admin)
    );
    expect(read.status).toBe(403);

    const start = await import("../../app/api/nrd/start/route");
    const write = await start.POST(
      signedRequest("/api/nrd/start", {
        ...admin,
        method: "POST",
        body: { user_email: "other@example.com", task: "Tests" },
      })
    );
    expect(write.status).toBe(403);
    expect(await write.json()).toEqual({
      ok: false,
      error: "You can only use your own account here.",
    });
    vi.unstubAllEnvs();
  });
});
