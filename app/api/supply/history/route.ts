import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const fetchCache = "force-no-store";

// Supply: the status changes of one order.
export const GET = apiRoute(
  {
    access: ["can_supply"],
    query: z.object({ id: z.string().trim().min(1) }),
    invalid: "Missing supply id",
    failure: "Supply history failed",
  },
  async ({ query, db }) => {
    const { data, error } = await db
      .from("supply_status_history")
      .select(
        `
          id,
          supply_id,
          status,
          tracking_number,
          failed_reason,
          changed_by,
          changed_by_id,
          created_at
        `
      )
      .eq("supply_id", query.id)
      .order("created_at", { ascending: true });
    if (error) throw error;

    return Response.json(
      { ok: true, rows: data ?? [] },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
          Pragma: "no-cache",
          Expires: "0",
        },
      }
    );
  }
);
