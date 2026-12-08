import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { MAX_INCLUDED_PER_DEVICE } from "@/lib/inbound-accessories";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Columns read from device_inbound_accessories with the accessory they add.
type IncludedAccessoryRow = {
  id: string;
  accessory_bin_id: string;
  quantity: number;
  accessory_bins: { name: string; active: boolean } | null;
};

// Inventory Setup > Included at inbound: accessories delivered with a device
// model, added to accessory stock when those devices are received.
export const GET = apiRoute(
  {
    access: ["can_bins"],
    query: z.object({ device_id: z.string().uuid() }),
    invalid: "Choose a device bin",
    failure: "Included accessories could not be loaded",
  },
  async ({ query, db }) => {
    const { data, error } = await db
      .from("device_inbound_accessories")
      .select("id,accessory_bin_id,quantity,accessory_bins(name,active)")
      .eq("device_id", query.device_id)
      .order("created_at", { ascending: true })
      // Typing only: accessory_bins is many-to-one, so PostgREST returns an object.
      .overrideTypes<IncludedAccessoryRow[], { merge: false }>();
    if (error) throw error;
    const rows = (data || []).map((row) => ({
      id: row.id,
      accessory_bin_id: row.accessory_bin_id,
      accessory: row.accessory_bins?.name || "-",
      active: Boolean(row.accessory_bins?.active),
      quantity: Number(row.quantity),
    }));
    return { ok: true, rows };
  }
);

const saveSchema = z.object({
  device_id: z.string().uuid(),
  accessory_bin_id: z.string().uuid(),
  quantity: z.coerce.number().int().min(1).max(MAX_INCLUDED_PER_DEVICE),
});

export const POST = apiRoute(
  {
    access: ["can_bins"],
    body: saveSchema,
    invalid: `Choose an accessory and a quantity from 1 to ${MAX_INCLUDED_PER_DEVICE}`,
    failure: "Included accessory could not be saved",
  },
  async ({ body, db }) => {
    const { error } = await db
      .from("device_inbound_accessories")
      .upsert(body, { onConflict: "device_id,accessory_bin_id" });
    if (error) throw error;
    return { ok: true };
  }
);

export const DELETE = apiRoute(
  {
    access: ["can_bins"],
    body: z.object({ id: z.string().uuid() }),
    invalid: "Invalid included accessory",
    failure: "Included accessory could not be deleted",
  },
  async ({ body, db }) => {
    const { error } = await db
      .from("device_inbound_accessories")
      .delete()
      .eq("id", body.id);
    if (error) throw error;
    return { ok: true };
  }
);
