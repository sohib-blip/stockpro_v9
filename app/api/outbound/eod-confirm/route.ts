import { z } from "zod";
import { isDeviceId } from "@/lib/device-serials";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";

const MAX_IMEIS = 50_000;
// 50,000 IMEIs of up to 15 digits as JSON strings, plus the other fields.
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const outboundCommandSchema = z.object({
  operation_id: z.string().uuid().optional(),
  imeis: z.array(z.string().refine(isDeviceId)).min(1).max(MAX_IMEIS),
  shipment_ref: z.string().trim().max(500).optional().nullable(),
  source: z.enum(["manual", "excel"]).optional(),
});

// Device Outbound: take the previewed IMEIs out of stock.
export const POST = apiRoute(
  {
    access: ["can_outbound"],
    body: outboundCommandSchema,
    maxBytes: MAX_BODY_BYTES,
    invalid: "Invalid outbound confirmation",
    failure: "Outbound confirmation failed",
  },
  async ({ body, identity, db }) => {
    const operationId = body.operation_id || crypto.randomUUID();
    const imeis = Array.from(new Set(body.imeis));
    const { data, error } = await db.rpc("confirm_outbound_batch", {
      p_imeis: imeis,
      p_actor: identity.email,
      p_actor_id: identity.userId,
      p_shipment_ref: body.shipment_ref || null,
      p_source: body.source || "manual",
      p_operation_id: operationId,
    });

    if (error) {
      console.error("OUTBOUND COMMAND ERROR", error);
      return apiFailure(
        inventoryCommandErrorStatus(error),
        inventoryCommandErrorMessage(error, "Outbound confirmation failed")
      );
    }

    return Response.json(data);
  }
);
