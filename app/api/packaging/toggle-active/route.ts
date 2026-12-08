import { apiFailure, apiRoute } from "@/lib/api/route";
import { packagingToggleSchema } from "@/lib/packaging-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Inventory Setup > Packaging Inventory: show or hide a packaging format.
export const POST = apiRoute(
  {
    access: ["can_bins"],
    body: packagingToggleSchema,
    invalid: "Invalid packaging visibility request",
    failure: "Packaging visibility could not be updated",
  },
  async ({ body, identity, db }) => {
    const { data, error } = await db
      .from("packaging_types")
      .update({
        active: body.active,
        updated_at: new Date().toISOString(),
        updated_by_id: identity.userId,
        updated_by_email: identity.email,
      })
      .eq("id", body.id)
      .select("id,name,active")
      .maybeSingle();

    if (error) throw error;
    if (!data) return apiFailure(404, "Packaging format not found");

    return { ok: true, row: data };
  }
);
