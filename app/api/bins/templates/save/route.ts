import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";

const MAX_RULE_COUNT = 1_000_000;

// An empty or zero count means 1, as the screen always meant.
const count = (schema: z.ZodNumber) =>
  z.preprocess((value) => value || 1, z.coerce.number().pipe(schema));

const schema = z.object({
  device_id: z.string().uuid(),
  accessory_bin_id: z.string().uuid(),
  quantity: count(z.number().positive().max(MAX_RULE_COUNT)),
  per_devices: count(z.number().int().min(1).max(MAX_RULE_COUNT)),
  // Once per order that contains this device model.
  per_order: z.unknown().optional().transform((value) => value === true),
});

// Inventory Setup > Automatic Accessory Rules: add or update a rule.
export const POST = apiRoute(
  { access: ["can_bins"], body: schema, failure: "Save template failed" },
  async ({ body, db }) => {
    // Saving a rule that already exists for this model and accessory updates it.
    const { data: existing, error: existingError } = await db
      .from("device_accessory_templates")
      .select("id")
      .eq("device_id", body.device_id)
      .eq("accessory_bin_id", body.accessory_bin_id)
      .limit(1);
    if (existingError) throw existingError;

    const { error } = await db
      .from("device_accessory_templates")
      .upsert(body, { onConflict: "device_id,accessory_bin_id" });
    if (error) throw error;

    return { ok: true, updated: (existing || []).length > 0 };
  }
);
