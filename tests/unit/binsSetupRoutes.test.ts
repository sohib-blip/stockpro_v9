import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "./support/signed-request";

type Call = { table: string; op: string; payload?: unknown; filters: unknown[][] };
type Answer = { data?: unknown; error?: { code?: string; message: string } | null };

const { serviceClient, loadInventory } = vi.hoisted(() => ({
  serviceClient: vi.fn(),
  loadInventory: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));
vi.mock("@/app/api/dispatch-planning/_server", () => ({
  loadDispatchInventoryItems: loadInventory,
}));

// Minimal PostgREST stand-in: records each query and answers in order.
function withDatabase(answers: Answer[] = []) {
  const calls: Call[] = [];
  serviceClient.mockReturnValue({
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
        upsert: record("upsert"),
        delete: record("delete"),
        eq: filter("eq"),
        limit: () => query,
        order: () => query,
        maybeSingle: () => query,
        overrideTypes: () => query,
        then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
          Promise.resolve(answers[calls.indexOf(call)] ?? { data: null, error: null }).then(
            resolve,
            reject
          ),
      };
      return query;
    },
  });
  return calls;
}

const DEVICE = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";
const ACCESSORY = "7a9619ff-8b86-4d11-b42d-00c04fc964aa";

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  serviceClient.mockReset();
  loadInventory.mockReset();
});

async function json(response: Response) {
  return { status: response.status, json: await response.json() };
}

describe("POST /api/bins/templates/save", () => {
  async function save(body: unknown) {
    const { POST } = await import("../../app/api/bins/templates/save/route");
    return json(await POST(signedRequest("/api/bins/templates/save", { method: "POST", body })));
  }

  it("saves a rule with the counts the screen sends", async () => {
    const calls = withDatabase([{ data: [], error: null }]);
    const result = await save({
      device_id: DEVICE,
      accessory_bin_id: ACCESSORY,
      quantity: 2,
      per_devices: "5",
      per_order: false,
      extra: "ignored",
    });
    expect(result).toEqual({ status: 200, json: { ok: true, updated: false } });
    expect(calls[1]).toMatchObject({
      op: "upsert",
      payload: {
        device_id: DEVICE,
        accessory_bin_id: ACCESSORY,
        quantity: 2,
        per_devices: 5,
        per_order: false,
      },
    });
  });

  it("keeps the defaults: empty counts mean 1, only true means once per order", async () => {
    const calls = withDatabase([{ data: [{ id: "rule" }], error: null }]);
    const result = await save({
      device_id: DEVICE,
      accessory_bin_id: ACCESSORY,
      quantity: "",
      per_order: "yes",
    });
    expect(result.json).toEqual({ ok: true, updated: true });
    expect(calls[1].payload).toMatchObject({ quantity: 1, per_devices: 1, per_order: false });
  });

  it("accepts a rule without per_order, as API callers send it", async () => {
    const calls = withDatabase([{ data: [], error: null }]);
    const result = await save({
      device_id: DEVICE,
      accessory_bin_id: ACCESSORY,
      quantity: 1,
      per_devices: 1,
    });
    expect(result).toEqual({ status: 200, json: { ok: true, updated: false } });
    expect(calls[1].payload).toMatchObject({ per_order: false });
  });

  it("refuses missing ids and impossible counts without touching the database", async () => {
    const calls = withDatabase();
    for (const body of [
      { accessory_bin_id: ACCESSORY },
      { device_id: DEVICE, accessory_bin_id: ACCESSORY, quantity: "abc" },
      { device_id: DEVICE, accessory_bin_id: ACCESSORY, quantity: -1 },
      { device_id: DEVICE, accessory_bin_id: ACCESSORY, per_devices: 1.5 },
    ]) {
      const result = await save(body);
      expect(result.status).toBe(400);
      expect(result.json.error).toMatch(/^Invalid request: /);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("POST /api/bins/templates/delete", () => {
  it("deletes the rule, and refuses a malformed id", async () => {
    const { POST } = await import("../../app/api/bins/templates/delete/route");
    const calls = withDatabase();
    const ok = await POST(
      signedRequest("/api/bins/templates/delete", { method: "POST", body: { id: DEVICE } })
    );
    expect(await json(ok)).toEqual({ status: 200, json: { ok: true } });
    expect(calls[0]).toMatchObject({ table: "device_accessory_templates", op: "delete" });

    const bad = await POST(
      signedRequest("/api/bins/templates/delete", { method: "POST", body: { id: "1" } })
    );
    expect(bad.status).toBe(400);
  });
});

describe("/api/bins/inbound-accessories", () => {
  const route = () => import("../../app/api/bins/inbound-accessories/route");

  it("lists the accessories included with a device", async () => {
    withDatabase([
      {
        data: [
          {
            id: "row",
            accessory_bin_id: ACCESSORY,
            quantity: "2",
            accessory_bins: { name: "Cable", active: true },
          },
        ],
        error: null,
      },
    ]);
    const { GET } = await route();
    expect(
      await json(await GET(signedRequest(`/api/bins/inbound-accessories?device_id=${DEVICE}`)))
    ).toEqual({
      status: 200,
      json: {
        ok: true,
        rows: [{ id: "row", accessory_bin_id: ACCESSORY, accessory: "Cable", active: true, quantity: 2 }],
      },
    });
  });

  it("keeps the screen's messages for invalid input", async () => {
    const calls = withDatabase();
    const { GET, POST, DELETE } = await route();
    expect(await json(await GET(signedRequest("/api/bins/inbound-accessories?device_id=x")))).toEqual({
      status: 400,
      json: { ok: false, error: "Choose a device bin" },
    });
    const post = await POST(
      signedRequest("/api/bins/inbound-accessories", {
        method: "POST",
        body: { device_id: DEVICE, accessory_bin_id: ACCESSORY, quantity: 0 },
      })
    );
    expect((await json(post)).json.error).toMatch(/^Choose an accessory and a quantity from 1 to /);
    const remove = await DELETE(
      signedRequest("/api/bins/inbound-accessories", { method: "DELETE", body: {} })
    );
    expect(await json(remove)).toEqual({
      status: 400,
      json: { ok: false, error: "Invalid included accessory" },
    });
    expect(calls).toHaveLength(0);
  });

  it("saves and deletes an included accessory", async () => {
    const calls = withDatabase();
    const { POST, DELETE } = await route();
    const saved = await POST(
      signedRequest("/api/bins/inbound-accessories", {
        method: "POST",
        body: { device_id: DEVICE, accessory_bin_id: ACCESSORY, quantity: "3" },
      })
    );
    expect(saved.status).toBe(200);
    expect(calls[0]).toMatchObject({
      op: "upsert",
      payload: { device_id: DEVICE, accessory_bin_id: ACCESSORY, quantity: 3 },
    });
    const deleted = await DELETE(
      signedRequest("/api/bins/inbound-accessories", { method: "DELETE", body: { id: ACCESSORY } })
    );
    expect(deleted.status).toBe(200);
    expect(calls[1]).toMatchObject({ op: "delete", filters: [["eq", "id", ACCESSORY]] });
  });
});

describe("POST /api/bins/update-min-stock", () => {
  async function update(body: unknown) {
    const { POST } = await import("../../app/api/bins/update-min-stock/route");
    return json(await POST(signedRequest("/api/bins/update-min-stock", { method: "POST", body })));
  }

  it("updates the minimum stock", async () => {
    const calls = withDatabase([{ data: { id: DEVICE, min_stock: 12 }, error: null }]);
    expect(await update({ device_id: DEVICE, min_stock: "12" })).toEqual({
      status: 200,
      json: { ok: true, row: { id: DEVICE, min_stock: 12 } },
    });
    expect(calls[0]).toMatchObject({ op: "update", payload: { min_stock: 12 } });
  });

  it("keeps its messages for bad input and a missing bin", async () => {
    withDatabase([{ data: null, error: null }]);
    expect(await update("{oops")).toEqual({
      status: 400,
      json: { ok: false, error: "A valid JSON body is required" },
    });
    expect((await update({ device_id: DEVICE, min_stock: -1 })).json.error).toMatch(
      /^Minimum stock must be a whole number/
    );
    expect(await update({ device_id: DEVICE, min_stock: 1 })).toEqual({
      status: 404,
      json: { ok: false, error: "Device bin not found" },
    });
  });
});

describe("POST /api/bins/dispatch-details", () => {
  async function details(body: unknown) {
    const { POST } = await import("../../app/api/bins/dispatch-details/route");
    return json(await POST(signedRequest("/api/bins/dispatch-details", { method: "POST", body })));
  }

  it("saves the dimensions of an existing device bin", async () => {
    loadInventory.mockResolvedValue({
      available: true,
      items: [{ kind: "device", id: DEVICE, kinesisNames: [] }],
    });
    const calls = withDatabase();
    const result = await details({ id: DEVICE, lengthCm: "10", widthCm: "5", heightCm: "2" });
    expect(result).toEqual({ status: 200, json: { ok: true } });
    expect(calls[0]).toMatchObject({
      table: "bins",
      op: "update",
      payload: { length_cm: 10, width_cm: 5, height_cm: 2 },
    });
  });

  it("refuses a bad device, a broken body and an oversized body", async () => {
    const calls = withDatabase();
    expect(await details({ id: "x" })).toEqual({
      status: 400,
      json: { ok: false, error: "A valid device bin is required" },
    });
    expect(await details("{")).toEqual({
      status: 400,
      json: { ok: false, error: "Invalid device bin request" },
    });
    expect((await details({ id: DEVICE, pad: "x".repeat(9 * 1024) })).status).toBe(413);
    expect(calls).toHaveLength(0);
    expect(loadInventory).not.toHaveBeenCalled();
  });
});
