import { apiRoute } from "@/lib/api/route";
import { mergeDashboardBinRows } from "@/lib/dashboard-bin-rows";
import {
  buildDashboardStockAlerts,
  mergeDashboardInventoryRows,
} from "@/lib/dashboard-inventory-rows";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dashboard: the KPI cards.
export const GET = apiRoute(
  { access: ["can_dashboard"], failure: "Dashboard summary could not be loaded" },
  async ({ db }) => {
    const [
      { count: totalImei, error: itemsError },
      { data: activeBins, error: binsError },
      { data: stockRows, error: stockError },
      { data: accessories, error: accessoriesError },
      { data: packaging, error: packagingError },
    ] = await Promise.all([
      db.from("items").select("*", { count: "exact", head: true }).eq("status", "IN"),
      db.from("bins").select("id,name,min_stock").eq("active", true),
      db.from("dashboard_bins_view").select("*"),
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

    const error =
      itemsError ||
      binsError ||
      stockError ||
      accessoriesError ||
      packagingError;
    if (error) throw error;

    const binsRows = mergeDashboardBinRows(activeBins ?? [], stockRows ?? []);
    const inventoryRows = mergeDashboardInventoryRows(
      accessories ?? [],
      packaging ?? []
    );
    const stockAlerts = buildDashboardStockAlerts(binsRows, inventoryRows);
    const totalBoxes =
      binsRows.reduce((sum, row) => sum + row.boxes_count, 0);

    return {
      ok: true,
      kpis: {
        total_bins: binsRows.length,
        total_boxes: totalBoxes,
        total_imei: totalImei ?? 0,
        alerts: stockAlerts.length,
      },
    };
  }
);
