import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dashboard: the boxes of one device bin.
export const GET = apiRoute(
  {
    access: ["can_dashboard"],
    query: z.object({ device_id: z.string().min(1) }),
    invalid: "Missing device_id",
    failure: "Device details could not be loaded",
  },
  async ({ query, db }) => {
    const { data, error } = await db
      .from("dashboard_drilldown_view")
      .select("*")
      .eq("device_id", query.device_id)
      .order("box_code");
    if (error) throw error;

    return { ok: true, rows: data ?? [] };
  }
);
