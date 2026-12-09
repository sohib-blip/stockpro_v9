import { apiRoute } from "@/lib/api/route";
import { mergeDashboardInventoryRows } from "@/lib/dashboard-inventory-rows";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dashboard: accessory and packaging stock with their KPIs.
export const GET = apiRoute(
  { access: ["can_dashboard"], failure: "Accessory stock could not be loaded" },
  async ({ db }) => {
    const [
      { data: accessories, error: accessoriesError },
      { data: packaging, error: packagingError },
    ] = await Promise.all([
      db
        .from("accessory_bins")
        .select("id,name,category,current_stock,minimum_stock,active")
        .eq("active", true),
      db
        .from("packaging_types")
        .select(
          "id,code,name,length_cm,width_cm,height_cm,on_hand_stock,reserved_stock,minimum_stock,active"
        )
        .eq("active", true),
    ]);
    const error = accessoriesError || packagingError;
    if (error) throw error;

    const rows = mergeDashboardInventoryRows(accessories || [], packaging || []);

    return {
      ok: true,
      rows,
      kpis: {
        total_accessories: rows.length,
        total_qty: rows.reduce((total, row) => total + row.current_stock, 0),
        low_stock: rows.filter((row) => row.status === "LOW").length,
        empty_stock: rows.filter((row) => row.status === "EMPTY").length,
      },
    };
  }
);
