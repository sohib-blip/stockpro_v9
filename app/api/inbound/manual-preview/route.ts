import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { deviceIdMismatch, isDeviceId, noDeviceIdsMessage } from "@/lib/device-serials";

export const runtime = "nodejs";

// The fields are checked below with the messages Inbound shows.
const previewSchema = z.object({
  device: z.unknown().optional(),
  box_no: z.unknown().optional(),
  floor: z.unknown().optional(),
  imeis: z.array(z.unknown()).max(50_000).optional(),
});

// Inbound > Manual: check a typed box before it is received.
export const POST = apiRoute(
  {
    access: ["can_inbound"],
    body: previewSchema,
    maxBytes: 2 * 1024 * 1024,
    invalid: "Missing fields",
    failure: "Preview failed",
  },
  async ({ body, db }) => {
    const { device, box_no, floor, imeis } = body;

    const bin_id = String(device || "").trim();
    const box_code = String(box_no || "").trim();

    if (!bin_id || !box_code || !Array.isArray(imeis)) {
      return Response.json({ ok: false, error: "Missing fields" }, { status: 400 });
    }

    const cleaned: string[] = Array.from(
      new Set(
        imeis
          .map((i) => String(i).replace(/\D/g, ""))
          .filter(isDeviceId)
      )
    );


    // Verify that the selected bin exists.
    const { data: bin, error: binErr } = await db
      .from("bins")
      .select("id, name")
      .eq("id", bin_id)
      .maybeSingle();

    if (binErr || !bin?.id) {
      return Response.json({ ok: false, error: "Bin not found" }, { status: 400 });
    }

    // MatrixIQ takes 12-digit serial numbers, every other bin 15-digit IMEIs.
    const mismatch = deviceIdMismatch(bin.name, cleaned);
    if (mismatch) {
      return Response.json({ ok: false, error: mismatch }, { status: 400 });
    }
    if (cleaned.length === 0) {
      return Response.json({ ok: false, error: noDeviceIdsMessage(bin.name) }, { status: 400 });
    }

    const { data: existing } = await db
      .from("items")
      .select("imei")
      .in("imei", cleaned);

    const existingSet = new Set((existing || []).map((x: { imei: string }) => String(x.imei)));

    const duplicates = cleaned.filter((i) => existingSet.has(i));
    const newOnes = cleaned.filter((i) => !existingSet.has(i));

    return Response.json({
      ok: true,
      bin_id,
      bin_name: bin.name,
      box_code,
      floor,
      total_scanned: cleaned.length,
      valid_new: newOnes.length,
      duplicates: duplicates.length,
      duplicate_list: duplicates,
      preview_imeis: newOnes,
    });
  }
);
