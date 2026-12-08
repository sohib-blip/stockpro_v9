import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";

const schema = z.object({
  id: z.string().uuid(),
});

// Inventory Setup > Accessories: delete an accessory.
export const POST = apiRoute(
  { access: ["can_bins"], body: schema, failure: "Delete failed" },
  async ({ body, db }) => {
    const { error } = await db.from("accessory_bins").delete().eq("id", body.id);
    if (error) throw error;

    return { ok: true };
  }
);
