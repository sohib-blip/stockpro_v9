import { apiRoute } from "@/lib/api/route";
import { mergeReturnDeviceOptions } from "@/lib/returns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Customer Returns: the devices a return can be reported as.
export const GET = apiRoute(
  { access: ["can_returns"], failure: "Unable to load return devices" },
  async ({ db }) => {
    const { data, error } = await db
      .from("bins")
      .select("name")
      .order("name", { ascending: true });
    if (error) throw error;

    return {
      ok: true,
      devices: mergeReturnDeviceOptions((data || []).map((row) => String(row.name || ""))),
    };
  }
);
