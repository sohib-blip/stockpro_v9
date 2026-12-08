import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";
import { isPackagingContainer } from "@/lib/packaging";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const ruleSchema = z.object({
  trigger: z.object({
    kind: z.enum(["packaging", "device"]),
    id: z.string().uuid(),
  }),
  packaging_type_id: z.string().uuid(),
  quantity: z.coerce.number().int().min(1).max(1000),
  // Optional: the rule only applies while the order holds at most this many triggers.
  max_trigger_count: z.coerce.number().int().min(1).max(100000).nullable().optional(),
});

const deleteSchema = z.object({ id: z.string().uuid() });

// Inventory Setup > Packaging Inventory: automatic packaging rules.
export const GET = apiRoute(
  { access: ["can_bins"], failure: "Packaging rules could not be loaded" },
  async ({ db }) => {
    const [rules, packaging, devices] = await Promise.all([
      db
        .from("packaging_rules")
        .select("id,trigger_packaging_type_id,trigger_device_id,packaging_type_id,quantity,max_trigger_count"),
      db.from("packaging_types").select("id,name,category"),
      db.from("bins").select("id,name").order("name"),
    ]);
    const error = rules.error || packaging.error || devices.error;
    if (error) throw error;

    const packagingById = new Map((packaging.data || []).map((row) => [row.id, row]));
    const deviceById = new Map((devices.data || []).map((row) => [row.id, row]));
    const rows = (rules.data || [])
      .map((rule) => {
        const trigger = rule.trigger_packaging_type_id
          ? packagingById.get(rule.trigger_packaging_type_id)
          : deviceById.get(rule.trigger_device_id);
        return {
          id: rule.id,
          trigger_kind: rule.trigger_packaging_type_id ? "packaging" : "device",
          trigger_id: rule.trigger_packaging_type_id || rule.trigger_device_id,
          trigger_name: String(trigger?.name ?? "Unknown"),
          packaging_type_id: rule.packaging_type_id,
          packaging_name: String(packagingById.get(rule.packaging_type_id)?.name ?? "Unknown"),
          quantity: Number(rule.quantity),
          max_trigger_count: rule.max_trigger_count ? Number(rule.max_trigger_count) : null,
        };
      })
      .sort(
        (left, right) =>
          left.trigger_kind.localeCompare(right.trigger_kind) ||
          left.trigger_name.localeCompare(right.trigger_name) ||
          left.packaging_name.localeCompare(right.packaging_name)
      );

    return { ok: true, rules: rows, devices: devices.data || [] };
  }
);

// Saves one rule; saving the same trigger and packaging again changes its quantity.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    body: ruleSchema,
    invalid: "Invalid packaging rule",
    failure: "Packaging rule could not be saved",
  },
  async ({ body, identity, db }) => {
    const { trigger, packaging_type_id: packagingTypeId, quantity } = body;
    const maxTriggerCount = body.max_trigger_count ?? null;
    const ids = trigger.kind === "packaging" ? [packagingTypeId, trigger.id] : [packagingTypeId];
    const { data: formats, error: formatsError } = await db
      .from("packaging_types")
      .select("id,name,category")
      .in("id", ids);
    if (formatsError) throw formatsError;

    if (!formats?.some((row) => row.id === packagingTypeId)) {
      return apiFailure(404, "The packaging to remove does not exist");
    }
    if (trigger.kind === "packaging") {
      const triggerFormat = formats.find((row) => row.id === trigger.id);
      if (!triggerFormat) return apiFailure(404, "The packaging format does not exist");
      if (!isPackagingContainer(triggerFormat.category)) {
        return apiFailure(400, "Choose a box or an envelope: a sleeve is never used on its own");
      }
      if (trigger.id === packagingTypeId) {
        return apiFailure(400, "A packaging format cannot add itself");
      }
    } else {
      const { data: device, error: deviceError } = await db
        .from("bins")
        .select("id")
        .eq("id", trigger.id)
        .maybeSingle();
      if (deviceError) throw deviceError;
      if (!device) return apiFailure(404, "The device bin does not exist");
    }

    const triggerColumn =
      trigger.kind === "packaging" ? "trigger_packaging_type_id" : "trigger_device_id";
    const { data: existing, error: existingError } = await db
      .from("packaging_rules")
      .select("id")
      .eq(triggerColumn, trigger.id)
      .eq("packaging_type_id", packagingTypeId)
      .maybeSingle();
    if (existingError) throw existingError;

    const updatedBy = identity.email;
    const { error } = existing
      ? await db
          .from("packaging_rules")
          .update({
            quantity,
            max_trigger_count: maxTriggerCount,
            updated_at: new Date().toISOString(),
            updated_by_email: updatedBy,
          })
          .eq("id", existing.id)
      : await db.from("packaging_rules").insert({
          [triggerColumn]: trigger.id,
          packaging_type_id: packagingTypeId,
          quantity,
          max_trigger_count: maxTriggerCount,
          updated_by_email: updatedBy,
        });
    if (error) {
      if (error.code === "23505") return apiFailure(409, "This rule already exists");
      throw error;
    }

    return { ok: true, updated: Boolean(existing) };
  }
);

export const DELETE = apiRoute(
  {
    access: ["can_bins"],
    body: deleteSchema,
    invalid: "Invalid packaging rule",
    failure: "Packaging rule could not be deleted",
  },
  async ({ body, db }) => {
    const { error } = await db.from("packaging_rules").delete().eq("id", body.id);
    if (error) throw error;

    return { ok: true };
  }
);
