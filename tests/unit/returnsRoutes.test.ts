import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY, TEST_USER_ID } from "./support/signed-request";

type Answer = { data?: unknown; count?: number; error?: { code?: string; message: string } | null };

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

// Minimal PostgREST stand-in: records RPCs, answers in call order.
function withDatabase(answers: Answer[] = []) {
  const rpcs: Array<{ name: string; payload: Record<string, unknown> }> = [];
  let next = 0;
  const answer = () => Promise.resolve(answers[next++] ?? { data: [], error: null });
  serviceClient.mockReturnValue({
    rpc(name: string, payload: Record<string, unknown>) {
      rpcs.push({ name, payload });
      return answer();
    },
    from() {
      const query: Record<string, unknown> = {};
      for (const method of ["select", "eq", "in", "is", "or", "order", "limit", "range", "maybeSingle"]) {
        query[method] = () => query;
      }
      query.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        answer().then(resolve, reject);
      return query;
    },
  });
  return rpcs;
}

const OPERATION = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";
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

describe("GET /api/returns/history", () => {
  const route = () => import("../../app/api/returns/history/route");

  it("refuses a bad query before taking the history quota", async () => {
    withDatabase();
    const { GET } = await route();
    for (const query of ["month=2026-13", "cursor=not-a-cursor", "operation_id=abc", "status=lost"]) {
      expect(await json(await GET(signedRequest(`/api/returns/history?${query}`)))).toEqual({
        status: 400,
        json: { ok: false, error: "Invalid return history query" },
      });
    }
    expect(acquire).not.toHaveBeenCalled();
  });

  it("reads a filtered page under the quota and hands out the next cursor", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({
      history_key: `k${i}`,
      created_at: "2026-12-08T10:00:00.000Z",
      return_type: "internal",
    }));
    const rpcs = withDatabase([{ data: rows, error: null }]);
    const { GET } = await route();
    const result = await json(
      await GET(signedRequest("/api/returns/history?month=2026-12&search=&status=&t=1"))
    );
    expect(result.status).toBe(200);
    expect(result.json.rows).toHaveLength(50);
    expect(result.json.rows[0]).not.toHaveProperty("return_type");
    expect(result.json.has_more).toBe(true);
    expect(rpcs[0].payload).toMatchObject({ p_month: "2026-12-01", p_search: null, p_limit: 51 });
    expect(acquire).toHaveBeenCalledWith(expect.any(Request), "returnsHistory", {
      principal: TEST_USER_ID,
    });
    expect(release).toHaveBeenCalledWith("lease");

    // The cursor it handed out is accepted back.
    withDatabase([{ data: [], error: null }]);
    const next = await GET(
      signedRequest(`/api/returns/history?cursor=${result.json.next_cursor}`)
    );
    expect(next.status).toBe(200);
  });
});

describe("GET /api/returns/template-export", () => {
  it("refuses a malformed operation and answers 404 for an unknown one", async () => {
    withDatabase([{ data: [], error: null }]);
    const { GET } = await import("../../app/api/returns/template-export/route");
    expect(
      await json(await GET(signedRequest("/api/returns/template-export?operation_id=abc")))
    ).toEqual({ status: 400, json: { ok: false, error: "Invalid return operation" } });
    expect(
      await json(await GET(signedRequest(`/api/returns/template-export?operation_id=${OPERATION}`)))
    ).toEqual({ status: 404, json: { ok: false, error: "Return operation not found" } });
  });

  it("says when no new returns wait, as the signed-in user", async () => {
    const rpcs = withDatabase([{ data: [], error: null }, { data: null, error: null }]);
    const { GET } = await import("../../app/api/returns/template-export/route");
    expect(await json(await GET(signedRequest("/api/returns/template-export?operation_id=")))).toEqual({
      status: 409,
      json: { ok: false, error: "No new returns are waiting to be exported." },
    });
    expect(rpcs[0]).toMatchObject({
      name: "claim_return_template_export_batch_v2",
      payload: { p_actor_id: TEST_USER_ID, p_actor: "operator@stockpro.test" },
    });
  });
});

describe("POST /api/returns/confirm and /preview", () => {
  it("keeps the confirmation messages", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase([{ error: { code: "40001", message: "could not serialize" } }]);
    const { POST } = await import("../../app/api/returns/confirm/route");
    expect(
      await json(await POST(signedRequest("/api/returns/confirm", { method: "POST", body: { items: [] } })))
    ).toEqual({ status: 400, json: { ok: false, error: "Invalid return confirmation" } });
  });

  it("refuses the same IMEI twice in one return", async () => {
    withDatabase();
    const { POST } = await import("../../app/api/returns/preview/route");
    expect(
      await json(
        await POST(
          signedRequest("/api/returns/preview", {
            method: "POST",
            body: { lines: [{ imei: IMEI }, { imei: IMEI }], return_status: "available" },
          })
        )
      )
    ).toEqual({ status: 400, json: { ok: false, error: "Each IMEI can appear only once in the same return" } });
  });
});

describe("Customer Returns reads", () => {
  it("are closed to users without Customer Returns", async () => {
    withDatabase([{ count: 3, error: null }]);
    const { GET } = await import("../../app/api/returns/template-export/status/route");
    expect((await GET(signedRequest("/api/returns/template-export/status", { role: "viewer" }))).status).toBe(403);
    const response = await GET(signedRequest("/api/returns/template-export/status"));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await json(response)).toEqual({ status: 200, json: { ok: true, pending: 3 } });
  });
});
