import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EMPTY_PERMISSIONS } from "../../lib/access-control";
import { readSignedIdentity } from "../../lib/api/identity-signature";
import {
  signedRequest,
  TEST_SERVICE_ROLE_KEY,
  TEST_USER_ID,
} from "./support/signed-request";

const { serviceClient, acquire, release } = vi.hoisted(() => ({
  serviceClient: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));
vi.mock("../../lib/auth", () => ({ supabaseService: serviceClient }));
vi.mock("../../lib/security/workload-budget", async (original) => ({
  ...(await original<typeof import("../../lib/security/workload-budget")>()),
  acquireWorkloadLease: acquire,
  releaseWorkloadLease: release,
}));

const { apiRoute } = await import("../../lib/api/route");

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
  serviceClient.mockReturnValue({ fake: "db" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  serviceClient.mockReset();
  acquire.mockReset();
  release.mockReset();
});

async function result(response: Response) {
  return { status: response.status, json: await response.json() };
}

describe("signed API identity", () => {
  it("accepts the headers the proxy signed for this request", () => {
    const check = readSignedIdentity(
      signedRequest("/api/bins/create", { method: "POST" })
    );
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(check.identity.userId).toBe(TEST_USER_ID);
    expect(check.identity.access.role).toBe("operator");
    expect(check.identity.access.permissions.can_bins).toBe(true);
    expect(check.identity.access.permissions.can_admin).toBe(false);
  });

  it("refuses identity headers sent without a valid signature", () => {
    const forged = signedRequest("/api/bins/create", { method: "POST" });
    const headers = new Headers(forged.headers);
    headers.set("x-stockpro-user-role", "admin");
    expect(
      readSignedIdentity(new Request(forged.url, { method: "POST", headers }))
    ).toEqual({ ok: false, reason: "unsigned" });

    const unsigned = new Request("https://stockpro.test/api/bins/create", {
      method: "POST",
      headers: {
        "x-stockpro-user-id": TEST_USER_ID,
        "x-stockpro-user-email": "operator@stockpro.test",
        "x-stockpro-user-role": "admin",
      },
    });
    expect(readSignedIdentity(unsigned)).toEqual({ ok: false, reason: "unsigned" });
  });

  it("refuses a signature made for another path, method or key", () => {
    const signed = signedRequest("/api/bins/list", { method: "GET" });
    const otherPath = new Request("https://stockpro.test/api/bins/delete", {
      method: "GET",
      headers: signed.headers,
    });
    expect(readSignedIdentity(otherPath).ok).toBe(false);

    const otherMethod = new Request(signed.url, {
      method: "DELETE",
      headers: signed.headers,
    });
    expect(readSignedIdentity(otherMethod).ok).toBe(false);

    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "another-environment");
    expect(readSignedIdentity(signed).ok).toBe(false);
  });

  it("refuses an old signature", () => {
    const old = signedRequest("/api/bins/list", {
      issuedAt: Date.now() - 3 * 60 * 1000,
    });
    expect(readSignedIdentity(old).ok).toBe(false);
  });

  it("cannot verify anything without the service-role key", () => {
    const signed = signedRequest("/api/bins/list");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect(readSignedIdentity(signed)).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe("apiRoute", () => {
  const schema = z.object({ id: z.string().uuid(), active: z.boolean() });
  const ID = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

  function route(handler = vi.fn(async () => ({ ok: true }))) {
    return {
      handler,
      POST: apiRoute(
        { access: ["can_bins"], body: schema, failure: "Toggle failed" },
        handler
      ),
    };
  }

  it("runs the handler with the identity, the database and the parsed body", async () => {
    const { POST, handler } = route();
    const response = await POST(
      signedRequest("/api/x", { method: "POST", body: { id: ID, active: false, extra: 1 } })
    );
    expect(await result(response)).toEqual({ status: 200, json: { ok: true } });
    expect(handler).toHaveBeenCalledTimes(1);
    const [context] = handler.mock.calls[0] as unknown as [
      { body: unknown; db: unknown; identity: { userId: string } },
    ];
    expect(context.body).toEqual({ id: ID, active: false });
    expect(context.db).toEqual({ fake: "db" });
    expect(context.identity.userId).toBe(TEST_USER_ID);
  });

  it("answers 401 without a signed identity", async () => {
    const { POST, handler } = route();
    const response = await POST(
      new Request("https://stockpro.test/api/x", {
        method: "POST",
        headers: { "x-stockpro-user-id": TEST_USER_ID, "x-stockpro-user-email": "a@b.test" },
        body: JSON.stringify({ id: ID, active: true }),
      })
    );
    expect(await result(response)).toEqual({
      status: 401,
      json: { ok: false, error: "Authentication required" },
    });
    expect(handler).not.toHaveBeenCalled();
  });

  it("answers 403 without the required permission, like the proxy", async () => {
    const { POST, handler } = route();
    const viewer = await POST(
      signedRequest("/api/x", { method: "POST", role: "viewer", body: { id: ID, active: true } })
    );
    expect(await result(viewer)).toEqual({
      status: 403,
      json: { ok: false, error: "Insufficient permissions" },
    });

    const noRole = await POST(
      signedRequest("/api/x", {
        method: "POST",
        access: { role: null, permissions: { ...EMPTY_PERMISSIONS, can_bins: true } },
        body: { id: ID, active: true },
      })
    );
    // A stored permission without a role still opens the route, as in the proxy.
    expect(noRole.status).toBe(200);

    const nothing = await POST(
      signedRequest("/api/x", {
        method: "POST",
        access: { role: null, permissions: { ...EMPTY_PERMISSIONS } },
        body: { id: ID, active: true },
      })
    );
    expect(await result(nothing)).toEqual({
      status: 403,
      json: { ok: false, error: "No role assigned" },
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("lets an administrator through every route", async () => {
    const { POST } = route();
    const response = await POST(
      signedRequest("/api/x", { method: "POST", role: "admin", body: { id: ID, active: true } })
    );
    expect(response.status).toBe(200);
  });

  it("refuses invalid input with 400 and a clear message", async () => {
    const { POST, handler } = route();
    const cases: Array<[unknown, RegExp]> = [
      [{ id: "1", active: true }, /^Invalid request: id: /],
      [{ id: ID, active: "yes" }, /^Invalid request: active: /],
      [{}, /^Invalid request: id: /],
      ["not json", /^Invalid request: the body is not valid JSON$/],
    ];
    for (const [body, message] of cases) {
      const response = await POST(signedRequest("/api/x", { method: "POST", body }));
      const { status, json } = await result(response);
      expect(status).toBe(400);
      expect(json.ok).toBe(false);
      expect(json.error).toMatch(message);
    }
    const empty = await POST(signedRequest("/api/x", { method: "POST" }));
    expect(empty.status).toBe(400);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses a body above the size limit with 413", async () => {
    const { POST, handler } = route();
    const response = await POST(
      signedRequest("/api/x", {
        method: "POST",
        body: { id: ID, active: true, padding: "x".repeat(70 * 1024) },
      })
    );
    expect(await result(response)).toEqual({
      status: 413,
      json: { ok: false, error: "Request payload is too large" },
    });
    expect(handler).not.toHaveBeenCalled();

    const small = apiRoute(
      { access: ["can_bins"], body: schema, maxBytes: 16, failure: "Toggle failed" },
      handler
    );
    const refused = await small(
      signedRequest("/api/x", { method: "POST", body: { id: ID, active: true } })
    );
    expect(refused.status).toBe(413);
  });

  it("validates the query string and ignores unknown parameters", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const GET = apiRoute(
      {
        access: ["can_bins"],
        query: z.object({ include_hidden: z.string().optional() }),
        failure: "Load failed",
      },
      handler
    );
    const response = await GET(signedRequest("/api/x?include_hidden=1&t=123"));
    expect(response.status).toBe(200);
    expect(handler.mock.calls[0]).toEqual([
      expect.objectContaining({ query: { include_hidden: "1" } }),
    ]);
  });

  it("hides unexpected errors behind the route's neutral message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { POST } = route(
      vi.fn(async () => {
        throw { message: 'relation "accessory_bins" violates constraint', code: "23514" };
      })
    );
    const response = await POST(
      signedRequest("/api/x", { method: "POST", body: { id: ID, active: true } })
    );
    expect(await result(response)).toEqual({
      status: 500,
      json: { ok: false, error: "Toggle failed" },
    });
    expect(log).toHaveBeenCalled();
  });

  it("answers the route's input errors with 400 and size errors with their 413 message", async () => {
    class UnreadableWorkbook extends Error {}
    const { PayloadTooLargeError } = await import("../../lib/security/request-budget");
    const POST = apiRoute(
      { access: ["can_bins"], inputErrors: [UnreadableWorkbook], failure: "Upload failed" },
      vi.fn(async ({ req }: { req: Request }) => {
        if (new URL(req.url).searchParams.has("big")) {
          throw new PayloadTooLargeError("Workbook exceeds the file-size limit");
        }
        throw new UnreadableWorkbook("No file uploaded");
      })
    );
    expect(await result(await POST(signedRequest("/api/x", { method: "POST" })))).toEqual({
      status: 400,
      json: { ok: false, error: "No file uploaded" },
    });
    expect(await result(await POST(signedRequest("/api/x?big=1", { method: "POST" })))).toEqual({
      status: 413,
      json: { ok: false, error: "Workbook exceeds the file-size limit" },
    });
  });

  it("passes a Response from the handler through unchanged", async () => {
    const { POST } = route(
      vi.fn(async () => Response.json({ ok: false, error: "Gone" }, { status: 409 }))
    );
    const response = await POST(
      signedRequest("/api/x", { method: "POST", body: { id: ID, active: true } })
    );
    expect(await result(response)).toEqual({ status: 409, json: { ok: false, error: "Gone" } });
  });

  it("takes and always releases the workload lease", async () => {
    acquire.mockResolvedValue({ ok: true, leaseId: "lease-1" });
    const handler = vi.fn(async () => {
      throw new Error("boom");
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const POST = apiRoute(
      { access: ["can_bins"], workload: "transferPreview", failure: "Busy" },
      handler
    );
    const response = await POST(signedRequest("/api/x", { method: "POST" }));
    expect(response.status).toBe(500);
    expect(acquire).toHaveBeenCalledWith(expect.any(Request), "transferPreview", {
      principal: TEST_USER_ID,
    });
    expect(release).toHaveBeenCalledWith("lease-1");
  });

  it("answers the workload rejection without running the handler", async () => {
    acquire.mockResolvedValue({
      ok: false,
      status: 429,
      reason: "rate_limited",
      retryAfterSeconds: 7,
    });
    const handler = vi.fn(async () => ({ ok: true }));
    const POST = apiRoute(
      { access: ["can_bins"], workload: "transferPreview", failure: "Busy" },
      handler
    );
    const response = await POST(signedRequest("/api/x", { method: "POST" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("7");
    expect(handler).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it("checks CRON_SECRET for scheduled jobs, without a signed identity", async () => {
    vi.stubEnv("CRON_SECRET", "cron-test-secret");
    const handler = vi.fn(async ({ identity }: { identity: unknown }) => ({ ok: true, identity }));
    const GET = apiRoute({ access: "cron", failure: "Job failed" }, handler);
    const call = (authorization?: string) =>
      GET(
        new Request("https://stockpro.test/api/cron/x", {
          headers: authorization ? { authorization } : {},
        })
      );
    expect(await result(await call())).toEqual({
      status: 401,
      json: { ok: false, error: "Unauthorized" },
    });
    expect((await call("Bearer wrong")).status).toBe(401);
    // Signed user headers do not open a scheduled job either.
    expect((await GET(signedRequest("/api/cron/x", { role: "admin" }))).status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
    expect(await result(await call("Bearer cron-test-secret"))).toEqual({
      status: 200,
      json: { ok: true, identity: null },
    });
    vi.stubEnv("CRON_SECRET", "");
    expect((await call("Bearer ")).status).toBe(401);
  });

  it("lets public routes check credentials themselves, with bounded input", async () => {
    const handler = vi.fn(async () => ({ ok: true }));
    const POST = apiRoute(
      { access: "public", body: z.object({ email: z.string() }), maxBytes: 64, failure: "Sign-in failed" },
      handler
    );
    const post = (body: string) =>
      POST(new Request("https://stockpro.test/api/auth/x", { method: "POST", body }));
    expect((await post(JSON.stringify({ email: "a@b.test" }))).status).toBe(200);
    expect((await post(JSON.stringify({ email: "x".repeat(100) }))).status).toBe(413);
    expect((await post("{")).status).toBe(400);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("creates the database client only when the handler uses it", async () => {
    const POST = apiRoute({ access: ["can_bins"], failure: "x" }, async () => ({ ok: true }));
    await POST(signedRequest("/api/x", { method: "POST" }));
    expect(serviceClient).not.toHaveBeenCalled();
  });

  it("needs at least one permission", () => {
    expect(() => apiRoute({ access: [], failure: "x" }, async () => ({}))).toThrow();
  });
});
