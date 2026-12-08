import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Dispatch Planning > History: the latest batches, or one batch.
export const GET = apiRoute(
  {
    access: ["can_outbound"],
    query: z.object({ id: z.preprocess((value) => value || undefined, z.string().uuid().optional()) }),
    invalid: "Invalid dispatch batch.",
    failure: "Dispatch history could not be loaded.",
  },
  async ({ query, db }) => {
    if (query.id) {
      const { data, error } = await db
        .from("dispatch_batches")
        .select("*")
        .eq("id", query.id)
        .maybeSingle();
      if (error) throw error;
      if (!data) {
        return Response.json(
          { ok: false, error: "Dispatch batch not found." },
          { status: 404 }
        );
      }
      return Response.json({ ok: true, row: data });
    }

    const { data, error } = await db
      .from("dispatch_batches")
      .select(
        "id,source_filename,source_generated_at,status,order_count,line_count,total_packages,package_usage,actor_email,confirmed_at,undone_at,undone_by_email"
      )
      .order("confirmed_at", { ascending: false })
      .limit(100);
    if (error) throw error;
    return Response.json({ ok: true, rows: data || [] });
  }
);
