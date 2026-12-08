import { NextResponse } from "next/server";
import { z } from "zod";
import { supabaseService } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const FOREIGN_KEY_VIOLATION = "23503";

const deleteSchema = z.object({
  id: z.string().uuid(),
});

function failure(message: string, status: number) {
  return NextResponse.json({ ok: false, error: message }, { status });
}

function historyMessage(name: string) {
  return `${name} has stock history and cannot be deleted`;
}

// Inventory Setup > Device Bins: delete a device bin that never held stock.
// The database would cascade a delete to its IMEIs, so a bin with IMEIs,
// movements or returns is refused here instead.
export async function POST(req: Request) {
  const parsed = deleteSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return failure("A valid device bin is required", 400);
  const { id } = parsed.data;

  try {
    const supabase = supabaseService();
    const { data: bin, error: binError } = await supabase
      .from("bins")
      .select("id,name")
      .eq("id", id)
      .maybeSingle();
    if (binError) throw binError;
    if (!bin) return failure("This device bin no longer exists", 404);

    const [inStock, items, movements, returns] = await Promise.all([
      supabase
        .from("items")
        .select("item_id", { count: "exact", head: true })
        .eq("device_id", id)
        .eq("status", "IN"),
      supabase
        .from("items")
        .select("item_id", { count: "exact", head: true })
        .eq("device_id", id),
      supabase
        .from("movements")
        .select("*", { count: "exact", head: true })
        .eq("device_id", id),
      supabase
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
      return failure(`${bin.name} still has ${imeis} in stock and cannot be deleted`, 409);
    }
    if ((items.count ?? 0) > 0 || (movements.count ?? 0) > 0 || (returns.count ?? 0) > 0) {
      return failure(historyMessage(bin.name), 409);
    }

    const { error } = await supabase.from("bins").delete().eq("id", id);
    // A movement recorded since the checks above still blocks the delete.
    if (error?.code === FOREIGN_KEY_VIOLATION) return failure(historyMessage(bin.name), 409);
    if (error) throw error;
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("DEVICE BIN DELETE ERROR", error);
    return failure("The device bin could not be deleted", 500);
  }
}
