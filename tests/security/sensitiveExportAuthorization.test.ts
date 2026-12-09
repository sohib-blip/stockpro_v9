import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_PERMISSIONS, permissionsForRole } from "../../lib/access-control";
import { permissionsForCapability } from "../../lib/security/capabilities";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "../unit/support/signed-request";

const { serviceClient, acquire } = vi.hoisted(() => ({
  serviceClient: vi.fn(),
  acquire: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));
vi.mock("@/lib/security/workload-budget", async (original) => ({
  ...(await original<typeof import("../../lib/security/workload-budget")>()),
  acquireWorkloadLease: acquire,
}));

const exportRoutes = [
  ["/api/dashboard/export", () => import("../../app/api/dashboard/export/route")],
  [
    "/api/dashboard/export-count-sheet",
    () => import("../../app/api/dashboard/export-count-sheet/route"),
  ],
] as const;

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  serviceClient.mockReset();
  acquire.mockReset();
});

describe("sensitive inventory export authorization", () => {
  it.each(exportRoutes)(
    "%s requires the raw inventory export capability before any database work",
    async (path, load) => {
      const { GET } = await load();
      expect(GET.access).toEqual(permissionsForCapability("inventory.export.raw"));

      // A viewer has the Dashboard but not the raw export.
      const viewer = await GET(signedRequest(path, { role: "viewer" }));
      expect(viewer.status).toBe(403);
      const dashboardOnly = await GET(
        signedRequest(path, {
          access: {
            role: "operator",
            permissions: { ...EMPTY_PERMISSIONS, can_dashboard: true },
          },
        })
      );
      expect(dashboardOnly.status).toBe(403);
      expect(acquire).not.toHaveBeenCalled();
      expect(serviceClient).not.toHaveBeenCalled();

      // With the capability the export is admitted (here refused by the budget,
      // so nothing reaches the database either).
      acquire.mockResolvedValue({
        ok: false,
        status: 429,
        reason: "rate_limited",
        retryAfterSeconds: 5,
      });
      const operator = await GET(
        signedRequest(path, {
          access: { role: "operator", permissions: permissionsForRole("operator") },
        })
      );
      expect(operator.status).toBe(429);
      expect(serviceClient).not.toHaveBeenCalled();
    }
  );

  it("uses an explicit projection for the global stock export", () => {
    const source = readFileSync(
      join(process.cwd(), "app/api/dashboard/export/route.ts"),
      "utf8"
    );

    expect(source).toContain(
      '.select("item_id,floor,device,box_code,imei")'
    );
    expect(source).not.toContain('.select("*")');
  });
});
