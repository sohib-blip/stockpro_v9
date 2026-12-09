import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const runtime = "nodejs";

const schema = z.object({
  id: z.string().uuid(),
});

// Inventory Setup > Automatic Accessory Rules: delete a rule.
export const POST = apiRoute(
  { access: ["can_bins"], body: schema, failure: "Delete template failed" },
  async ({ body, db }) => {
    const { error } = await db
      .from("device_accessory_templates")
      .delete()
      .eq("id", body.id);
    if (error) throw error;

    return { ok: true };
  }
);
