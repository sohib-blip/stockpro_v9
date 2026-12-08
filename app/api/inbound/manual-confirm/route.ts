import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { deviceIdMismatch, isDeviceId, noDeviceIdsMessage } from "@/lib/device-serials";

export const runtime = "nodejs";

const manualInboundSchema = z.object({
  operation_id: z.string().uuid().optional(),
  device: z.string().uuid(),
  box_no: z.string().trim().min(1).max(200),
  floor: z.string().trim().max(50).optional().nullable(),
  imeis: z.array(z.unknown()).min(1).max(50000),
  shipment_ref: z.string().trim().max(500).optional().nullable(),
  // Included accessories unticked in the preview (Inventory Setup > Included at inbound).
  skip_included_accessories: z.array(z.string().uuid()).max(500).optional(),
});

function cleanImeis(values: unknown[]) {
  return Array.from(
    new Set(
      values
        .map((value) => String(value).replace(/\D/g, ""))
        .filter(isDeviceId)
    )
  );
}

// Inbound > Manual: receive one typed box.
export const POST = apiRoute(
  {
    access: ["can_inbound"],
    body: manualInboundSchema,
    maxBytes: 2 * 1024 * 1024,
    invalid: "Invalid input",
    failure: "Manual confirmation failed",
  },
  async ({ body, identity, db }) => {
    // MatrixIQ takes 12-digit serial numbers, every other bin 15-digit IMEIs.
    const { data: bin, error: binError } = await db
      .from("bins")
      .select("id,name")
      .eq("id", body.device)
      .maybeSingle();
    if (binError || !bin) {
      return Response.json(
        { ok: false, error: "Bin not found" },
        { status: 400 }
      );
    }

    const imeis = cleanImeis(body.imeis);
    const mismatch = deviceIdMismatch(bin.name, imeis);
    if (mismatch || imeis.length === 0) {
      return Response.json(
        { ok: false, error: mismatch || noDeviceIdsMessage(bin.name) },
        { status: 400 }
      );
    }

    const operationId = body.operation_id || crypto.randomUUID();
    const { data, error } = await db.rpc(
      "confirm_inbound_batch",
      {
        p_operation_id: operationId,
        p_actor_id: identity.userId,
        p_actor: identity.email,
        p_vendor: "manual",
        p_source: "manual",
        p_shipment_ref: body.shipment_ref || null,
        p_labels: [
          {
            device_id: body.device,
            box_no: body.box_no,
            floor: body.floor || "",
            imeis,
          },
        ],
        p_skip_included_accessories: body.skip_included_accessories ?? [],
      }
    );

    if (error) {
      console.error("MANUAL INBOUND COMMAND ERROR", error);
      const conflict = error.code === "23505" || error.code === "40001";
      return Response.json(
        {
          ok: false,
          error: conflict
            ? "Inbound inventory changed. Please preview and try again."
            : error.code === "22023" || error.code === "P0002"
              ? "Invalid input"
              : "Manual confirmation failed",
        },
        {
          status:
            error.code === "22023" || error.code === "P0002"
              ? 400
              : conflict
                ? 409
                : 500,
        }
      );
    }

    if (data?.code === "ALL_IMEIS_ALREADY_IN_STOCK") {
      return Response.json(
        {
          ok: true,
          operation_id: data.operation_id || operationId,
          inserted: 0,
          skipped_existing:
            data.totals?.skipped_existing_imeis || imeis.length,
          batch_id: null,
        },
        { status: 200 }
      );
    }

    return Response.json({
      ok: true,
      operation_id: data.operation_id || operationId,
      inserted: data.totals?.inserted_imeis || 0,
      skipped_existing: data.totals?.skipped_existing_imeis || 0,
      batch_id: data.batch_id,
      included_accessories: data.included_accessories || [],
    });
  }
);
