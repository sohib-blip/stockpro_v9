import { apiRoute } from "@/lib/api/route";
import { loadSupplyOrdersWithItems } from "@/lib/supply-orders";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

// Supply: the orders.
export const GET = apiRoute(
  {
    access: ["can_supply"],
    failure: "Supply list failed",
  },
  async ({ db }) => {
    const rows = await loadSupplyOrdersWithItems(db);

    return Response.json(
      {
        ok: true,
        rows,
      },
      {
        headers: {
          "Cache-Control":
            "no-store, no-cache, must-revalidate, proxy-revalidate",
          Pragma: "no-cache",
          Expires: "0",
        },
      }
    );
  }
);
