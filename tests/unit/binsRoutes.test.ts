import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { permissionsForApi } from "../../lib/access-control";
import { capabilityForApiRequest } from "../../lib/security/capabilities";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "./support/signed-request";

type Filters = Record<string, unknown>;
type Call = { table: string; op: string; filters: Filters; payload?: unknown };

type FakeDatabase = {
  existingNames?: string[];
  insertError?: { code: string; message: string } | null;
  bin?: { id: string; name: string } | null;
  inStock?: number;
  items?: number;
  movements?: number;
  returns?: number;
  deleteError?: { code: string; message: string } | null;
};

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));

// Minimal PostgREST stand-in: records each query and answers from `db`.
function fakeSupabase(db: FakeDatabase) {
  const calls: Call[] = [];

  function answer(call: Call) {
    const { table, op, filters } = call;
    if (table === "bins" && op === "insert") return { error: db.insertError ?? null };
    if (table === "bins" && op === "delete") return { error: db.deleteError ?? null };
    if (table === "bins" && "ilike" in filters) {
      return { data: (db.existingNames ?? []).map((name) => ({ name })), error: null };
    }
    if (table === "bins") return { data: db.bin ?? null, error: null };
    if (table === "items") {
      return { count: filters.status === "IN" ? db.inStock ?? 0 : db.items ?? 0, error: null };
    }
    if (table === "movements") return { count: db.movements ?? 0, error: null };
    if (table === "return_records") return { count: db.returns ?? 0, error: null };
    throw new Error(`Unexpected query on ${table}`);
  }

  function builder(table: string) {
    const call: Call = { table, op: "select", filters: {} };
    calls.push(call);
    const query = {
      select: () => query,
      insert: (payload: unknown) => {
        call.op = "insert";
        call.payload = payload;
        return query;
      },
      delete: () => {
        call.op = "delete";
        return query;
      },
      eq: (column: string, value: unknown) => {
        call.filters[column] = value;
        return query;
      },
      ilike: (column: string, value: unknown) => {
        call.filters.ilike = { column, value };
        return query;
      },
      limit: () => query,
      maybeSingle: () => query,
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve()
          .then(() => answer(call))
          .then(resolve, reject),
    };
    return query;
  }

  return { client: { from: builder }, calls };
}

function withDatabase(db: FakeDatabase) {
  const fake = fakeSupabase(db);
  serviceClient.mockReturnValue(fake.client);
  return fake.calls;
}

function post(path: string, body: unknown) {
  return signedRequest(path, { method: "POST", body: body ?? "null" });
}

const BIN_ID = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
});

afterEach(() => {
  vi.unstubAllEnvs();
  serviceClient.mockReset();
  vi.restoreAllMocks();
});

describe("POST /api/bins/create", () => {
  async function create(body: unknown) {
    const { POST } = await import("../../app/api/bins/create/route");
    const response = await POST(post("/api/bins/create", body));
    return { status: response.status, json: await response.json() };
  }

  it("creates a trimmed device bin name", async () => {
    const calls = withDatabase({});
    const result = await create({ name: "  FMB140  " });
    expect(result).toEqual({ status: 200, json: { ok: true } });
    expect(calls.find((call) => call.op === "insert")?.payload).toEqual({ name: "FMB140" });
  });

  it("refuses an empty or missing name", async () => {
    const calls = withDatabase({});
    for (const body of [{ name: "   " }, {}, null, "not json"]) {
      const result = await create(body);
      expect(result.status).toBe(400);
      expect(result.json.error).toBe("Device bin name is required");
    }
    expect(calls).toHaveLength(0);
  });

  it("refuses a name longer than 120 characters", async () => {
    withDatabase({});
    const result = await create({ name: "X".repeat(121) });
    expect(result.status).toBe(400);
    expect(result.json.error).toBe("Device bin name must be at most 120 characters");
    expect((await create({ name: "X".repeat(120) })).status).toBe(200);
  });

  it("refuses a duplicate name whatever its case, without inserting", async () => {
    const calls = withDatabase({ existingNames: ["FMB140"] });
    const result = await create({ name: "fmb140" });
    expect(result.status).toBe(409);
    expect(result.json.error).toBe("A device bin named FMB140 already exists");
    expect(calls.some((call) => call.op === "insert")).toBe(false);
  });

  it("matches the typed name literally, not as a pattern", async () => {
    const calls = withDatabase({});
    await create({ name: "FMC_100%" });
    expect(calls[0].filters.ilike).toEqual({ column: "name", value: "FMC\\_100\\%" });
  });

  it("turns a unique violation into the same clear message", async () => {
    withDatabase({ insertError: { code: "23505", message: "duplicate key value" } });
    const result = await create({ name: "FMB140" });
    expect(result.status).toBe(409);
    expect(result.json.error).toBe("A device bin named FMB140 already exists");
  });

  it("never shows a raw database error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase({ insertError: { code: "42501", message: "permission denied for table bins" } });
    const result = await create({ name: "FMB140" });
    expect(result.status).toBe(500);
    expect(result.json.error).toBe("The device bin could not be created");
  });
});

describe("POST /api/bins/delete", () => {
  async function remove(body: unknown) {
    const { POST } = await import("../../app/api/bins/delete/route");
    const response = await POST(post("/api/bins/delete", body));
    return { status: response.status, json: await response.json() };
  }

  const bin = { id: BIN_ID, name: "FMB140" };

  it("deletes a device bin that never held stock", async () => {
    const calls = withDatabase({ bin });
    const result = await remove({ id: BIN_ID });
    expect(result).toEqual({ status: 200, json: { ok: true } });
    const deletion = calls.find((call) => call.op === "delete");
    expect(deletion).toMatchObject({ table: "bins", filters: { id: BIN_ID } });
  });

  it("refuses an invalid id", async () => {
    const calls = withDatabase({ bin });
    for (const body of [{ id: "1" }, {}, null]) {
      const result = await remove(body);
      expect(result.status).toBe(400);
      expect(result.json.error).toBe("A valid device bin is required");
    }
    expect(calls).toHaveLength(0);
  });

  it("answers 404 for a bin that no longer exists", async () => {
    const calls = withDatabase({ bin: null });
    const result = await remove({ id: BIN_ID });
    expect(result.status).toBe(404);
    expect(result.json.error).toBe("This device bin no longer exists");
    expect(calls.some((call) => call.op === "delete")).toBe(false);
  });

  it("refuses a bin that still has IMEIs in stock", async () => {
    const calls = withDatabase({ bin, inStock: 12, items: 15, movements: 20 });
    const result = await remove({ id: BIN_ID });
    expect(result.status).toBe(409);
    expect(result.json.error).toBe("FMB140 still has 12 IMEIs in stock and cannot be deleted");
    expect(calls.some((call) => call.op === "delete")).toBe(false);

    withDatabase({ bin, inStock: 1, items: 1 });
    expect((await remove({ id: BIN_ID })).json.error).toBe(
      "FMB140 still has 1 IMEI in stock and cannot be deleted"
    );
  });

  it("refuses a bin with shipped IMEIs, movements or returns", async () => {
    for (const history of [{ items: 3 }, { movements: 1 }, { returns: 2 }]) {
      const calls = withDatabase({ bin, ...history });
      const result = await remove({ id: BIN_ID });
      expect(result.status).toBe(409);
      expect(result.json.error).toBe("FMB140 has stock history and cannot be deleted");
      expect(calls.some((call) => call.op === "delete")).toBe(false);
    }
  });

  it("refuses with the same message when history appears during the delete", async () => {
    withDatabase({
      bin,
      deleteError: { code: "23503", message: "violates foreign key constraint movements_bin_id_fkey" },
    });
    const result = await remove({ id: BIN_ID });
    expect(result.status).toBe(409);
    expect(result.json.error).toBe("FMB140 has stock history and cannot be deleted");
  });

  it("never shows a raw database error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    withDatabase({ bin, deleteError: { code: "XX000", message: "internal error" } });
    const result = await remove({ id: BIN_ID });
    expect(result.status).toBe(500);
    expect(result.json.error).toBe("The device bin could not be deleted");
  });
});

describe("device bin write access", () => {
  it("requires can_bins on every device bin write route", () => {
    for (const route of [
      "/api/bins/create",
      "/api/bins/delete",
      "/api/bins/dispatch-details",
      "/api/bins/update-min-stock",
    ]) {
      expect(capabilityForApiRequest(route, "POST")).toBe("bins.manage");
      expect(permissionsForApi(route, "POST")).toEqual(["can_bins"]);
    }
  });

  it("no longer writes device bins from the browser", () => {
    const page = readFileSync(join(process.cwd(), "app/(app)/bins/page.tsx"), "utf8");
    expect(page).not.toMatch(/from\("bins"\)\s*\.(insert|update|upsert|delete)\(/);
    expect(page).toContain('apiFetch("/api/bins/create"');
    expect(page).toContain('apiFetch("/api/bins/delete"');
  });
});

describe("bins RLS migration", () => {
  const migration = readFileSync(
    join(process.cwd(), "supabase/migrations/20261207120000_bins_writes_server_only.sql"),
    "utf8"
  )
    .toLowerCase()
    .replace(/--.*$/gm, "")
    .replace(/\s+/g, " ");

  it("runs in one transaction", () => {
    expect(migration.trim().startsWith("begin;")).toBe(true);
    expect(migration.trim().endsWith("commit;")).toBe(true);
  });

  it("removes every policy that let a browser session write bins", () => {
    expect(migration).toContain("drop policy if exists bins_permission_write on public.bins;");
    expect(migration).toContain("drop policy if exists bins_authenticated_all on public.bins;");
    expect(migration).not.toMatch(/create policy bins_(permission_write|authenticated_all)/);
    expect(migration).not.toMatch(/for (all|insert|update|delete) to authenticated/);
  });

  it("keeps reading for StockPro users only", () => {
    expect(migration).toContain(
      "create policy bins_authenticated_read on public.bins for select to authenticated using (private.has_app_role((select auth.uid())));"
    );
  });

  it("revokes browser writes and keeps read access", () => {
    expect(migration).toContain("revoke all privileges on table public.bins from public, anon;");
    expect(migration).toContain(
      "revoke insert, update, delete, truncate, references, trigger on table public.bins from authenticated;"
    );
    expect(migration).toContain("grant select on table public.bins to authenticated;");
    expect(migration).not.toMatch(/grant [^;]*(insert|update|delete|all)[^;]*public\.bins /);
  });
});
