import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dashboard: the 50 latest movements.
export const GET = apiRoute(
  { access: ["can_dashboard"], failure: "Recent activity could not be loaded" },
  async ({ db }) => {
    const { data, error } = await db
      .from("dashboard_activity")
      .select("type,device,qty,created_at,box_code,from_floor,to_floor")
      .order("created_at", { ascending: false })
      .limit(50);
    if (error) throw error;

    return { ok: true, rows: data ?? [] };
  }
);
