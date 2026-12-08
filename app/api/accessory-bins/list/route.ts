import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { isMissingDispatchColumns } from "@/app/api/dispatch-planning/_server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const BASE_COLUMNS = "id, name, category, active, created_at, current_stock, minimum_stock";

const querySchema = z.object({
  include_hidden: z.string().optional(),
});

// Accessories for Inventory Setup, Dashboard, Accessories and Supply.
export const GET = apiRoute(
  {
    access: ["can_dashboard", "can_accessories", "can_bins", "can_supply"],
    query: querySchema,
    failure: "Accessories could not be loaded",
  },
  async ({ query, db }) => {
    const includeHidden = query.include_hidden === "1";

    const listAccessories = (columns: string) => {
      let request = db
        .from("accessory_bins")
        .select(columns)
        .or("category.is.null,category.neq.Packages")
        .order("name", { ascending: true });
      if (!includeHidden) request = request.eq("active", true);
      return request;
    };

    let { data, error } = await listAccessories(
      `${BASE_COLUMNS}, length_cm, width_cm, height_cm, kinesis_names`
    );
    // Before the dispatch dimension migration, the list works without them.
    if (error && isMissingDispatchColumns(error)) {
      ({ data, error } = await listAccessories(BASE_COLUMNS));
    }
    if (error) throw error;

    return { ok: true, rows: data || [] };
  }
);
