import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_PERMISSIONS } from "../../lib/access-control";
import { signedRequest, TEST_SERVICE_ROLE_KEY } from "./support/signed-request";

const { serviceClient } = vi.hoisted(() => ({ serviceClient: vi.fn() }));

vi.mock("@/lib/auth", () => ({ supabaseService: serviceClient }));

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

const labelsOnly = {
  role: "operator" as const,
  permissions: { ...EMPTY_PERMISSIONS, can_labels: true },
};

describe("Inbound commands", () => {
  it("keep their 400 messages and never query the database", async () => {
    const db = { from: vi.fn(), rpc: vi.fn() };
    serviceClient.mockReturnValue(db);
    const confirm = await import("../../app/api/inbound/confirm/route");
    const manualConfirm = await import("../../app/api/inbound/manual-confirm/route");
    const manualPreview = await import("../../app/api/inbound/manual-preview/route");
    const cases: Array<[Promise<Response>, string]> = [
      [confirm.POST(signedRequest("/api/inbound/confirm", { method: "POST", body: {} })), "Invalid inbound confirmation"],
      [manualConfirm.POST(signedRequest("/api/inbound/manual-confirm", { method: "POST", body: {} })), "Invalid input"],
      [manualPreview.POST(signedRequest("/api/inbound/manual-preview", { method: "POST", body: { device: "x" } })), "Missing fields"],
      [manualPreview.POST(signedRequest("/api/inbound/manual-preview", { method: "POST", body: "{" })), "Missing fields"],
    ];
    for (const [response, message] of cases) {
      expect(await json(await response)).toEqual({ status: 400, json: { ok: false, error: message } });
    }
    expect(db.from).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalled();
  });

  it("are closed to a Label Printing user", async () => {
    const confirm = await import("../../app/api/inbound/confirm/route");
    const response = await confirm.POST(
      signedRequest("/api/inbound/confirm", { method: "POST", access: labelsOnly, body: {} })
    );
    expect(response.status).toBe(403);
  });
});

describe("POST /api/labels/generate", () => {
  const generate = async (body: unknown, access = labelsOnly) => {
    const { POST } = await import("../../app/api/labels/generate/route");
    return POST(signedRequest("/api/labels/generate", { method: "POST", access, body }));
  };

  it("builds a PDF for a Label Printing user", async () => {
    const response = await generate({
      labels: [{ imeis: ["990000000000011", "990000000000029"], device: "FMB140", box_no: "B-1" }],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(new TextDecoder().decode((await response.arrayBuffer()).slice(0, 5))).toBe("%PDF-");
  });

  it("says when there is nothing to print and refuses impossible sizes", async () => {
    expect(await json(await generate({ labels: [] }))).toEqual({
      status: 400,
      json: { ok: false, error: "No labels provided" },
    });
    const huge = await json(await generate({ labels: [{ imeis: [] }], w_mm: 9000 }));
    expect(huge.status).toBe(400);
    expect(huge.json.error).toMatch(/^Invalid request: w_mm: /);
  });
});
