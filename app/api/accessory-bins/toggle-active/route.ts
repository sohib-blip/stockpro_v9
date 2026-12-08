import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";

const schema = z.object({
  id: z.string().uuid(),
  active: z.boolean(),
});

// Inventory Setup > Accessories: show or hide an accessory.
export const POST = apiRoute(
  { access: ["can_bins"], body: schema, failure: "Toggle failed" },
  async ({ body, db }) => {
    const { error } = await db
      .from("accessory_bins")
      .update({ active: body.active })
      .eq("id", body.id);
    if (error) throw error;

    return { ok: true };
  }
);
