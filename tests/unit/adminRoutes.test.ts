import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "./support/signed-request";

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));

const USER = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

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

describe("Admin routes", () => {
  it("are closed to an operator, whatever the request", async () => {
    const users = await import("../../app/api/admin/users/route");
    const connections = await import("../../app/api/admin/connections/route");
    for (const response of [
      await users.GET(signedRequest("/api/admin/users")),
      await users.PUT(signedRequest("/api/admin/users", { method: "PUT", body: {} })),
      await users.POST(signedRequest("/api/admin/users", { method: "POST", body: {} })),
      await connections.GET(signedRequest("/api/admin/connections")),
    ]) {
      expect(await json(response)).toEqual({
        status: 403,
        json: { ok: false, error: "Insufficient permissions" },
      });
    }
    expect(serviceClient).not.toHaveBeenCalled();
  });

  it("keep their 400 messages", async () => {
    const users = await import("../../app/api/admin/users/route");
    const connections = await import("../../app/api/admin/connections/route");
    expect(
      await json(await users.PUT(signedRequest("/api/admin/users", { method: "PUT", role: "admin", body: { user_id: "x" } })))
    ).toEqual({ status: 400, json: { ok: false, error: "Invalid role or permissions" } });
    expect(
      await json(await users.POST(signedRequest("/api/admin/users", { method: "POST", role: "admin", body: { email: "nope" } })))
    ).toEqual({ status: 400, json: { ok: false, error: "A valid email, role and permissions are required" } });
    expect(
      await json(await connections.GET(signedRequest("/api/admin/connections?days=12", { role: "admin" })))
    ).toEqual({ status: 400, json: { ok: false, error: "Invalid connection log filters" } });
    expect(serviceClient).not.toHaveBeenCalled();
  });

  it("never removes the last administrator", async () => {
    serviceClient.mockReturnValue({
      rpc: async () => ({ data: null, error: { message: "The last administrator cannot be removed" } }),
    });
    const { PUT } = await import("../../app/api/admin/users/route");
    expect(
      await json(
        await PUT(
          signedRequest("/api/admin/users", {
            method: "PUT",
            role: "admin",
            body: { user_id: USER, role: "operator", permissions: {} },
          })
        )
      )
    ).toEqual({ status: 409, json: { ok: false, error: "The last administrator cannot be removed" } });
  });

  describe("invitation whose access cannot be saved", () => {
    // Invitation sent, save_user_access fails; user_roles is read before deleting.
    function inviteClient(options: {
      user?: Record<string, unknown>;
      roles?: unknown[];
      deleteError?: { message: string } | null;
    } = {}) {
      const deleted: string[] = [];
      const roleQuery: Record<string, unknown> = {};
      for (const method of ["select", "eq"]) roleQuery[method] = () => roleQuery;
      roleQuery.limit = async () => ({ data: options.roles ?? [], error: null });
      serviceClient.mockReturnValue({
        auth: {
          admin: {
            inviteUserByEmail: async () => ({
              data: { user: { id: USER, email_confirmed_at: null, last_sign_in_at: null, ...options.user } },
              error: null,
            }),
            deleteUser: async (id: string) => {
              deleted.push(id);
              return { data: null, error: options.deleteError ?? null };
            },
          },
        },
        rpc: async () => ({ data: null, error: { message: "database unavailable" } }),
        from: () => roleQuery,
      });
      return deleted;
    }

    async function invite() {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { POST } = await import("../../app/api/admin/users/route");
      return json(
        await POST(
          signedRequest("/api/admin/users", {
            method: "POST",
            role: "admin",
            body: { email: "new.person@stockpro.test", role: "operator", permissions: {} },
          })
        )
      );
    }

    const KEPT = { status: 500, json: { ok: false, error: "User invited but access could not be saved" } };

    it("cancels a new invitation", async () => {
      const deleted = inviteClient();
      expect(await invite()).toEqual({
        status: 500,
        json: { ok: false, error: "Access could not be saved, so the invitation was cancelled. Please try again." },
      });
      expect(deleted).toEqual([USER]);
    });

    it("keeps a pending invitation that already has its access", async () => {
      const deleted = inviteClient({ roles: [{ user_id: USER }] });
      expect(await invite()).toEqual(KEPT);
      expect(deleted).toEqual([]);
    });

    it("keeps an account that was already used", async () => {
      const deleted = inviteClient({ user: { last_sign_in_at: "2026-12-01T08:00:00Z" } });
      expect(await invite()).toEqual(KEPT);
      expect(deleted).toEqual([]);
    });

    it("says the person stays invited when the cancellation fails too", async () => {
      const deleted = inviteClient({ deleteError: { message: "unavailable" } });
      expect(await invite()).toEqual(KEPT);
      expect(deleted).toEqual([USER]);
    });
  });

  it("reads the connection log with the default filters when they are empty", async () => {
    const filters: unknown[][] = [];
    const query: Record<string, unknown> = {};
    for (const method of ["select", "gte", "order", "eq", "ilike", "range"]) {
      query[method] = (...args: unknown[]) => {
        filters.push([method, ...args]);
        return query;
      };
    }
    query.then = (resolve: (value: unknown) => unknown) =>
      Promise.resolve({ data: [], count: 0, error: null }).then(resolve);
    serviceClient.mockReturnValue({ from: () => query });
    const { GET } = await import("../../app/api/admin/connections/route");
    const result = await json(
      await GET(signedRequest("/api/admin/connections?page=&days=&status=&search=", { role: "admin" }))
    );
    expect(result).toMatchObject({ status: 200, json: { ok: true, page: 1, total: 0 } });
    // Only the three summary counts filter; the event list itself does not ("all").
    expect(filters.filter(([method]) => method === "eq")).toEqual([
      ["eq", "successful", true],
      ["eq", "successful", false],
      ["eq", "takeover", true],
    ]);
    expect(filters.find(([method]) => method === "range")).toEqual(["range", 0, 49]);
  });
});
