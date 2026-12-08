import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dashboard: devices received and shipped per model.
export const GET = apiRoute(
  { access: ["can_dashboard"], failure: "Device flow could not be loaded" },
  async ({ db }) => {
    const { data, error } = await db
      .from("dashboard_device_flow")
      .select("device,total_in,total_out")
      .order("device");
    if (error) throw error;

    return { ok: true, rows: data ?? [] };
  }
);
