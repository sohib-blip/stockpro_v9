import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

const supplyTransitionSchema = z
  .object({
    operation_id: z.string().uuid().optional(),
    id: z.string().uuid(),
    status: z.enum([
      "CREATED",
      "SHIPPED",
      "RECEIVED",
      "IMPORTED",
      "FAILED",
    ]),
    tracking_number: z.string().trim().max(500).optional().nullable(),
    failed_reason: z.string().trim().max(1000).optional().nullable(),
  })
  .refine(
    (value) => value.status !== "FAILED" || Boolean(value.failed_reason),
    { message: "Failure reason is required" }
  );

// Supply: move an order to its next status.
export const PUT = apiRoute(
  {
    access: ["can_supply"],
    body: supplyTransitionSchema,
    maxBytes: 64 * 1024,
    invalid: "Invalid supply update",
    failure: "Supply update failed",
  },
  async ({ body, identity, db }) => {
    const operationId = body.operation_id || crypto.randomUUID();
    const { data, error } = await db.rpc(
      "transition_supply_order",
      {
        p_operation_id: operationId,
        p_actor_id: identity.userId,
        p_actor: identity.email,
        p_supply_id: body.id,
        p_status: body.status,
        p_tracking_number: body.tracking_number || null,
        p_failed_reason: body.failed_reason || null,
      }
    );

    if (error) {
      console.error("SUPPLY UPDATE COMMAND ERROR", error);
      return Response.json(
        {
          ok: false,
          error: inventoryCommandErrorMessage(
            error,
            "Supply update failed"
          ),
        },
        { status: inventoryCommandErrorStatus(error) }
      );
    }

    return Response.json(data, {
      headers: {
        "Cache-Control":
          "no-store, no-cache, must-revalidate, proxy-revalidate",
        Pragma: "no-cache",
        Expires: "0",
      },
    });
  }
);
