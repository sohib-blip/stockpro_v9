import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { packagingHistoryQuerySchema } from "@/lib/packaging-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Empty parameters count as absent, as the screen sends them.
const querySchema = z.preprocess((value) => {
  const query = value as Record<string, string | undefined>;
  return {
    packaging_type_id: query.packaging_type_id || undefined,
    limit: query.limit || undefined,
  };
}, packagingHistoryQuerySchema);

// Inventory Setup > Packaging Inventory: stock movements.
export const GET = apiRoute(
  {
    access: ["can_bins"],
    query: querySchema,
    invalid: "Invalid packaging history request",
    failure: "Packaging history could not be loaded",
  },
  async ({ query: { packaging_type_id: packagingTypeId, limit }, db }) => {
    let query = db
      .from("packaging_stock_movements")
      .select(
        "id,operation_id,packaging_type_id,movement_type,on_hand_delta,reserved_delta,on_hand_before,on_hand_after,reserved_before,reserved_after,reason,actor_email,created_at,packaging_types(code,name)"
      )
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(limit);

    if (packagingTypeId) query = query.eq("packaging_type_id", packagingTypeId);

    const { data, error } = await query;
    if (error) throw error;

    return { ok: true, rows: data || [] };
  }
);
