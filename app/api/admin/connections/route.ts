import { z } from "zod";
import { apiRoute } from "@/lib/api/route";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  page: z.coerce.number().int().min(1).max(10000).default(1),
  days: z.coerce.number().int().refine((value) => [7, 30, 90].includes(value)).default(30),
  status: z.enum(["all", "successful", "failed", "takeover"]).default("all"),
  search: z.string().trim().max(120).default(""),
});

const PAGE_SIZE = 50;

// Empty filters count as absent (their defaults apply).
const filtersSchema = z.preprocess(
  (value) =>
    Object.fromEntries(
      Object.entries(value as Record<string, string>).filter(([, item]) => item !== "")
    ),
  querySchema
);

// Admin > Connections: sign-in attempts with their summary.
export const GET = apiRoute(
  {
    access: ["can_admin"],
    query: filtersSchema,
    invalid: "Invalid connection log filters",
    failure: "Unable to load connection events",
  },
  async ({ query, db }) => {
    const { page, days, status, search } = query;
    const from = (page - 1) * PAGE_SIZE;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

    let eventsQuery = db
      .from("connection_events")
      .select(
        "id,user_id,email,successful,failure_reason,takeover,ip_address,country_code,region,city,device,browser,operating_system,created_at",
        { count: "exact" }
      )
      .gte("created_at", since)
      .order("created_at", { ascending: false });

    if (status === "successful") eventsQuery = eventsQuery.eq("successful", true);
    if (status === "failed") eventsQuery = eventsQuery.eq("successful", false);
    if (status === "takeover") eventsQuery = eventsQuery.eq("takeover", true);
    if (search) {
      const safeSearch = search.replace(/[%_*,()]/g, "");
      if (safeSearch) eventsQuery = eventsQuery.ilike("email", `%${safeSearch}%`);
    }

    const summaryQuery = (field?: "successful" | "takeover", value = true) => {
      let query = db
        .from("connection_events")
        .select("id", { count: "exact", head: true })
        .gte("created_at", since);
      if (field) query = query.eq(field, value);
      return query;
    };

    const [events, attempts, successful, failed, takeovers] = await Promise.all([
      eventsQuery.range(from, from + PAGE_SIZE - 1),
      summaryQuery(),
      summaryQuery("successful", true),
      summaryQuery("successful", false),
      summaryQuery("takeover", true),
    ]);

    const error =
      events.error || attempts.error || successful.error || failed.error || takeovers.error;
    if (error) throw error;

    return Response.json(
      {
        ok: true,
        events: events.data ?? [],
        page,
        page_size: PAGE_SIZE,
        total: events.count ?? 0,
        summary: {
          attempts: attempts.count ?? 0,
          successful: successful.count ?? 0,
          failed: failed.count ?? 0,
          takeovers: takeovers.count ?? 0,
        },
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
);
