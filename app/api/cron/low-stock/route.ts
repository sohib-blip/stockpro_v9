import { apiFailure, apiRoute } from "@/lib/api/route";
import { areLowStockEmailsEnabled } from "@/lib/cron/lowStockPolicy";
import { buildLowStockEmail } from "@/lib/cron/lowStockEmail";

// Daily: workload-budget upkeep, then low-stock emails (production only).
export const GET = apiRoute(
  { access: "cron", failure: "Low stock check failed" },
  async ({ db: supabase }) => {
    const { error: maintenanceError } = await supabase.rpc(
      "run_workload_maintenance"
    );

    if (maintenanceError) {
      return apiFailure(500, "Security maintenance failed");
    }

    const emailEnabled = areLowStockEmailsEnabled(
      process.env.ENABLE_LOW_STOCK_EMAILS,
      process.env.VERCEL_ENV
    );

    if (!emailEnabled) {
      return Response.json({
        ok: true,
        skipped: true,
        reason: "low-stock emails disabled for this environment",
      });
    }

    // emails
    const { data: subs } = await supabase
      .from("alert_subscribers")
      .select("email")
      .eq("is_enabled", true);

    if (!subs || subs.length === 0) {
      return Response.json({ ok: true, reason: "no subscribers" });
    }

    // Use the exact same min-stock values and stock calculation as Dashboard.
    const { data: summary, error: summaryError } = await supabase
      .from("dashboard_bins_view")
      .select("device,imei_count,min_stock,stock_status")
      .eq("stock_status", "low");

    if (summaryError) throw summaryError;

    const low = summary || [];

    if (low.length === 0) {
      return Response.json({ ok: true, reason: "no low stock" });
    }

    const email = buildLowStockEmail(low);

    const resend = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: "StockPro <alerts@stockpro.app>",
        to: subs.map((s) => s.email),
        subject: email.subject,
        html: email.html,
        text: email.text,
      }),
    });

    if (!resend.ok) {
      return apiFailure(502, "Unable to send low-stock alerts");
    }

    return Response.json({ ok: true, low: low.length });
  }
);
