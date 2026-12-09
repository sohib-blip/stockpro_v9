import { apiRoute } from "@/lib/api/route";
import { syncNrdForEveryone } from "@/lib/nrd-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Daily after 17:00 Belgian time: stops every forgotten NRD task at 17:00 and
// records the scheduled tasks of the day, even when nobody opened StockPro.
export const GET = apiRoute(
  { access: "cron", failure: "NRD upkeep failed" },
  async ({ db }) => {
    await syncNrdForEveryone(db);
    return { ok: true };
  }
);
