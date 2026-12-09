import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setSignedIdentityHeaders } from "../../lib/api/identity-signature";
import { permissionsForRole } from "../../lib/access-control";
import { signedRequest, TEST_SERVICE_ROLE_KEY, TEST_USER_ID } from "./support/signed-request";

type Answer = { data?: unknown; error?: { code?: string; message: string } | null };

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

// Minimal PostgREST stand-in: records RPC payloads, answers in call order.
function withDatabase(answers: Answer[] = []) {
  const rpcs: Array<{ name: string; payload: unknown }> = [];
  let next = 0;
  const answer = () => Promise.resolve(answers[next++] ?? { data: [], error: null });
  serviceClient.mockReturnValue({
    rpc(name: string, payload: unknown) {
      rpcs.push({ name, payload });
      return answer();
    },
    from() {
      const query: Record<string, unknown> = {};
      for (const method of ["select", "eq", "in", "or", "order", "limit", "range"]) {
        query[method] = () => query;
      }
      query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        answer().then(resolve, reject);
      return query;
    },
  });
  return rpcs;
}

const ACCESSORY = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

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

describe("POST /api/outbound/eod-confirm", () => {
  async function confirm(body: unknown) {
    const { POST } = await import("../../app/api/outbound/eod-confirm/route");
    return json(await POST(signedRequest("/api/outbound/eod-confirm", { method: "POST", body })));
  }

  it("takes each IMEI out once, as the signed-in user", async () => {
    const rpcs = withDatabase([{ data: { ok: true, moved: 2 }, error: null }]);
    const result = await confirm({
      imeis: ["990000000000011", "990000000000011", "990000000000029"],
      shipment_ref: "SHIP-1",
    });
    expect(result).toEqual({ status: 200, json: { ok: true, moved: 2 } });
    expect(rpcs[0]).toMatchObject({
      name: "confirm_outbound_batch",
      payload: {
        p_imeis: ["990000000000011", "990000000000029"],
        p_actor_id: TEST_USER_ID,
        p_source: "manual",
        p_shipment_ref: "SHIP-1",
      },
    });
  });

  it("keeps its 400 message and maps a stock conflict", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase([{ error: { code: "40001", message: "could not serialize access" } }]);
    expect(await confirm({ imeis: ["12"] })).toEqual({
      status: 400,
      json: { ok: false, error: "Invalid outbound confirmation" },
    });
    const conflict = await confirm({ imeis: ["990000000000011"] });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).not.toContain("serialize");
  });
});

describe("POST /api/accessories/outbound/manual", () => {
  it("previews and refuses more than the stock", async () => {
    withDatabase([{ data: [{ id: ACCESSORY, name: "Cable", current_stock: 3 }], error: null }]);
    const { POST } = await import("../../app/api/accessories/outbound/manual/route");
    const result = await json(
      await POST(
        signedRequest("/api/accessories/outbound/manual", {
          method: "POST",
          body: { preview: "1", lines: [{ accessory_id: ACCESSORY, qty: 2 }, { accessory_id: ACCESSORY, qty: 2 }] },
        })
      )
    );
    expect(result).toEqual({
      status: 400,
      json: { ok: false, error: "Not enough stock for Cable. Stock: 3, needed: 4" },
    });
    expect(
      await json(
        await POST(signedRequest("/api/accessories/outbound/manual", { method: "POST", body: { lines: [] } }))
      )
    ).toEqual({ status: 400, json: { ok: false, error: "Invalid accessory outbound request" } });
  });
});

describe("GET /api/outbound/history", () => {
  it("refuses an impossible page and reads the first page by default", async () => {
    withDatabase([{ data: [], error: null }]);
    const { GET } = await import("../../app/api/outbound/history/route");
    expect((await GET(signedRequest("/api/outbound/history?page=abc"))).status).toBe(400);
    expect(await json(await GET(signedRequest("/api/outbound/history?page=")))).toEqual({
      status: 200,
      json: { ok: true, rows: [], page: 1 },
    });
  });
});

describe("POST /api/outbound/eod-preview", () => {
  it("answers a missing file with 400 and always releases the lease", async () => {
    withDatabase();
    const form = new FormData();
    form.set("preview", "1");
    const headers = new Headers();
    setSignedIdentityHeaders(
      headers,
      {
        userId: TEST_USER_ID,
        email: "operator@stockpro.test",
        access: { role: "operator", permissions: permissionsForRole("operator") },
      },
      { method: "POST", pathname: "/api/outbound/eod-preview" }
    );
    const request = new Request("https://stockpro.test/api/outbound/eod-preview", {
      method: "POST",
      headers,
      body: form,
    });
    const { POST } = await import("../../app/api/outbound/eod-preview/route");
    expect(await json(await POST(request))).toEqual({
      status: 400,
      json: { ok: false, error: "No file uploaded" },
    });
    expect(acquire).toHaveBeenCalledWith(expect.any(Request), "outboundPreview", {
      principal: TEST_USER_ID,
    });
    expect(release).toHaveBeenCalledWith("lease");
  });
});

describe("GET /api/accessories/list", () => {
  it("is for Accessory Outbound users only", async () => {
    withDatabase([{ data: [{ id: ACCESSORY }], error: null }]);
    const { GET } = await import("../../app/api/accessories/list/route");
    expect((await GET(signedRequest("/api/accessories/list", { role: "viewer" }))).status).toBe(403);
    expect(await json(await GET(signedRequest("/api/accessories/list")))).toEqual({
      status: 200,
      json: { ok: true, rows: [{ id: ACCESSORY }] },
    });
  });
});
