import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  RETURN_STATUS_VALUES,
  extractReturnImeis,
  matchReturnDeviceOption,
  mergeReturnDeviceOptions,
  returnRequiresCanonicalItem,
} from "@/lib/returns";
import { hiddenErrorMessage } from "@/lib/api-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const returnPreviewSchema = z
  .object({
    imeisText: z.string().max(25_000).optional().default(""),
    lines: z
      .array(
        z.object({
          imei: z.string().regex(/^\d{15}$/),
          reported_device: z.string().trim().max(200).nullish(),
        })
      )
      .max(500)
      .optional(),
    return_status: z.enum(RETURN_STATUS_VALUES),
    reported_device: z.string().trim().max(200).nullish(),
  })
  .superRefine((command, context) => {
    if (!command.imeisText.trim() && !command.lines?.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["lines"],
        message: "At least one returned IMEI is required",
      });
    }
  });

// Columns read from items with the box and device (bin) they were last in.
type ReturnItemRow = {
  item_id: string;
  imei: string;
  status: string;
  box_id: string | null;
  device_id: string | null;
  boxes: {
    box_code: string;
    floor: string | null;
    bins: { name: string } | null;
  } | null;
};

type ValidReturn = {
  item_id: string | null;
  imei: string;
  device_id?: string | null;
  device: string | null | undefined;
  reported_device: string | null | undefined;
  previous_box: string;
  previous_floor: string;
  return_status: string;
  stock_action: "added_to_stock" | "no_stock_change";
  inventory_match: "known" | "unknown";
};

export async function POST(req: Request) {
  try {
    const parsed = returnPreviewSchema.safeParse(
      await req.json().catch(() => null)
    );
    if (!parsed.success) {
      return NextResponse.json(
        { ok: false, error: "Invalid return preview" },
        { status: 400 }
      );
    }

    const submittedLines = parsed.data.lines?.length
      ? parsed.data.lines.map((line) => ({
          imei: line.imei,
          reported_device: line.reported_device?.trim() || null,
        }))
      : extractReturnImeis(parsed.data.imeisText).map((imei) => ({
          imei,
          reported_device: parsed.data.reported_device?.trim() || null,
        }));
    const imeis = submittedLines.map((line) => line.imei);

    if (imeis.length === 0) {
      return NextResponse.json({ ok: false, error: "No valid IMEIs found" }, { status: 400 });
    }

    if (imeis.length > 500) {
      return NextResponse.json(
        { ok: false, error: "A maximum of 500 IMEIs can be returned at once" },
        { status: 400 }
      );
    }

    if (new Set(imeis).size !== imeis.length) {
      return NextResponse.json(
        {
          ok: false,
          error: "Each IMEI can appear only once in the same return",
        },
        { status: 400 }
      );
    }

    const reportedDeviceByImei = new Map<string, string>();
    if (parsed.data.return_status !== "available") {
      const { data: bins, error: binsError } = await supabase
        .from("bins")
        .select("name")
        .order("name", { ascending: true });
      if (binsError) throw binsError;

      const options = mergeReturnDeviceOptions(
        (bins || []).map((bin) => String(bin.name || ""))
      );
      for (const line of submittedLines) {
        const reportedDevice = matchReturnDeviceOption(
          line.reported_device || parsed.data.reported_device || "",
          options
        );
        if (!reportedDevice) {
          return NextResponse.json(
            {
              ok: false,
              error: `Select a valid device for IMEI ${line.imei}`,
            },
            { status: 400 }
          );
        }
        reportedDeviceByImei.set(line.imei, reportedDevice);
      }
    }

    const { data, error } = await supabase
      .from("items")
      .select(`
        item_id,
        imei,
        status,
        box_id,
        device_id,
        boxes (
          box_code,
          floor,
          bins (
            name
          )
        )
      `)
      .in("imei", imeis)
      // Typing only: boxes and bins are many-to-one, so PostgREST returns objects.
      .overrideTypes<ReturnItemRow[], { merge: false }>();

    if (error) throw error;

    const foundMap = new Map((data || []).map((x) => [String(x.imei), x]));

    const valid_returns: ValidReturn[] = [];
    const already_in_stock: string[] = [];
    const unknown_imeis: string[] = [];

    for (const imei of imeis) {
      const item = foundMap.get(imei);

      if (!item) {
        if (returnRequiresCanonicalItem(parsed.data.return_status)) {
          unknown_imeis.push(imei);
          continue;
        }

        valid_returns.push({
          item_id: null,
          imei,
          device: reportedDeviceByImei.get(imei),
          reported_device: reportedDeviceByImei.get(imei),
          previous_box: "",
          previous_floor: "",
          return_status: parsed.data.return_status,
          stock_action: "no_stock_change",
          inventory_match: "unknown",
        });
        continue;
      }

      if (String(item.status).toUpperCase() === "IN") {
        already_in_stock.push(imei);
        continue;
      }

      if (String(item.status).toUpperCase() === "OUT") {
        valid_returns.push({
          item_id: item.item_id,
          imei: item.imei,
          device_id: item.device_id,
          device:
            reportedDeviceByImei.get(imei) ||
            item.boxes?.bins?.name ||
            item.device_id,
          reported_device: reportedDeviceByImei.get(imei) || null,
          previous_box: item.boxes?.box_code || "",
          previous_floor: item.boxes?.floor || "",
          return_status: parsed.data.return_status,
          stock_action:
            parsed.data.return_status === "available"
              ? "added_to_stock"
              : "no_stock_change",
          inventory_match: "known",
        });
      }
    }

    const breakdown: Record<string, number> = {};
    for (const item of valid_returns) {
      // Same key as indexing with the value itself (a missing device counts as "undefined").
      const key = String(item.device);
      breakdown[key] = (breakdown[key] || 0) + 1;
    }

    const reportedDevices = Array.from(
      new Set(reportedDeviceByImei.values())
    );

    return NextResponse.json({
      ok: true,
      total_scanned: imeis.length,
      valid_returns,
      already_in_stock,
      unknown_imeis,
      return_status: parsed.data.return_status,
      reported_device:
        reportedDevices.length === 1 ? reportedDevices[0] : null,
      device_count: Object.keys(breakdown).length,
      stock_action:
        parsed.data.return_status === "available"
          ? "added_to_stock"
          : "no_stock_change",
      breakdown: Object.entries(breakdown).map(([device, qty]) => ({ device, qty })),
    });
  } catch (e) {
    return NextResponse.json(
      {
        ok: false,
        error: hiddenErrorMessage(
          "API /api/returns/preview failed:",
          e,
          "Return preview failed"
        ),
      },
      { status: 500 }
    );
  }
}
