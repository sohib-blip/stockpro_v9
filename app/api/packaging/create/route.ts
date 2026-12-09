import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";
import { packagingCreateSchema } from "@/lib/packaging-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Inventory Setup > Packaging Inventory: add a packaging format.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    body: packagingCreateSchema,
    // A dimension problem has its own message; anything else is generic.
    invalid: (issues) =>
      issues.find((issue) => issue.code === "custom")?.message || "Invalid packaging details",
    failure: "Packaging format could not be created",
  },
  async ({ body, identity, db }) => {
    const { operation_id, ...details } = body;
    const { data, error } = await db.rpc("save_packaging_inventory", {
      p_operation_id: operation_id || crypto.randomUUID(),
      p_actor_id: identity.userId,
      p_actor: identity.email,
      p_packaging_type_id: null,
      p_code: details.code,
      p_name: details.name,
      p_category: details.category,
      p_length_cm: details.length_cm ?? null,
      p_width_cm: details.width_cm ?? null,
      p_height_cm: details.height_cm ?? null,
      p_on_hand_stock: details.on_hand_stock,
      p_minimum_stock: details.minimum_stock,
    });

    if (error) {
      if (error.code === "23505") {
        return apiFailure(409, "A packaging format with this code or name already exists");
      }
      return apiFailure(
        inventoryCommandErrorStatus(error),
        inventoryCommandErrorMessage(error, "Packaging format could not be created")
      );
    }

    return Response.json(data, { status: 201 });
  }
);
