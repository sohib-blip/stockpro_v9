import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import {
  inventoryCommandErrorMessage,
  inventoryCommandErrorStatus,
} from "@/lib/inventory-command-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const supplyCreateSchema = z
  .object({
    operation_id: z.string().uuid().optional(),
    from_office: z.string().regex(/^[A-Z]{2}$/),
    to_office: z.string().regex(/^[A-Z]{2}$/),
    comment: z.string().trim().max(2000).optional().nullable(),
    items: z
      .array(
        z.object({
          product_id: z.string().uuid().optional().nullable(),
          product_type: z.enum(["DEVICE", "ACCESSORY"]),
          product_name: z.string().trim().min(1).max(200),
          qty: z.coerce.number().int().positive().max(9_999_999),
        })
      )
      .min(1)
      .max(500),
  })
  .refine((value) => value.from_office !== value.to_office, {
    message: "Offices must be different",
  });

function makeOrderNumber() {
  const now = new Date();
  const date = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, "0"),
    String(now.getUTCDate()).padStart(2, "0"),
  ].join("");
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase();
  return `SUP-${date}-${suffix}`;
}

// Supply: create a transshipment order.
export const POST = apiRoute(
  {
    access: ["can_supply"],
    body: supplyCreateSchema,
    maxBytes: 256 * 1024,
    invalid: "Invalid supply order",
    failure: "Supply create failed",
  },
  async ({ body, identity, db }) => {
    const operationId = body.operation_id || crypto.randomUUID();
    const { data, error } = await db.rpc(
      "create_supply_order",
      {
        p_operation_id: operationId,
        p_actor_id: identity.userId,
        p_actor: identity.email,
        p_order_number: makeOrderNumber(),
        p_from_office: body.from_office,
        p_to_office: body.to_office,
        p_comment: body.comment || null,
        p_items: body.items,
      }
    );

    if (error) {
      console.error("SUPPLY CREATE COMMAND ERROR", error);
      return Response.json(
        {
          ok: false,
          error: inventoryCommandErrorMessage(
            error,
            "Supply create failed"
          ),
        },
        { status: inventoryCommandErrorStatus(error) }
      );
    }

    return Response.json(data);
  }
);
