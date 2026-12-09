import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY, TEST_USER_ID } from "./support/signed-request";

type Call = { table: string; op: string; payload?: unknown; filters: unknown[][] };
type Answer = { data?: unknown; error?: { code?: string; message: string } | null };

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));

// Minimal PostgREST stand-in: records each query or RPC and answers in order.
function withDatabase(answers: Answer[] = []) {
  const calls: Call[] = [];
  const answer = (call: Call) =>
    Promise.resolve(answers[calls.indexOf(call)] ?? { data: null, error: null });
  serviceClient.mockReturnValue({
    rpc(name: string, payload: unknown) {
      const call: Call = { table: name, op: "rpc", payload, filters: [] };
      calls.push(call);
      return answer(call);
    },
    from(table: string) {
      const call: Call = { table, op: "select", filters: [] };
      calls.push(call);
      const record = (op: string) => (payload?: unknown) => {
        call.op = op;
        if (payload !== undefined) call.payload = payload;
        return query;
      };
      const filter = (name: string) => (...args: unknown[]) => {
        call.filters.push([name, ...args]);
        return query;
      };
      const query: Record<string, unknown> = {
        select: () => query,
        update: record("update"),
        insert: record("insert"),
        delete: record("delete"),
        eq: filter("eq"),
        in: filter("in"),
        or: filter("or"),
        order: () => query,
        limit: filter("limit"),
        maybeSingle: () => query,
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
          answer(call).then(resolve, reject),
      };
      return query;
    },
  });
  return calls;
}

const PACKAGING = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";
const OPERATION = "7a9619ff-8b86-4d11-b42d-00c04fc964aa";

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  serviceClient.mockReset();
});

async function json(response: Response) {
  return { status: response.status, json: await response.json() };
}

function post(path: string, body: unknown, method = "POST") {
  return signedRequest(path, { method, body });
}

describe("POST /api/packaging/adjust", () => {
  it("adjusts the stock as the signed-in user", async () => {
    const calls = withDatabase([{ data: { ok: true, on_hand_stock: 12 }, error: null }]);
    const { POST } = await import("../../app/api/packaging/adjust/route");
    const result = await json(
      await POST(
        post("/api/packaging/adjust", {
          operation_id: OPERATION,
          packaging_type_id: PACKAGING,
          mode: "receive",
          quantity: 2,
          reason: "Delivery",
        })
      )
    );
    expect(result).toEqual({ status: 200, json: { ok: true, on_hand_stock: 12 } });
    expect(calls[0]).toMatchObject({
      table: "adjust_packaging_stock",
      payload: { p_actor_id: TEST_USER_ID, p_actor: "operator@stockpro.test", p_quantity: 2 },
    });
  });

  it("keeps its 400 message and maps stock errors", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const calls = withDatabase([{ error: { code: "23514", message: "check violation" } }]);
    const { POST } = await import("../../app/api/packaging/adjust/route");
    expect(await json(await POST(post("/api/packaging/adjust", { mode: "receive" })))).toEqual({
      status: 400,
      json: { ok: false, error: "Invalid packaging stock adjustment" },
    });
    expect(calls).toHaveLength(0);
    const refused = await json(
      await POST(
        post("/api/packaging/adjust", {
          operation_id: OPERATION,
          packaging_type_id: PACKAGING,
          mode: "remove",
          quantity: 2,
          reason: "Damaged",
        })
      )
    );
    expect(refused.status).toBe(400);
    expect(refused.json.ok).toBe(false);
  });
});

describe("POST /api/packaging/create and /update", () => {
  const details = {
    code: "E2E-BOX",
    name: "E2E Box",
    category: "BOX",
    length_cm: 60,
    width_cm: 40,
    height_cm: 40,
    on_hand_stock: 5,
    minimum_stock: 1,
  };

  it("creates with 201 and refuses a duplicate with 409", async () => {
    const calls = withDatabase([
      { data: { ok: true, id: PACKAGING }, error: null },
      { error: { code: "23505", message: "duplicate key" } },
    ]);
    const { POST } = await import("../../app/api/packaging/create/route");
    const created = await json(await POST(post("/api/packaging/create", details)));
    expect(created).toEqual({ status: 201, json: { ok: true, id: PACKAGING } });
    expect(calls[0].payload).toMatchObject({ p_packaging_type_id: null, p_code: "E2E-BOX" });
    expect(await json(await POST(post("/api/packaging/create", details)))).toEqual({
      status: 409,
      json: { ok: false, error: "A packaging format with this code or name already exists" },
    });
  });

  it("updates the format it is given", async () => {
    const calls = withDatabase([{ data: { ok: true }, error: null }]);
    const { POST } = await import("../../app/api/packaging/update/route");
    const result = await json(
      await POST(post("/api/packaging/update", { ...details, id: PACKAGING }))
    );
    expect(result.status).toBe(200);
    expect(calls[0].payload).toMatchObject({ p_packaging_type_id: PACKAGING });
  });

  it("answers the generic details message for invalid input", async () => {
    const calls = withDatabase();
    const { POST } = await import("../../app/api/packaging/create/route");
    expect(await json(await POST(post("/api/packaging/create", { name: "" })))).toEqual({
      status: 400,
      json: { ok: false, error: "Invalid packaging details" },
    });
    expect(calls).toHaveLength(0);
  });
});

describe("GET /api/packaging/list and /history", () => {
  it("lists active formats with numbers, or all of them for Inventory Setup", async () => {
    const calls = withDatabase([
      {
        data: [{ id: PACKAGING, length_cm: "60", width_cm: null, height_cm: "40", on_hand_stock: "5", reserved_stock: "2", minimum_stock: null }],
        error: null,
      },
      { data: [], error: null },
    ]);
    const { GET } = await import("../../app/api/packaging/list/route");
    const result = await json(await GET(signedRequest(`/api/packaging/list?t=${Date.now()}`)));
    expect(result.json.rows[0]).toMatchObject({
      length_cm: 60,
      width_cm: null,
      on_hand_stock: 5,
      reserved_stock: 2,
      minimum_stock: 0,
      available_stock: 3,
    });
    expect(calls[0].filters).toEqual([["eq", "active", true]]);
    await GET(signedRequest("/api/packaging/list?include_hidden=1"));
    expect(calls[1].filters).toEqual([]);
  });

  it("treats empty history parameters as absent and refuses bad ones", async () => {
    const calls = withDatabase([{ data: [{ id: "m1" }], error: null }]);
    const { GET } = await import("../../app/api/packaging/history/route");
    expect(
      await json(await GET(signedRequest("/api/packaging/history?packaging_type_id=&limit=")))
    ).toEqual({ status: 200, json: { ok: true, rows: [{ id: "m1" }] } });
    expect(calls[0].filters).toEqual([["limit", 200]]);
    expect(await json(await GET(signedRequest("/api/packaging/history?limit=9999")))).toEqual({
      status: 400,
      json: { ok: false, error: "Invalid packaging history request" },
    });
  });
});

describe("POST /api/packaging/toggle-active", () => {
  it("hides a format and answers 404 for an unknown one", async () => {
    const calls = withDatabase([
      { data: { id: PACKAGING, name: "Box", active: false }, error: null },
      { data: null, error: null },
    ]);
    const { POST } = await import("../../app/api/packaging/toggle-active/route");
    const hidden = await json(
      await POST(post("/api/packaging/toggle-active", { id: PACKAGING, active: false }))
    );
    expect(hidden).toEqual({ status: 200, json: { ok: true, row: { id: PACKAGING, name: "Box", active: false } } });
    expect(calls[0].payload).toMatchObject({ active: false, updated_by_id: TEST_USER_ID });
    expect(
      await json(await POST(post("/api/packaging/toggle-active", { id: PACKAGING, active: true })))
    ).toEqual({ status: 404, json: { ok: false, error: "Packaging format not found" } });
    expect(
      (await json(await POST(post("/api/packaging/toggle-active", { id: "x" })))).json.error
    ).toBe("Invalid packaging visibility request");
  });
});

describe("/api/packaging/rules", () => {
  it("keeps its 400 message for invalid rules", async () => {
    const calls = withDatabase();
    const { POST, DELETE } = await import("../../app/api/packaging/rules/route");
    for (const response of [
      await POST(post("/api/packaging/rules", { trigger: { kind: "car" } })),
      await DELETE(post("/api/packaging/rules", { id: "1" }, "DELETE")),
    ]) {
      expect(await json(response)).toEqual({
        status: 400,
        json: { ok: false, error: "Invalid packaging rule" },
      });
    }
    expect(calls).toHaveLength(0);
  });

  it("saves a device rule with the user's email", async () => {
    const calls = withDatabase([
      { data: [{ id: PACKAGING, name: "Sleeve", category: "SLEEVE" }], error: null },
      { data: { id: OPERATION }, error: null },
      { data: null, error: null },
      { error: null },
    ]);
    const { POST } = await import("../../app/api/packaging/rules/route");
    const result = await json(
      await POST(
        post("/api/packaging/rules", {
          trigger: { kind: "device", id: OPERATION },
          packaging_type_id: PACKAGING,
          quantity: "2",
        })
      )
    );
    expect(result).toEqual({ status: 200, json: { ok: true, updated: false } });
    expect(calls[3]).toMatchObject({
      table: "packaging_rules",
      op: "insert",
      payload: { trigger_device_id: OPERATION, quantity: 2, updated_by_email: "operator@stockpro.test" },
    });
  });
});

describe("GET /api/accessory-bins/export", () => {
  it("returns the accessory and packaging workbook", async () => {
    withDatabase([
      { data: [{ name: "Cable", category: "Harness", current_stock: 3, minimum_stock: 1, active: true }], error: null },
      { data: [], error: null },
    ]);
    const { GET } = await import("../../app/api/accessory-bins/export/route");
    const response = await GET(signedRequest("/api/accessory-bins/export", { role: "viewer" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Disposition")).toContain("accessories-stock.xlsx");
    expect((await response.arrayBuffer()).byteLength).toBeGreaterThan(100);
  });

  it("hides a database failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase([{ error: { message: "relation does not exist" } }, { data: [], error: null }]);
    const { GET } = await import("../../app/api/accessory-bins/export/route");
    expect(await json(await GET(signedRequest("/api/accessory-bins/export")))).toEqual({
      status: 500,
      json: { ok: false, error: "Export accessories failed" },
    });
  });
});
