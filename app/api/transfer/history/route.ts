import { apiRoute } from "@/lib/api/route";
import {
  readAllPages,
  readInChunks,
  rowsOrThrow,
} from "@/lib/supabase/read-all-pages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Stock Transfers: past transfers.
export const GET = apiRoute(
  {
    access: ["can_transfer"],
    failure: "Transfer history failed",
  },
  async ({ db }) => {
    // Include the destination floor in transfer history (every transfer).
    const data = await readAllPages((from, to) =>
      db
        .from("movements")
        .select("created_at, actor, box_id, to_floor")
        .eq("type", "TRANSFER")
        .order("created_at", { ascending: false })
        .order("movement_id", { ascending: false })
        .range(from, to)
        .then(rowsOrThrow)
    );

    if (data.length === 0) {
      return new Response(
        JSON.stringify({ ok: true, rows: [] }),
        {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
          },
        }
      );
    }

    const boxes = await readInChunks(
      data.map((d) => d.box_id).filter(Boolean),
      (ids) =>
        db.from("boxes").select("id, box_code").in("id", ids).then(rowsOrThrow)
    );

    const boxMap = new Map(
      boxes.map((b) => [b.id, b])
    );

    const rows = data.map((row) => ({
      created_at: row.created_at,
      actor: row.actor,
      boxes: {
        box_code: boxMap.get(row.box_id)?.box_code || "-",
        floor: row.to_floor || "-",
      },
    }));

    return new Response(
      JSON.stringify({
        ok: true,
        rows,
      }),
      {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        },
      }
    );
  }
);
