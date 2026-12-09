import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signedRequest, TEST_SERVICE_ROLE_KEY, TEST_USER_ID } from "./support/signed-request";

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

const BIN = "6f9619ff-8b86-4d11-b42d-00c04fc964ff";

beforeEach(() => {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", TEST_SERVICE_ROLE_KEY);
  acquire.mockResolvedValue({ ok: true, leaseId: "lease" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const mock of [serviceClient, acquire, release]) mock.mockReset();
});

async function json(response: Response) {
  return { status: response.status, json: await response.json() };
}

describe("POST /api/transfer/preview", () => {
  it("refuses a bad selection before taking the transfer quota", async () => {
    const { POST } = await import("../../app/api/transfer/preview/route");
    expect(
      await json(
        await POST(signedRequest("/api/transfer/preview", { method: "POST", body: { box_codes: [] } }))
      )
    ).toEqual({ status: 400, json: { ok: false, error: "Select between 1 and 100 valid boxes." } });
    expect(acquire).not.toHaveBeenCalled();
    expect(serviceClient).not.toHaveBeenCalled();
  });

  it("previews each box once under the quota", async () => {
    const rpc = vi.fn(async () => ({ data: [], error: null }));
    serviceClient.mockReturnValue({ rpc });
    const { POST } = await import("../../app/api/transfer/preview/route");
    const response = await POST(
      signedRequest("/api/transfer/preview", {
        method: "POST",
        body: { box_codes: ["B-1", "B-1", "B-2"], source_bin_id: BIN, target_floor: "6" },
      })
    );
    expect(response.status).toBeLessThan(500);
    expect(rpc).toHaveBeenCalledWith(
      "preview_box_transfer",
      expect.objectContaining({ p_box_codes: ["B-1", "B-2"] })
    );
    expect(acquire).toHaveBeenCalledWith(expect.any(Request), "transferPreview", { principal: TEST_USER_ID });
    expect(release).toHaveBeenCalledWith("lease");
  });
});

describe("Supply and transfer commands", () => {
  it("keep their 400 messages and never touch the database", async () => {
    const cases: Array<[() => Promise<object>, string, string, string]> = [
      [() => import("../../app/api/supply/create/route"), "POST", "/api/supply/create", "Invalid supply order"],
      [() => import("../../app/api/supply/update/route"), "PUT", "/api/supply/update", "Invalid supply update"],
      [() => import("../../app/api/supply/delete/route"), "DELETE", "/api/supply/delete", "Invalid supply deletion"],
      [() => import("../../app/api/transfer/confirm/route"), "POST", "/api/transfer/confirm", "Invalid transfer confirmation"],
    ];
    for (const [load, method, path, message] of cases) {
      const handler = (await load()) as Record<string, (req: Request) => Promise<Response>>;
      expect(await json(await handler[method](signedRequest(path, { method, body: {} })))).toEqual({
        status: 400,
        json: { ok: false, error: message },
      });
    }
    expect(serviceClient).not.toHaveBeenCalled();
  });

  it("asks for the order of a history and closes Supply to a viewer", async () => {
    const { GET } = await import("../../app/api/supply/history/route");
    expect(await json(await GET(signedRequest("/api/supply/history?id=%20")))).toEqual({
      status: 400,
      json: { ok: false, error: "Missing supply id" },
    });
    expect((await GET(signedRequest("/api/supply/history?id=1", { role: "viewer" }))).status).toBe(403);
  });
});
