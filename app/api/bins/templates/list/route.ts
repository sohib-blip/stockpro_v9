import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { apiRoute } from "@/lib/api/route";
import { readAllPages, rowsOrThrow } from "@/lib/supabase/read-all-pages";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

async function loadRuleCounts(supabase: SupabaseClient) {
  const data = await readAllPages((from, to) =>
    supabase
      .from("device_accessory_templates")
      .select("id, device_id")
      .order("id", { ascending: true })
      .range(from, to)
      .then(rowsOrThrow)
  );

  const counts: Record<string, number> = {};
  for (const row of data) {
    const deviceId = String((row as { device_id: string }).device_id);
    counts[deviceId] = (counts[deviceId] || 0) + 1;
  }
  return counts;
}

// The device, active accessories, this device's rules and every rule count.
function loadDeviceRules(supabase: SupabaseClient, deviceId: string) {
  return Promise.all([
    supabase.from("bins").select("id, name").eq("id", deviceId).single(),

    readAllPages((from, to) =>
      supabase
        .from("accessory_bins")
        .select("id, name")
        .eq("active", true)
        .order("name")
        .order("id")
        .range(from, to)
        .then(rowsOrThrow)
    ),

    readAllPages((from, to) =>
      supabase
        .from("device_accessory_templates")
        .select("id, device_id, accessory_bin_id, quantity, per_devices, per_order, created_at")
        .eq("device_id", deviceId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to)
        .then(rowsOrThrow)
    ),

    loadRuleCounts(supabase).catch(() => null),
  ]);
}

// Inventory Setup > Automatic Accessory Rules.
export const GET = apiRoute(
  {
    access: ["can_bins"],
    query: z.object({ device_id: z.string().optional() }),
    failure: "Automatic accessory rules could not be loaded",
  },
  async ({ query: { device_id: deviceId }, db }) => {
    // Without a device, only the number of rules per device bin is returned.
    if (!deviceId) return { ok: true, rule_counts: await loadRuleCounts(db) };

    const [{ data: device }, accessories, templates, ruleCounts] =
      await loadDeviceRules(db, deviceId);

    const accessoryMap = new Map(accessories.map((a) => [a.id, a]));

    const templatesWithAccessories = templates.map((t) => ({
      ...t,
      accessory_bins: accessoryMap.get(t.accessory_bin_id) || null,
    }));

    return {
      ok: true,
      device,
      accessories,
      templates: templatesWithAccessories,
      rule_counts: ruleCounts,
    };
  }
);
