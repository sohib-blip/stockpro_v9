import { apiRoute } from "@/lib/api/route";
import { mergeDashboardBinRows } from "@/lib/dashboard-bin-rows";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Device stock per bin, for the Dashboard and the modules that pick a device.
export const GET = apiRoute(
  {
    access: [
      "can_dashboard",
      "can_inbound",
      "can_transfer",
      "can_labels",
      "can_bins",
      "can_supply",
    ],
    failure: "Device stock could not be loaded",
  },
  async ({ db }) => {
    const [
      { data: activeBins, error: binsError },
      { data: stockRows, error: stockError },
    ] = await Promise.all([
      db.from("bins").select("id,name,min_stock").eq("active", true).order("name"),
      db.from("dashboard_bins_view").select("*"),
    ]);
    const error = binsError || stockError;
    if (error) throw error;

    return { ok: true, rows: mergeDashboardBinRows(activeBins ?? [], stockRows ?? []) };
  }
);
