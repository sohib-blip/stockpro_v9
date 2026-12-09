import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";
import { packagingAdjustmentSchema } from "@/lib/packaging-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Inventory Setup > Packaging Inventory: add, remove or count packaging stock.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    body: packagingAdjustmentSchema,
    invalid: "Invalid packaging stock adjustment",
    failure: "Packaging stock adjustment failed",
  },
  async ({ body, identity, db }) => {
    const { data, error } = await db.rpc("adjust_packaging_stock", {
      p_operation_id: body.operation_id,
      p_actor_id: identity.userId,
      p_actor: identity.email,
      p_packaging_type_id: body.packaging_type_id,
      p_mode: body.mode,
      p_quantity: body.quantity,
      p_reason: body.reason,
    });

    if (error) {
      console.error("PACKAGING ADJUST COMMAND ERROR", error);
      return apiFailure(
        inventoryCommandErrorStatus(error),
        inventoryCommandErrorMessage(error, "Packaging stock adjustment failed")
      );
    }

    return Response.json(data);
  }
);
