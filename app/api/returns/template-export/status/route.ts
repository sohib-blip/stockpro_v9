import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Customer Returns: how many returns wait for the customer template.
export const GET = apiRoute(
  { access: ["can_returns"], failure: "Return export status failed" },
  async ({ db }) => {
    const { count, error } = await db
      .from("return_records")
      .select("id", { count: "exact", head: true })
      .is("template_exported_at", null);
    if (error) throw error;

    return Response.json(
      { ok: true, pending: Number(count || 0) },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
);
