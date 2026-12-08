import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";

type LabelPayload = {
  device_id?: unknown;
  box_no?: unknown;
  floor?: unknown;
  imeis?: unknown;
};

type NormalizedLabel = {
  device_id: string;
  box_no: string;
  floor: string;
  imeis: string[];
};

const inboundCommandSchema = z.object({
  operation_id: z.string().uuid().optional(),
  labels: z.array(z.record(z.string(), z.unknown())).min(1).max(1000),
  vendor: z.string().trim().max(200).optional().nullable(),
  shipment_ref: z.string().trim().max(500).optional().nullable(),
  // Included accessories unticked in the preview (Inventory Setup > Included at inbound).
  skip_included_accessories: z.array(z.string().uuid()).max(500).optional(),
});

function cleanImeis(values: unknown) {
  if (!Array.isArray(values)) return [];
  return Array.from(
    new Set(
      values
        .map((value) => String(value).replace(/\D/g, ""))
        .filter((value) => value.length === 15)
    )
  );
}

function normalizeLabels(labels: LabelPayload[]): NormalizedLabel[] {
  return labels
    .map((raw) => ({
      device_id: String(raw.device_id || "").trim(),
      box_no: String(raw.box_no || "").trim(),
      floor: String(raw.floor || "").trim(),
      imeis: cleanImeis(raw.imeis),
    }))
    .filter(
      (label) =>
        label.device_id && label.box_no && label.imeis.length > 0
    );
}

function rpcErrorStatus(code?: string) {
  if (code === "22023" || code === "P0002") return 400;
  if (code === "23505" || code === "40001") return 409;
  return 500;
}

// Inbound: receive the previewed boxes and IMEIs.
export const POST = apiRoute(
  {
    access: ["can_inbound"],
    body: inboundCommandSchema,
    maxBytes: 4 * 1024 * 1024,
    invalid: "Invalid inbound confirmation",
    failure: "Inbound confirmation failed",
  },
  async ({ body, identity, db }) => {
    const normalizedLabels = normalizeLabels(
      body.labels as LabelPayload[]
    );
    if (normalizedLabels.length === 0) {
      return Response.json(
        { ok: false, error: "No valid boxes or 15-digit IMEIs were found" },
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
        p_vendor: body.vendor || "unknown",
        p_source: "excel",
        p_shipment_ref: body.shipment_ref || null,
        p_labels: normalizedLabels,
        p_skip_included_accessories: body.skip_included_accessories ?? [],
      }
    );

    if (error) {
      console.error("INBOUND COMMAND ERROR", error);
      const missingBins = error.message.match(
        /INBOUND_BINS_NOT_FOUND:(.+)$/i
      )?.[1]?.trim();
      return Response.json(
        {
          ok: false,
          error: missingBins
            ? `Bins not found: ${missingBins}`
            : error.code === "23505" || error.code === "40001"
              ? "Inbound inventory changed. Please preview and try again."
              : error.code === "22023" || error.code === "P0002"
                ? "Invalid inbound confirmation"
                : "Inbound confirmation failed",
        },
        { status: rpcErrorStatus(error.code) }
      );
    }

    if (data?.code === "ALL_IMEIS_ALREADY_IN_STOCK") {
      return Response.json(data, { status: 409 });
    }

    return Response.json(data);
  }
);
