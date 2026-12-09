import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";

// 500 lines of an accessory id and a quantity, plus reference and comment.
const MAX_BODY_BYTES = 256 * 1024;

const manualOutboundSchema = z.object({
  operation_id: z.string().uuid().optional(),
  shipment_ref: z.string().trim().max(500).optional().nullable(),
  comment: z.string().trim().max(1000).optional().nullable(),
  preview: z.union([z.literal("0"), z.literal("1")]).optional(),
  lines: z
    .array(
      z.object({
        accessory_id: z.string().uuid(),
        qty: z.coerce.number().int().positive().max(9_999_999),
      })
    )
    .min(1)
    .max(500),
});

// Accessory Outbound > Manual: preview, then deduct the typed accessories.
export const POST = apiRoute(
  {
    access: ["can_accessories"],
    body: manualOutboundSchema,
    maxBytes: MAX_BODY_BYTES,
    invalid: "Invalid accessory outbound request",
    failure: "Manual outbound failed",
  },
  async ({ body, identity, db }) => {
    const { shipment_ref, comment, lines, preview } = body;
    const grouped = new Map<string, number>();

    for (const line of lines) {
      grouped.set(
        line.accessory_id,
        (grouped.get(line.accessory_id) || 0) + Number(line.qty)
      );
    }

    if (preview === "1") {
      const ids = Array.from(grouped.keys());
      const { data: accessories, error } = await db
        .from("accessory_bins")
        .select("id, name, current_stock")
        .in("id", ids);

      if (error) throw error;

      if ((accessories || []).length !== ids.length) {
        return apiFailure(400, "One or more accessories are unavailable. Preview again.");
      }

      for (const item of accessories || []) {
        const needed = grouped.get(item.id) || 0;

        if (Number(item.current_stock || 0) < needed) {
          return apiFailure(
            400,
            `Not enough stock for ${item.name}. Stock: ${item.current_stock}, needed: ${needed}`
          );
        }
      }

      return {
        ok: true,
        preview: true,
        rows: (accessories || []).map((item: { id: string; name: string; current_stock: number }) => {
          const qty = grouped.get(item.id) || 0;

          return {
            accessory_bin_id: item.id,
            accessory: item.name,
            qty,
            current_stock: Number(item.current_stock || 0),
            after_stock: Number(item.current_stock || 0) - qty,
          };
        }),
      };
    }

    const operationId = body.operation_id || crypto.randomUUID();
    const { data, error: commandError } = await db.rpc(
      "confirm_accessory_outbound",
      {
        p_operation_id: operationId,
        p_actor_id: identity.userId,
        p_actor: identity.email,
        p_source: "manual",
        p_shipment_ref: shipment_ref || null,
        p_note: comment || null,
        p_lines: Array.from(grouped, ([accessory_bin_id, qty]) => ({
          accessory_bin_id,
          qty,
        })),
      }
    );

    if (commandError) {
      console.error("MANUAL ACCESSORY COMMAND ERROR", commandError);
      return apiFailure(
        inventoryCommandErrorStatus(commandError),
        inventoryCommandErrorMessage(commandError, "Manual outbound failed")
      );
    }

    return Response.json(data);
  }
);
