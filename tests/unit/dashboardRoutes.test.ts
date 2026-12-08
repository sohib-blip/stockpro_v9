import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY, TEST_USER_ID } from "./support/signed-request";

type Answer = { data?: unknown; count?: number; error?: { message: string } | null };

const { serviceClient, acquire, release } = vi.hoisted(() => ({
  serviceClient: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));
vi.mock("@/lib/security/workload-budget", async (original) => ({
  ...(await original<typeof import("../../lib/security/workload-budget")>()),
  acquireWorkloadLease: acquire,
  releaseWorkloadLease: release,
}));

// Minimal PostgREST stand-in: answers queries and RPCs in call order.
function withDatabase(answers: Answer[]) {
  const tables: string[] = [];
  let next = 0;
  const answer = () => Promise.resolve(answers[next++] ?? { data: [], error: null });
  serviceClient.mockReturnValue({
    rpc: () => answer(),
    from(table: string) {
      tables.push(table);
      const query: Record<string, unknown> = {};
      for (const method of ["select", "eq", "in", "or", "order", "limit", "overrideTypes"]) {
        query[method] = () => query;
      }
      query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        answer().then(resolve, reject);
      return query;
    },
  });
  return tables;
}

const IMEI = "990000000000011";

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
  acquire.mockResolvedValue({ ok: true, leaseId: "lease" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  serviceClient.mockReset();
  acquire.mockReset();
  release.mockReset();
});

async function json(response: Response) {
  return { status: response.status, json: await response.json() };
}

describe("POST /api/dashboard/imei-search", () => {
  async function search(body: unknown) {
    const { POST } = await import("../../app/api/dashboard/imei-search/route");
    return POST(signedRequest("/api/dashboard/imei-search", { method: "POST", body, role: "viewer" }));
  }

  it("finds the IMEIs under a quota and is never cached", async () => {
    withDatabase([
      {
        data: [{ imei: IMEI, status: "in", boxes: { box_code: "B-1", floor: "1", bins: { name: "FMB140" } } }],
        error: null,
      },
    ]);
    const response = await search({ imeisText: `${IMEI}\n990000000000029` });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await json(response)).toMatchObject({
      status: 200,
      json: { ok: true, total: 2, found: 1, not_found: 1 },
    });
    expect(acquire).toHaveBeenCalledWith(expect.any(Request), "imeiSearch", {
      principal: TEST_USER_ID,
    });
    expect(release).toHaveBeenCalledWith("lease");
  });

  it("keeps its messages and does not use the quota for invalid input", async () => {
    withDatabase([]);
    expect(await json(await search({ imeisText: "12345" }))).toEqual({
      status: 400,
      json: {
        ok: false,
        error: "Enter at least one valid 15-digit IMEI or 12-digit MatrixIQ serial number",
      },
    });
    const many = Array.from({ length: 201 }, (_, i) => String(990000000000000 + i));
    expect((await json(await search({ imeis: many }))).json.error).toBe(
      "Search supports at most 200 unique IMEIs"
    );
    expect((await json(await search("{"))).json.error).toBe("Invalid IMEI search request");
    expect((await search({ imeisText: "9".repeat(33 * 1024) })).status).toBe(413);
    expect(acquire).not.toHaveBeenCalled();
  });
});

describe("POST /api/dashboard/box-search", () => {
  it("keeps its messages and does not use the quota for invalid input", async () => {
    withDatabase([]);
    const { POST } = await import("../../app/api/dashboard/box-search/route");
    const search = async (body: unknown) =>
      json(await POST(signedRequest("/api/dashboard/box-search", { method: "POST", body })));
    expect((await search({ boxCodesText: " " })).json.error).toBe("Enter at least one box ID");
    expect((await search({ boxCodesText: "X".repeat(201) })).json.error).toMatch(
      /^Box IDs must be at most \d+ characters$/
    );
    expect(acquire).not.toHaveBeenCalled();
  });

  it("finds boxes with their stock count", async () => {
    withDatabase([
      { data: [{ id: "box-1", box_code: "B-1", floor: "2", bins: { name: "FMB140" } }], error: null },
      { data: [{ box_id: "box-1", stock_count: 7 }], error: null },
    ]);
    const { POST } = await import("../../app/api/dashboard/box-search/route");
    const response = await POST(
      signedRequest("/api/dashboard/box-search", { method: "POST", body: { boxCodesText: "b-1" } })
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await json(response)).toMatchObject({ status: 200, json: { ok: true, total: 1, found: 1 } });
  });
});

describe("Dashboard reads", () => {
  it("answers 400 without a device and 500 with a neutral message", async () => {
    const { GET } = await import("../../app/api/dashboard/drilldown/route");
    withDatabase([]);
    expect(await json(await GET(signedRequest("/api/dashboard/drilldown")))).toEqual({
      status: 400,
      json: { ok: false, error: "Missing device_id" },
    });

    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase([{ error: { message: 'relation "dashboard_drilldown_view" does not exist' } }]);
    expect(await json(await GET(signedRequest("/api/dashboard/drilldown?device_id=d1")))).toEqual({
      status: 500,
      json: { ok: false, error: "Device details could not be loaded" },
    });
  });

  it("computes the summary KPIs for a viewer", async () => {
    withDatabase([
      { count: 42, error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null },
    ]);
    const { GET } = await import("../../app/api/dashboard/summary/route");
    expect(await json(await GET(signedRequest("/api/dashboard/summary", { role: "viewer" })))).toEqual({
      status: 200,
      json: { ok: true, kpis: { total_bins: 0, total_boxes: 0, total_imei: 42, alerts: 0 } },
    });
  });

  it("lets Supply read device stock without the Dashboard", async () => {
    withDatabase([{ data: [], error: null }, { data: [], error: null }]);
    const { GET } = await import("../../app/api/dashboard/bins/route");
    const response = await GET(
      signedRequest("/api/dashboard/bins", {
        access: {
          role: "operator",
          permissions: {
            can_dashboard: false,
            can_inventory_export: false,
            can_inbound: false,
            can_outbound: false,
            can_returns: false,
            can_transfer: false,
            can_labels: false,
            can_bins: false,
            can_accessories: false,
            can_supply: true,
            can_nrd: false,
            can_admin: false,
          },
        },
      })
    );
    expect(response.status).toBe(200);
  });
});
