import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";

const transferCommandSchema = z.object({
  operation_id: z.string().uuid().optional(),
  box_codes: z.array(z.string().trim().min(1).max(200)).min(1).max(500),
  source_bin_id: z.string().uuid(),
  target_floor: z.string().trim().min(1).max(50),
});

// Stock Transfers: move the previewed boxes to another floor.
export const POST = apiRoute(
  {
    access: ["can_transfer"],
    body: transferCommandSchema,
    maxBytes: 256 * 1024,
    invalid: "Invalid transfer confirmation",
    failure: "Transfer failed",
  },
  async ({ body, identity, db }) => {
    const operationId = body.operation_id || crypto.randomUUID();
    const boxCodes = Array.from(new Set(body.box_codes));
    const { data, error } = await db.rpc(
      "confirm_transfer_batch",
      {
        p_operation_id: operationId,
        p_actor_id: identity.userId,
        p_actor: identity.email,
        p_source_bin_id: body.source_bin_id,
        p_target_floor: body.target_floor,
        p_box_codes: boxCodes,
      }
    );

    if (error) {
      console.error("TRANSFER COMMAND ERROR", error);
      return Response.json(
        {
          ok: false,
          error: inventoryCommandErrorMessage(error, "Transfer failed"),
        },
        { status: inventoryCommandErrorStatus(error) }
      );
    }

    return Response.json(data);
  }
);
