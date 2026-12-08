import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { getApiIdentity, ownApiUserEmail } from "../../lib/api-identity";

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
  });

  it("is the only way the NRD routes pick whose data they use", () => {
    for (const route of NRD_ROUTES) {
      const source = readFileSync(join(process.cwd(), "app/api/nrd", route, "route.ts"), "utf8");
      expect(source, route).toContain("ownApiUserEmail(");
      expect(source, route).toContain("if (!userEmail) return foreignEmailResponse();");
    }
    const identity = readFileSync(join(process.cwd(), "lib/api-identity.ts"), "utf8");
    expect(identity).not.toContain("resolveApiUserEmail");
  });

  it("answers 403 without touching the database when an admin asks for another account", async () => {
    const history = await import("../../app/api/nrd/history/route");
    const read = await history.GET(
      request(
        "admin",
        "admin@example.com",
        {},
        "https://stockpro.test/api/nrd/history?user_email=other%40example.com"
      )
    );
    expect(read.status).toBe(403);

    const start = await import("../../app/api/nrd/start/route");
    const write = await start.POST(
      request(
        "admin",
        "admin@example.com",
        {
          method: "POST",
          body: JSON.stringify({ user_email: "other@example.com", task: "Tests" }),
        },
        "https://stockpro.test/api/nrd/start"
      )
    );
    expect(write.status).toBe(403);
    expect(await write.json()).toEqual({
      ok: false,
      error: "You can only use your own account here.",
    });
  });
});
