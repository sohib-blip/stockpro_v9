import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "./support/signed-request";

type Call = { table: string; op: string; payload?: unknown; filters: Array<[string, ...unknown[]]>; columns?: string };
type Answer = { data?: unknown; error?: { code?: string; message: string } | null };

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));

// Minimal PostgREST stand-in: records each query and answers in order.
function withDatabase(answers: Answer[] = [{ data: null, error: null }]) {
  const calls: Call[] = [];
  serviceClient.mockReturnValue({
    from(table: string) {
      const call: Call = { table, op: "select", filters: [] };
      calls.push(call);
      const query = {
        select: (columns: string) => ((call.columns = columns), query),
        update: (payload: unknown) => ((call.op = "update"), (call.payload = payload), query),
        delete: () => ((call.op = "delete"), query),
        eq: (...args: unknown[]) => (call.filters.push(["eq", ...args]), query),
        or: (...args: unknown[]) => (call.filters.push(["or", ...args]), query),
        order: () => query,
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

const ID = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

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

describe("POST /api/accessory-bins/toggle-active", () => {
  async function toggle(body: unknown, role: "operator" | "viewer" = "operator") {
    const { POST } = await import("../../app/api/accessory-bins/toggle-active/route");
    return json(
      await POST(signedRequest("/api/accessory-bins/toggle-active", { method: "POST", body, role }))
    );
  }

  it("shows or hides the accessory", async () => {
    const calls = withDatabase();
    expect(await toggle({ id: ID, active: false })).toEqual({ status: 200, json: { ok: true } });
    expect(calls).toEqual([
      { table: "accessory_bins", op: "update", payload: { active: false }, filters: [["eq", "id", ID]] },
    ]);
  });

  it("refuses a missing id or a non-boolean state without touching the database", async () => {
    const calls = withDatabase();
    for (const body of [{ active: true }, { id: "", active: true }, { id: ID, active: "true" }, {}]) {
      const result = await toggle(body);
      expect(result.status).toBe(400);
      expect(result.json.ok).toBe(false);
      expect(result.json.error).toMatch(/^Invalid request: /);
    }
    expect(calls).toHaveLength(0);
  });

  it("is closed to a viewer", async () => {
    const calls = withDatabase();
    expect((await toggle({ id: ID, active: true }, "viewer")).status).toBe(403);
    expect(calls).toHaveLength(0);
  });

  it("hides the database message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase([{ error: { message: 'column "active" of relation "accessory_bins"' } }]);
    expect(await toggle({ id: ID, active: true })).toEqual({
      status: 500,
      json: { ok: false, error: "Toggle failed" },
    });
  });
});

describe("POST /api/accessory-bins/delete", () => {
  async function remove(body: unknown) {
    const { POST } = await import("../../app/api/accessory-bins/delete/route");
    return json(await POST(signedRequest("/api/accessory-bins/delete", { method: "POST", body })));
  }

  it("deletes the accessory", async () => {
    const calls = withDatabase();
    expect(await remove({ id: ID })).toEqual({ status: 200, json: { ok: true } });
    expect(calls).toEqual([
      { table: "accessory_bins", op: "delete", filters: [["eq", "id", ID]] },
    ]);
  });

  it("refuses a missing or malformed id", async () => {
    const calls = withDatabase();
    for (const body of [{}, { id: "abc" }, "nope"]) {
      expect((await remove(body)).status).toBe(400);
    }
    expect(calls).toHaveLength(0);
  });

  it("hides the database message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase([{ error: { code: "23503", message: "violates foreign key constraint" } }]);
    expect(await remove({ id: ID })).toEqual({
      status: 500,
      json: { ok: false, error: "Delete failed" },
    });
  });
});

describe("GET /api/accessory-bins/list", () => {
  async function list(path: string, role: "operator" | "viewer" = "operator") {
    const { GET } = await import("../../app/api/accessory-bins/list/route");
    return json(await GET(signedRequest(path, { role })));
  }

  const ROWS = [{ id: ID, name: "BUZZER\t4", active: true }];

  it("lists active accessories, packages excluded, for any module that shows them", async () => {
    const calls = withDatabase([{ data: ROWS, error: null }]);
    // A viewer has the Dashboard, which shows accessories.
    expect(await list(`/api/accessory-bins/list?t=${Date.now()}`, "viewer")).toEqual({
      status: 200,
      json: { ok: true, rows: ROWS },
    });
    expect(calls[0].columns).toContain("kinesis_names");
    expect(calls[0].filters).toEqual([
      ["or", "category.is.null,category.neq.Packages"],
      ["eq", "active", true],
    ]);
  });

  it("includes hidden accessories for Inventory Setup", async () => {
    const calls = withDatabase([{ data: ROWS, error: null }]);
    expect((await list("/api/accessory-bins/list?include_hidden=1")).status).toBe(200);
    expect(calls[0].filters).toEqual([["or", "category.is.null,category.neq.Packages"]]);
  });

  it("falls back to the base columns before the dispatch migration", async () => {
    const calls = withDatabase([
      { error: { code: "42703", message: "column accessory_bins.length_cm does not exist" } },
      { data: ROWS, error: null },
    ]);
    expect(await list("/api/accessory-bins/list")).toEqual({
      status: 200,
      json: { ok: true, rows: ROWS },
    });
    expect(calls[1].columns).not.toContain("kinesis_names");
  });

  it("hides the database message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase([{ error: { message: 'relation "accessory_bins" does not exist' } }]);
    expect(await list("/api/accessory-bins/list")).toEqual({
      status: 500,
      json: { ok: false, error: "Accessories could not be loaded" },
    });
  });
});
