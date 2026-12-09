import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_PERMISSIONS } from "../../lib/access-control";
import { signedRequest, TEST_SERVICE_ROLE_KEY, TEST_USER_ID } from "./support/signed-request";

const { serviceClient, acquire, release, loadPlan, loadItems } = vi.hoisted(() => ({
  serviceClient: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
  loadPlan: vi.fn(),
  loadItems: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));
vi.mock("@/lib/security/workload-budget", async (original) => ({
  ...(await original<typeof import("../../lib/security/workload-budget")>()),
  acquireWorkloadLease: acquire,
  releaseWorkloadLease: release,
}));
vi.mock("@/app/api/dispatch-planning/plan/_plan", async (original) => ({
  ...(await original<typeof import("../../app/api/dispatch-planning/plan/_plan")>()),
  loadDispatchPlanById: loadPlan,
}));
vi.mock("@/app/api/dispatch-planning/_server", async (original) => ({
  ...(await original<typeof import("../../app/api/dispatch-planning/_server")>()),
  loadDispatchInventoryItems: loadItems,
}));

const PLAN = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
  acquire.mockResolvedValue({ ok: true, leaseId: "lease" });
  serviceClient.mockReturnValue({});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const mock of [serviceClient, acquire, release, loadPlan, loadItems]) mock.mockReset();
});

async function json(response: Response) {
  return { status: response.status, json: await response.json() };
}

describe("Dispatch Planning commands", () => {
  it("keep their 400 messages", async () => {
    const cases: Array<[() => Promise<{ POST: (req: Request) => Promise<Response> }>, string, string]> = [
      [() => import("../../app/api/dispatch-planning/undo/route"), "/api/dispatch-planning/undo", "Invalid dispatch undo request."],
      [() => import("../../app/api/dispatch-planning/plan/lock/route"), "/api/dispatch-planning/plan/lock", "Invalid dispatch planning action."],
      [() => import("../../app/api/dispatch-planning/plan/assign/route"), "/api/dispatch-planning/plan/assign", "Invalid order assignment."],
      [() => import("../../app/api/dispatch-planning/manual/route"), "/api/dispatch-planning/manual", "Invalid manual packaging outbound."],
      [() => import("../../app/api/dispatch-planning/confirm/route"), "/api/dispatch-planning/confirm", "Invalid dispatch confirmation."],
    ];
    for (const [load, path, message] of cases) {
      const { POST } = await load();
      expect(await json(await POST(signedRequest(path, { method: "POST", body: {} })))).toEqual({
        status: 400,
        json: { ok: false, error: message },
      });
    }
    expect(serviceClient).not.toHaveBeenCalled();
  });

  it("lets only an admin take over today's planning", async () => {
    loadPlan.mockResolvedValue({
      id: PLAN,
      status: "OPEN",
      plan_date: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Brussels" }).format(new Date()),
      planner_id: "someone-else",
      planner_email: "planner@stockpro.test",
    });
    const { POST } = await import("../../app/api/dispatch-planning/plan/lock/route");
    const result = await json(
      await POST(
        signedRequest("/api/dispatch-planning/plan/lock", {
          method: "POST",
          body: { plan_id: PLAN, action: "takeover" },
        })
      )
    );
    expect(result).toEqual({
      status: 403,
      json: { ok: false, error: "Only an admin can take over another person's dispatch planning." },
    });
  });
});

describe("Dispatch Planning reads", () => {
  it("checks the label request before taking the labels quota", async () => {
    const { GET } = await import("../../app/api/dispatch-planning/plan/labels/route");
    for (const query of ["", "?plan_id=x", `?plan_id=${PLAN}&assignee_id=nope`]) {
      expect(await json(await GET(signedRequest(`/api/dispatch-planning/plan/labels${query}`)))).toEqual({
        status: 400,
        json: { ok: false, error: "Invalid vehicle label request." },
      });
    }
    expect(acquire).not.toHaveBeenCalled();

    loadPlan.mockResolvedValue(null);
    const missing = await GET(signedRequest(`/api/dispatch-planning/plan/labels?plan_id=${PLAN}&assignee_id=`));
    expect(missing.status).toBe(404);
    expect(acquire).toHaveBeenCalledWith(expect.any(Request), "dispatchLabels", { principal: TEST_USER_ID });
    expect(release).toHaveBeenCalledWith("lease");
  });

  it("refuses a malformed batch id", async () => {
    const history = await import("../../app/api/dispatch-planning/history/route");
    const exportRoute = await import("../../app/api/dispatch-planning/export/route");
    for (const response of [
      await history.GET(signedRequest("/api/dispatch-planning/history?id=abc")),
      await exportRoute.GET(signedRequest("/api/dispatch-planning/export")),
    ]) {
      expect(await json(response)).toEqual({ status: 400, json: { ok: false, error: "Invalid dispatch batch." } });
    }
  });

  it("opens the dimension catalog to Inventory Setup users too", async () => {
    loadItems.mockResolvedValue({ available: true, items: [] });
    const { GET } = await import("../../app/api/dispatch-planning/items/route");
    const binsOnly = await GET(
      signedRequest("/api/dispatch-planning/items", {
        access: { role: "operator", permissions: { ...EMPTY_PERMISSIONS, can_bins: true } },
      })
    );
    expect(await json(binsOnly)).toEqual({ status: 200, json: { ok: true, items: [] } });
    expect((await GET(signedRequest("/api/dispatch-planning/items", { role: "viewer" }))).status).toBe(403);
  });

  it("asks for a workbook file on the vehicle-labels upload", async () => {
    const { POST } = await import("../../app/api/dispatch-planning/vehicle-labels/route");
    expect(
      await json(await POST(signedRequest("/api/dispatch-planning/vehicle-labels", { method: "POST", body: {} })))
    ).toEqual({ status: 400, json: { ok: false, error: "Upload the daily workbook as a file." } });
    expect(release).toHaveBeenCalledWith("lease");
  });
});
