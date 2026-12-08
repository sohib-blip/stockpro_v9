import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Active accessories (packages excluded).
export const GET = apiRoute(
  { access: ["can_accessories"], failure: "Accessories could not be loaded" },
  async ({ db }) => {
    const { data, error } = await db
      .from("accessory_bins")
      .select("*")
      .eq("active", true)
      .or("category.is.null,category.neq.Packages")
      .order("name");
    if (error) throw error;

    return { ok: true, rows: data || [] };
  }
);
