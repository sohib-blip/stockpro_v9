import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const supplyDeleteSchema = z.object({
  operation_id: z.string().uuid().optional(),
  id: z.string().uuid(),
});

// Supply: delete an order.
export const DELETE = apiRoute(
  {
    access: ["can_supply"],
    body: supplyDeleteSchema,
    maxBytes: 8 * 1024,
    invalid: "Invalid supply deletion",
    failure: "Supply delete failed",
  },
  async ({ body, identity, db }) => {
    const operationId = body.operation_id || crypto.randomUUID();
    const { data, error } = await db.rpc(
      "delete_supply_order",
      {
        p_operation_id: operationId,
        p_actor_id: identity.userId,
        p_supply_id: body.id,
      }
    );

    if (error) {
      console.error("SUPPLY DELETE COMMAND ERROR", error);
      return Response.json(
        {
          ok: false,
          error: inventoryCommandErrorMessage(
            error,
            "Supply delete failed"
          ),
        },
        { status: inventoryCommandErrorStatus(error) }
      );
    }

    return Response.json(data);
  }
);
