import { z } from "zod";
import { apiFailure, apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FOREIGN_KEY_VIOLATION = "23503";

const deleteSchema = z.object({
  id: z.string().uuid(),
});

function historyMessage(name: string) {
  return `${name} has stock history and cannot be deleted`;
}

// Inventory Setup > Device Bins: delete a device bin that never held stock.
// The database would cascade a delete to its IMEIs, so a bin with IMEIs,
// movements or returns is refused here instead.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    body: deleteSchema,
    invalid: "A valid device bin is required",
    failure: "The device bin could not be deleted",
  },
  async ({ body: { id }, db }) => {
    const { data: bin, error: binError } = await db
      .from("bins")
      .select("id,name")
      .eq("id", id)
      .maybeSingle();
    if (binError) throw binError;
    if (!bin) return apiFailure(404, "This device bin no longer exists");

    const [inStock, items, movements, returns] = await Promise.all([
      db
        .from("items")
        .select("item_id", { count: "exact", head: true })
        .eq("device_id", id)
        .eq("status", "IN"),
      db
        .from("items")
        .select("item_id", { count: "exact", head: true })
        .eq("device_id", id),
      db
        .from("movements")
        .select("*", { count: "exact", head: true })
        .eq("device_id", id),
      db
        .from("return_records")
        .select("*", { count: "exact", head: true })
        .eq("device_id", id),
    ]);
    for (const result of [inStock, items, movements, returns]) {
      if (result.error) throw result.error;
    }

    const inStockCount = inStock.count ?? 0;
    if (inStockCount > 0) {
      const imeis = inStockCount === 1 ? "1 IMEI" : `${inStockCount} IMEIs`;
      return apiFailure(409, `${bin.name} still has ${imeis} in stock and cannot be deleted`);
    }
    if ((items.count ?? 0) > 0 || (movements.count ?? 0) > 0 || (returns.count ?? 0) > 0) {
      return apiFailure(409, historyMessage(bin.name));
    }

    const { error } = await db.from("bins").delete().eq("id", id);
    // A movement recorded since the checks above still blocks the delete.
    if (error?.code === FOREIGN_KEY_VIOLATION) return apiFailure(409, historyMessage(bin.name));
    if (error) throw error;
    return { ok: true };
  }
);
