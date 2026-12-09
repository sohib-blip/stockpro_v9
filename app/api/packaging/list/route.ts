import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { packagingAvailableStock } from "@/lib/packaging";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Packaging formats with their stock, for Inventory Setup and Dispatch Planning.
export const GET = apiRoute(
  {
    access: ["can_bins"],
    query: z.object({ include_hidden: z.string().optional() }),
    failure: "Packaging inventory could not be loaded",
  },
  async ({ query, db }) => {
    let request = db
      .from("packaging_types")
      .select(
        "id,code,name,category,length_cm,width_cm,height_cm,on_hand_stock,reserved_stock,minimum_stock,active,sort_order,created_at,updated_at"
      )
      .order("sort_order", { ascending: true })
      .order("name", { ascending: true });

    if (query.include_hidden !== "1") request = request.eq("active", true);

    const { data, error } = await request;
    if (error) throw error;

    return {
      ok: true,
      rows: (data || []).map((row) => ({
        ...row,
        length_cm: row.length_cm === null ? null : Number(row.length_cm),
        width_cm: row.width_cm === null ? null : Number(row.width_cm),
        height_cm: row.height_cm === null ? null : Number(row.height_cm),
        on_hand_stock: Number(row.on_hand_stock || 0),
        reserved_stock: Number(row.reserved_stock || 0),
        minimum_stock: Number(row.minimum_stock || 0),
        available_stock: packagingAvailableStock(
          Number(row.on_hand_stock || 0),
          Number(row.reserved_stock || 0)
        ),
      })),
    };
  }
);
