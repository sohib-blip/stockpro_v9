import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dashboard: devices shipped this month per model.
export const GET = apiRoute(
  { access: ["can_dashboard"], failure: "Sales data could not be loaded" },
  async ({ db }) => {
    const { data, error } = await db
      .from("dashboard_sales_month")
      .select("device,total_out")
      .order("total_out", { ascending: false });
    if (error) throw error;

    return { ok: true, rows: data ?? [] };
  }
);
