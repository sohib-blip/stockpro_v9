import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import {
  RETURN_COUNTRY_CODES,
  RETURN_COURIER_VALUES,
  RETURN_REASON_VALUES,
  RETURN_STATUS_VALUES,
  returnRequiresCanonicalItem,
} from "@/lib/returns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const returnCommandSchema = z
  .object({
    operation_id: z.string().uuid().optional(),
    items: z
      .array(
        z
          .object({
            item_id: z.string().uuid().nullish(),
            imei: z.string().regex(/^\d{15}$/).nullish(),
            reported_device: z.string().trim().max(200).nullish(),
          })
          .superRefine((item, context) => {
            if (!item.item_id && !item.imei) {
              context.addIssue({
                code: z.ZodIssueCode.custom,
                message: "A canonical item or a 15-digit IMEI is required",
              });
            }
          })
      )
      .min(1)
      .max(500),
    target_box: z.string().trim().max(200).nullish(),
    target_floor: z.enum(["00", "1", "6", "Cabinet"]).nullish(),
    return_ref: z.string().trim().min(1).max(200),
    return_reason: z.enum(RETURN_REASON_VALUES),
    return_status: z.enum(RETURN_STATUS_VALUES),
    courier: z.enum(RETURN_COURIER_VALUES),
    country_code: z.enum(RETURN_COUNTRY_CODES),
    customer: z.string().trim().min(1).max(300),
    sur_id: z.string().trim().min(1).max(200),
    reported_device: z.string().trim().max(200).nullish(),
  })
  .superRefine((command, context) => {
    if (returnRequiresCanonicalItem(command.return_status)) {
      if (command.items.some((item) => !item.item_id)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["items"],
          message: "Available returns must already exist in inventory",
        });
      }
      if (!command.target_box?.trim()) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["target_box"],
          message: "A target box is required for Available returns",
        });
      }
      if (!command.target_floor) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["target_floor"],
          message: "A target floor is required for Available returns",
        });
      }
      return;
    }

    command.items.forEach((item, index) => {
      if (!item.reported_device?.trim() && !command.reported_device?.trim()) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["items", index, "reported_device"],
          message: "A device is required for every non-stock return",
        });
      }
    });
  });

function commandErrorStatus(code?: string) {
  if (code === "22023" || code === "P0002") return 400;
  if (code === "23505" || code === "40001") return 409;
  return 500;
}

// 500 returned items with their IMEI and device, plus the return details.
const MAX_BODY_BYTES = 256 * 1024;

// Customer Returns: record the previewed returns.
export const POST = apiRoute(
  {
    access: ["can_returns"],
    body: returnCommandSchema,
    maxBytes: MAX_BODY_BYTES,
    invalid: "Invalid return confirmation",
    failure: "Return confirmation failed",
  },
  async ({ body, identity, db }) => {
    const operationId = body.operation_id || crypto.randomUUID();
    const items = body.items.map((item) => ({
      item_id: item.item_id || null,
      imei: item.imei || null,
      reported_device:
        body.return_status === "available"
          ? null
          : item.reported_device?.trim() ||
            body.reported_device?.trim() ||
            null,
    }));
    const { data, error } = await db.rpc(
      "confirm_return_batch_v4",
      {
        p_operation_id: operationId,
        p_actor_id: identity.userId,
        p_actor: identity.email,
        p_items: items,
        p_target_box: body.target_box || null,
        p_target_floor: body.target_floor || null,
        p_return_ref: body.return_ref,
        p_return_reason: body.return_reason,
        p_return_status: body.return_status,
        p_courier: body.courier,
        p_country_code: body.country_code,
        p_customer: body.customer,
        p_sur_id: body.sur_id,
      }
    );

    if (error) {
      console.error("RETURN COMMAND ERROR", error);
      return apiFailure(
        commandErrorStatus(error.code),
        error.code === "40001"
          ? "The return state changed. Please preview and try again."
          : error.code === "P0002"
            ? "One or more return items no longer exist."
            : error.code === "22023"
              ? "Invalid return confirmation"
              : "Return confirmation failed"
      );
    }

    return Response.json(data);
  }
);
