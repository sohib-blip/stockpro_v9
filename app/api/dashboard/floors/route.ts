import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dashboard: stock per floor and device.
export const GET = apiRoute(
  { access: ["can_dashboard"], failure: "Floors could not be loaded" },
  async ({ db }) => {
    const { data, error } = await db
      .from("dashboard_floors_view")
      .select("*")
      .order("floor")
      .order("device");
    if (error) throw error;

    return { ok: true, rows: data ?? [] };
  }
);
