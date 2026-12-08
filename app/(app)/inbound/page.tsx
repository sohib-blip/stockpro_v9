"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createSupabaseBrowserClient } from "@/lib/supabase/client";
import { useAccess } from "@/components/AccessProvider";
import { parseVendorExcel } from "@/lib/inbound/parsers";
import {
  isBlockingRejection,
  toDeviceMatchList,
  type ParseOk,
  type ParsedLabel,
  type RejectedRow,
} from "@/lib/inbound/vendorParser";
import { apiFetch, downloadApiFile } from "@/lib/apiFetch";
import ProcessFeedback, { type ProcessFeedbackKind } from "@/components/ProcessFeedback";
import { isDeviceId, isMatrixIqBin, noDeviceIdsMessage } from "@/lib/device-serials";
import { includedAccessoryLines, type InboundAccessoryRule } from "@/lib/inbound-accessories";
import IncludedAccessoriesPreview from "@/components/IncludedAccessoriesPreview";
import { errorMessage } from "@/lib/error-message";

type Vendor = "teltonika" | "quicklink" | "digitalmatter" | "truster";
type HistoryFilter = "all" | "excel" | "manual";

type HistoryRow = {
  batch_id: string;
  created_at: string;
  actor: string;
  vendor: string;
  source: string;
  shipment_ref?: string;
  qty_imeis: number;
  qty_boxes: number;
};

type DeviceRow = {
  device_id: string;
  device: string;
};

type InboundBatchSummary = {
  imported: number;
  skipped: number;
  boxesCreated?: number;
  boxesReused?: number;
  accessories?: Array<{ accessory: string; qty: number }>;
};

// A parsed spreadsheet with the checks this page adds before showing it.
type ExcelPreview = Omit<ParseOk, "labels"> & {
  labels: Array<ParsedLabel & { floor?: string }>;
  devices_found?: string[];
  unknown_bins_preview?: string[];
  box_breakdown?: Array<{ box_no: string; imeis: number; device: string }>;
  stock_check?: { total: number; existing: number; new: number };
  new_devices_by_bin?: Record<string, number>;
};

// Response of /api/inbound/manual-preview (stored only when ok).
type ManualPreview = {
  ok: boolean;
  bin_id: string;
  bin_name: string;
  box_code: string;
  floor: string;
  total_scanned: number;
  valid_new: number;
  duplicates: number;
  duplicate_list: string[];
  preview_imeis: string[];
};

const REJECTED_ROWS_SHOWN = 50;

function rejectedRowReason(row: RejectedRow) {
  switch (row.reason) {
    case "invalid_imei": {
      const digits = row.value.replace(/\D/g, "").length;
      if (digits === 0) return "Invalid IMEI: no digits";
      return `Invalid IMEI: ${digits} ${digits === 1 ? "digit" : "digits"} instead of 15`;
    }
    case "missing_imei":
      return "Missing IMEI";
    case "missing_box":
      return "Missing box number";
    case "missing_device":
      return "Missing device name above the box";
    case "duplicate_imei":
      return `Duplicate IMEI (already on row ${row.first_row})`;
  }
}

function rejectedRowsBlockedText(count: number) {
  return `Import blocked: ${count} ${count === 1 ? "row" : "rows"} rejected`;
}

// Spreadsheet rows the parser could not import, with what it read and why.
function RejectedRowsTable({ rows }: { rows: RejectedRow[] }) {
  const shown = rows.slice(0, REJECTED_ROWS_SHOWN);
  return (
    <>
      <table className="mt-2 w-full text-left text-xs">
        <thead>
          <tr>
            <th className="pr-3 font-semibold">Row</th>
            <th className="pr-3 font-semibold">Value read</th>
            <th className="font-semibold">Reason</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((row, index) => (
            <tr key={`${row.row}-${index}`}>
              <td className="pr-3 align-top">{row.row}</td>
              <td className="pr-3 align-top font-mono break-all">{row.value || "—"}</td>
              <td className="align-top">{rejectedRowReason(row)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown.length && (
        <div className="mt-1 text-xs">{`+${rows.length - shown.length} more`}</div>
      )}
    </>
  );
}

// "+10 HARDWIRED Cable for CV200" for each accessory added with the devices.
function addedAccessoriesText(accessories?: Array<{ accessory: string; qty: number }>) {
  return (accessories || [])
    .map((line) => `+${line.qty} ${String(line.accessory).split("\t")[0].trim()}`)
    .join(", ");
}

function normName(s: unknown) {
  return String(s ?? "").trim().toLowerCase();
}

export default function InboundPage() {
  const supabase = useMemo(() => createSupabaseBrowserClient(), []);
  const { user: accessUser } = useAccess();

  const [actor, setActor] = useState("unknown");
  const [actorId, setActorId] = useState<string>("");

  // Excel import
  const [vendor, setVendor] = useState<Vendor>("teltonika");
  const [file, setFile] = useState<File | null>(null);
  const [floor, setFloor] = useState("00");
  const [busy, setBusy] = useState(false);
  const [busyText, setBusyText] = useState<string>("");
  const [result, setResult] = useState<ExcelPreview | null>(null);
  const [err, setErr] = useState("");

  // History
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>("all");
  const [search, setSearch] = useState("");
  const [shipmentRef, setShipmentRef] = useState("");
const [page, setPage] = useState(1);

  // Labels after confirm
  const [lastBatchId, setLastBatchId] = useState<string>("");
  const [lastBatchSummary, setLastBatchSummary] =
    useState<InboundBatchSummary | null>(null);

  // Devices list (for manual dropdown) => NOW BINS
  const [devices, setDevices] = useState<DeviceRow[]>([]);

  // Accessories delivered with each device model (Inventory Setup > Included
  // at inbound) and the preview lines unticked by the user.
  const [includedRules, setIncludedRules] = useState<InboundAccessoryRule[]>([]);
  const [skippedIncluded, setSkippedIncluded] = useState<string[]>([]);

  // Map "bin name" -> "bin id" (used for Excel confirm)
  const [binNameToId, setBinNameToId] = useState<Record<string, string>>({});

  // Manual import
  const [manualDevice, setManualDevice] = useState<string>(""); // NOW = bin_id
  const [manualBox, setManualBox] = useState<string>("");
  const [manualFloor, setManualFloor] = useState<string>("00");
  const [manualImeis, setManualImeis] = useState<string>("");

  const [manualPreview, setManualPreview] = useState<ManualPreview | null>(null);
  const [manualReadyToImport, setManualReadyToImport] = useState(false);
  const [manualMsg, setManualMsg] = useState<string>("");
  const [manualMsgKind, setManualMsgKind] =
    useState<ProcessFeedbackKind>("error");
  const [inputMode, setInputMode] = useState<"manual" | "spreadsheet">("manual");
  const excelOperationIdRef = useRef<string | null>(null);
  const manualOperationIdRef = useRef<string | null>(null);
  const manualDeviceInputRef = useRef<HTMLSelectElement>(null);
  const manualBoxInputRef = useRef<HTMLInputElement>(null);
  const manualFloorInputRef = useRef<HTMLSelectElement>(null);
  const manualImeisInputRef = useRef<HTMLTextAreaElement>(null);

  // Zebra label size (default 105x155mm)
  const LABEL_W = 105;
  const LABEL_H = 155;

  function startBusy(text: string) {
    setBusy(true);
    setBusyText(text);
  }

  function stopBusy() {
    setBusy(false);
    setBusyText("");
  }

  function showManualError(message: string) {
    setManualMsgKind("error");
    setManualMsg(message);
  }

  function showManualInfo(message: string) {
    setManualMsgKind("info");
    setManualMsg(message);
  }

  function invalidateManualPreview() {
    setManualPreview(null);
    setManualReadyToImport(false);
    manualOperationIdRef.current = null;
  }

  useEffect(() => {
    (async () => {
      const res = await apiFetch(`/api/inbound/included-accessories?t=${Date.now()}`, { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (json?.ok) setIncludedRules(json.rules || []);
    })();
  }, []);

  function toggleIncluded(ruleId: string) {
    setSkippedIncluded((current) =>
      current.includes(ruleId) ? current.filter((id) => id !== ruleId) : [...current, ruleId]
    );
  }

  // The signed-in user is already loaded by AccessProvider.
  useEffect(() => {
    if (accessUser?.email) setActor(accessUser.email);
    if (accessUser?.id) setActorId(accessUser.id);
  }, [accessUser]);

  async function loadDevices() {
    const { data, error } = await supabase
      .from("bins")
      .select("id, name, active")
      .eq("active", true)
      .order("name", { ascending: true });

    if (!error) {
      const list = data || [];
      const mapped: DeviceRow[] = list.map((b) => ({
        device_id: String(b.id),
        device: String(b.name),
      }));
      setDevices(mapped);

      const map: Record<string, string> = {};
      for (const b of list) {
        map[normName(b.name)] = String(b.id);
      }
      setBinNameToId(map);

      if (mapped.length > 0) {
        setManualDevice((current) => current || mapped[0].device_id);
      }
    }
  }

  async function loadHistory() {
  setLoadingHistory(true);
  try {
    const res = await apiFetch(`/api/inbound/history?page=${page}`, {
      method: "GET",
      cache: "no-store",
      headers: {
        "Cache-Control": "no-cache",
      },
    });

    const json = await res.json();
    if (json.ok) setHistory(json.rows || []);
    else setHistory([]);
  } finally {
    setLoadingHistory(false);
  }
}

  useEffect(() => {
  loadHistory();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reload only when the history page changes
}, [page]);

useEffect(() => {
  loadDevices();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load once when the page opens
}, []);

  function fmtDateTime(iso: string) {
    try {
      return new Date(iso).toLocaleString("en-GB");
    } catch {
      return iso;
    }
  }

  // ========== EXCEL FLOW ==========
  async function parseExcel() {
    setErr("");
    setResult(null);
    setLastBatchId("");
    setLastBatchSummary(null);
    setManualPreview(null);
    setManualMsg("");
    excelOperationIdRef.current = null;

    if (!file) return setErr("Choose a file.");

    startBusy("Preparing spreadsheet preview…");
    try {
      const { data: bins, error: binsErr } = await supabase
        .from("bins")
        .select("id, name, active")
        .eq("active", true);

      if (binsErr) throw binsErr;

      // refresh map for Excel confirm
      const map: Record<string, string> = {};
      for (const b of bins || []) {
        map[normName(b.name)] = String(b.id);
      }
      setBinNameToId(map);

      // keep parser compatible
      const fakeDevices = (bins || []).map((b) => ({
        device_id: b.id,
        canonical_name: b.name,
        device: b.name,
        active: true,
        units_per_imei: 1,
      }));

      const deviceMatches = toDeviceMatchList(fakeDevices);

      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = parseVendorExcel(vendor, bytes, deviceMatches);

      if (parsed?.ok) {
        const preview: ExcelPreview = parsed;
        parsed.labels = parsed.labels.map((l) => ({
          ...l,
          floor,
        }));

        // Build preview details.
        const devicesFound = new Set<string>();

        // box_no -> { imeisCount, deviceName }
        const boxAgg: Record<string, { imeis: number; device: string }> = {};

        for (const l of parsed.labels || []) {
          const deviceName = String(l.device || "").trim();
          const boxNo = String(l.box_no || "").trim();
          const imeiCount = Array.isArray(l.imeis) ? l.imeis.length : 0;

          if (deviceName) devicesFound.add(deviceName);

          if (boxNo) {
            if (!boxAgg[boxNo]) {
              boxAgg[boxNo] = { imeis: 0, device: deviceName || "" };
            }
            boxAgg[boxNo].imeis += imeiCount;

            // Flag boxes that contain more than one device type.
            if (deviceName && boxAgg[boxNo].device && boxAgg[boxNo].device !== deviceName) {
              boxAgg[boxNo].device = "MULTI";
            } else if (deviceName && !boxAgg[boxNo].device) {
              boxAgg[boxNo].device = deviceName;
            }
          }
        }

        // Detect unknown bins directly in the preview.
        const unknownBins: string[] = [];
        for (const l of parsed.labels || []) {
          const deviceName = String(l.device || "").trim();
          const key = normName(deviceName);
          if (deviceName && !map[key]) unknownBins.push(deviceName);
        }

        preview.devices_found = Array.from(devicesFound);
        preview.unknown_bins_preview = Array.from(new Set(unknownBins));
        preview.box_breakdown = Object.entries(boxAgg)
          .map(([box_no, v]) => ({
            box_no,
            imeis: v.imeis,
            device: v.device,
          }))
          .sort((a, b) => a.box_no.localeCompare(b.box_no, undefined, { numeric: true }));

        const spreadsheetImeis = Array.from(
          new Set(
            (parsed.labels || []).flatMap((label) =>
              (label.imeis || [])
                .map((imei: unknown) => String(imei).replace(/\D/g, ""))
                .filter((imei: string) => imei.length === 15)
            )
          )
        ) as string[];
        const existingImeis = new Set<string>();

        for (let index = 0; index < spreadsheetImeis.length; index += 200) {
          const chunk = spreadsheetImeis.slice(index, index + 200);
          const { data: existingRows, error: existingError } = await supabase
            .rpc("check_existing_imeis", { requested_imeis: chunk });

          if (existingError) throw existingError;
          for (const row of existingRows || []) {
            existingImeis.add(String(row.imei));
          }
        }

        preview.stock_check = {
          total: spreadsheetImeis.length,
          existing: existingImeis.size,
          new: spreadsheetImeis.length - existingImeis.size,
        };

        // New devices per bin: accessories included at inbound follow them.
        const newDevicesByBin: Record<string, number> = {};
        const countedImeis = new Set<string>();
        for (const label of parsed.labels || []) {
          const binId = map[normName(String(label.device || "").trim())];
          if (!binId) continue;
          for (const raw of label.imeis || []) {
            const imei = String(raw).replace(/\D/g, "");
            if (imei.length !== 15 || existingImeis.has(imei) || countedImeis.has(imei)) continue;
            countedImeis.add(imei);
            newDevicesByBin[binId] = (newDevicesByBin[binId] || 0) + 1;
          }
        }
        preview.new_devices_by_bin = newDevicesByBin;
        setSkippedIncluded([]);
      }

      if (!parsed?.ok) {
        setErr(parsed?.error || "Parse failed");
        return;
      }

      setResult(parsed);
    } catch (e) {
      setErr(errorMessage(e, "Parse failed"));
    } finally {
      stopBusy();
    }
  }

  async function confirmExcelInbound() {
    if (!result?.ok) return;

    if (blockingRejectedRows.length > 0) {
      setErr(
        `${rejectedRowsBlockedText(blockingRejectedRows.length)}. Fix the supplier file, then run the preview again.`
      );
      return;
    }

    if (result.stock_check && result.stock_check.total > 0 && result.stock_check.new === 0) {
      const total = Number(result.stock_check.total);
      setErr(
        `Import blocked: all ${total} ${total === 1 ? "IMEI" : "IMEIs"} from this spreadsheet ${total === 1 ? "is" : "are"} already in stock. Nothing was imported and no history was created.`
      );
      return;
    }

    if (Array.isArray(result.unknown_devices) && result.unknown_devices.length > 0) {
      setErr(`Import blocked: unknown devices -> ${result.unknown_devices.join(", ")}`);
      return;
    }

    const missingBins: string[] = [];
    const labelsConverted = (result.labels || []).map((l) => {
      const name = normName(l.device);
      const bin_id = binNameToId[name];
      if (!bin_id) missingBins.push(l.device);

      return {
        device_id: bin_id || "",
        box_no: l.box_no,
        floor: l.floor || floor,
        imeis: l.imeis,
      };
    });

    if (missingBins.length > 0) {
      setErr(`Import blocked: bins not found -> ${Array.from(new Set(missingBins)).join(", ")}`);
      return;
    }

    startBusy("Importing…");
    setErr("");
    setManualMsg("");

    try {
      const operationId =
        excelOperationIdRef.current || crypto.randomUUID();
      excelOperationIdRef.current = operationId;
      const payload = {
        operation_id: operationId,
        labels: labelsConverted,
        actor,
        actor_id: actorId,
        vendor,
        shipment_ref: shipmentRef || null,
        skip_included_accessories: skippedIncluded,
      };

      const res = await apiFetch("/api/inbound/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const json = await res.json();

      if (!json.ok) {
        if (json.code === "ALL_IMEIS_ALREADY_IN_STOCK") {
          // The busy overlay blocks every other action, so the preview is still shown.
          setResult((current) => current && ({
            ...current,
            stock_check: {
              total: json.totals?.skipped_existing_imeis || 0,
              existing: json.totals?.skipped_existing_imeis || 0,
              new: 0,
            },
          }));
          setErr(json.error);
          return;
        }
        if (json.unknown_devices?.length) {
          setErr(`Import blocked: unknown devices -> ${json.unknown_devices.join(", ")}`);
          return;
        }
        throw new Error(json.error || "Confirm failed");
      }

      setLastBatchId(json.batch_id);
      setLastBatchSummary({
        imported: json.totals.inserted_imeis,
        skipped: json.totals.skipped_existing_imeis,
        boxesCreated: json.totals.created_boxes,
        boxesReused: json.totals.reused_boxes,
        accessories: json.included_accessories || [],
      });
      setResult(null);
      setFile(null);
      excelOperationIdRef.current = null;

      // Refresh history without reloading the page.
      await loadHistory();
    } catch (e) {
      setErr(errorMessage(e, "Confirm failed"));
    } finally {
      stopBusy();
    }
  }

  const excelTotals = result?.ok
    ? {
        boxes: result.labels.length,
        imeis: result.labels.reduce((a: number, l) => a + (l.imeis?.length || 0), 0),
      }
    : { boxes: 0, imeis: 0 };

  const hasUnknownExcelDevices =
    result?.ok && Array.isArray(result.unknown_devices) && result.unknown_devices.length > 0;
  const allExcelImeisAlreadyInStock =
    result?.ok && (result.stock_check?.total ?? 0) > 0 && result.stock_check?.new === 0;
  const rejectedRows = result?.ok ? result.rejected_rows || [] : [];
  const blockingRejectedRows = rejectedRows.filter(isBlockingRejection);
  const duplicateRows = rejectedRows.filter((row) => !isBlockingRejection(row));

  // ========== MANUAL FLOW ==========
  function extractManualImeis(text: string): string[] {
    const raw = text.split(/\s+/g).map((x) => x.trim()).filter(Boolean);
    const found: string[] = [];
    for (const token of raw) {
      const digits = token.replace(/\D/g, "");
      if (isDeviceId(digits)) found.push(digits);
    }
    return Array.from(new Set(found));
  }

  // MatrixIQ has no IMEI: its 12-digit serial numbers are scanned instead.
  function binNameOf(binId: string) {
    return devices.find((row) => row.device_id === binId)?.device;
  }

  async function previewManualImport() {
    setManualMsg("");
    setManualPreview(null);
    setLastBatchId("");
    setLastBatchSummary(null);
    setErr("");
    setResult(null);
    setManualReadyToImport(false);
    manualOperationIdRef.current = null;

    const selectedDevice = manualDeviceInputRef.current?.value ?? manualDevice;
    const selectedBox =
      manualBoxInputRef.current?.value.trim() ?? manualBox.trim();
    const selectedFloor = manualFloorInputRef.current?.value ?? manualFloor;
    const imeis = extractManualImeis(
      manualImeisInputRef.current?.value ?? manualImeis
    );

    if (!selectedDevice) return showManualError("Select a device.");
    if (!selectedBox) return showManualError("Enter a box number.");
    if (imeis.length === 0) return showManualError(noDeviceIdsMessage(binNameOf(selectedDevice)));

    startBusy("Preparing manual inbound preview…");
    try {
      const res = await apiFetch("/api/inbound/manual-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          device: selectedDevice,
          box_no: selectedBox,
          floor: selectedFloor,
          imeis,
        }),
      });

      const json = await res.json();

      if (!json.ok) {
  showManualError(json.error || "Manual preview failed");
  return;
}

setManualPreview(json);
setSkippedIncluded([]);
setManualReadyToImport(true);
setManualMsg("");
    } catch (e) {
      showManualError(errorMessage(e, "Manual preview failed"));
    } finally {
      stopBusy();
    }
  }

  async function confirmManualImport() {
    setManualMsg("");

    if (!manualReadyToImport) {
    return showManualError("Preview the inbound before confirming it.");
  }

    if (!manualPreview?.ok) return showManualError("No preview is available.");

    const imeisToInsert: string[] = manualPreview.preview_imeis || [];
    if (imeisToInsert.length === 0) return showManualError("Nothing to import. All IMEIs may already be in stock.");

    const previewDevice = String(manualPreview.bin_id || "");
    const previewBox = String(manualPreview.box_code || "");
    const previewFloor = String(manualPreview.floor || "");
    const currentDevice = manualDeviceInputRef.current?.value ?? manualDevice;
    const currentBox =
      manualBoxInputRef.current?.value.trim() ?? manualBox.trim();
    const currentFloor = manualFloorInputRef.current?.value ?? manualFloor;
    if (
      currentDevice !== previewDevice ||
      currentBox !== previewBox ||
      currentFloor !== previewFloor
    ) {
      invalidateManualPreview();
      return showManualError("Inbound details changed. Preview the inbound again before confirming.");
    }

    startBusy("Importing manual inbound…");
    try {
      const operationId =
        manualOperationIdRef.current || crypto.randomUUID();
      manualOperationIdRef.current = operationId;
      const res = await apiFetch("/api/inbound/manual-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation_id: operationId,
          device: previewDevice,
          box_no: previewBox,
          floor: previewFloor,
          imeis: imeisToInsert,
          shipment_ref: shipmentRef.trim() || null,
          skip_included_accessories: skippedIncluded,
          actor,
          actor_id: actorId,
        }),
      });

      const json = await res.json();

      if (!json.ok) {
        showManualError(json.error || "Manual confirmation failed");
        return;
      }

      if (json.inserted === 0) {
        showManualInfo(`Nothing was imported. Existing IMEIs skipped: ${json.skipped_existing || 0}.`);
        setManualPreview(null);
        return;
      }

      setLastBatchId(json.batch_id);

      setManualPreview(null);
      setManualImeis("");
      setManualBox("");
      manualOperationIdRef.current = null;

      const skipped = json.skipped_existing || 0;
      setLastBatchSummary({ imported: json.inserted, skipped, accessories: json.included_accessories || [] });
      setManualMsg("");

      // Refresh history without reloading the page.
      await loadHistory();
    } catch (e) {
      showManualError(errorMessage(e, "Manual confirmation failed"));
    } finally {
      stopBusy();
    }
  }

  // ========== HISTORY FILTER ==========
  const filteredHistory = history.filter((h) => {
  const vendor = (h.vendor || "").toLowerCase();
  const actor = (h.actor || "").toLowerCase();
  const ref = (h.shipment_ref || "").toLowerCase();
  const q = search.toLowerCase();

  const filterOk =
    historyFilter === "all" ||
    (historyFilter === "manual" && vendor === "manual") ||
    (historyFilter === "excel" && vendor !== "manual");

  const searchOk =
    !q ||
    actor.includes(q) ||
    vendor.includes(q) ||
    ref.includes(q);

  return filterOk && searchOk;
});

  return (
  <div className="prototype-page prototype-module-page inbound-prototype-page">
      {/* Global processing overlay */}
      {busy && (
        <div className="fixed inset-0 z-[999] bg-black/50 flex items-center justify-center p-4">
          <div className="rounded-2xl border border-slate-800 bg-slate-950 px-6 py-5 w-full max-w-sm">
            <div className="flex items-center gap-3">
              <div className="h-4 w-4 rounded-full border-2 border-slate-400 border-t-transparent animate-spin" />
              <div className="font-semibold text-sm text-slate-200">
                {busyText || "Working…"}
              </div>
            </div>
            <div className="text-xs text-slate-400 mt-2">
              Keep this tab open while processing.
            </div>
          </div>
        </div>
      )}

      {/* HEADER */}
      <div className="prototype-page-header">
        <div>
          <h1>Inbound Processing</h1>
          <p>
            Register received IMEIs, boxes and floors. Nothing changes until you confirm.
          </p>
        </div>
        <button
          type="button"
          className="prototype-button secondary"
          onClick={() => document.getElementById("inbound-history")?.scrollIntoView({ behavior: "smooth" })}
        >
          History &amp; exports
        </button>
      </div>

      <div className="prototype-stepper" aria-label="Inbound progress">
        <div className={`prototype-step ${!manualPreview && !result && !lastBatchId ? "is-active" : "is-complete"}`}><span>{manualPreview || result || lastBatchId ? "✓" : "1"}</span><strong>Input</strong></div>
        <i />
        <div className={`prototype-step ${manualPreview || result ? "is-active" : lastBatchId ? "is-complete" : ""}`}><span>{lastBatchId ? "✓" : "2"}</span><strong>Preview</strong></div>
        <i />
        <div className={`prototype-step ${lastBatchId ? "is-active" : ""}`}><span>3</span><strong>Confirm</strong></div>
      </div>

      {/* Manual inbound */}
      <div className="prototype-process-grid">
      <div className="prototype-process-input-column">
        <div className="prototype-segmented-control">
          <button type="button" className={inputMode === "manual" ? "is-active" : ""} onClick={() => setInputMode("manual")}>Manual Inbound</button>
          <button type="button" className={inputMode === "spreadsheet" ? "is-active" : ""} onClick={() => setInputMode("spreadsheet")}>Spreadsheet Import</button>
        </div>

        <div className="prototype-shared-reference">
          <label htmlFor="inbound-reference">Reference or note <span>(optional)</span></label>
          <input
            id="inbound-reference"
            aria-label="Inbound reference"
            value={shipmentRef}
            onChange={(e) => setShipmentRef(e.target.value)}
            placeholder="e.g. Teltonika delivery 21/07"
          />
        </div>

      {inputMode === "manual" && (
      <div className="prototype-input-card">
        <div>
          <div className="prototype-input-section-title">Manual Inbound</div>
        </div>

        <div className="inbound-manual-fields">
          <select
            ref={manualDeviceInputRef}
            aria-label="Manual inbound device"
            value={manualDevice}
            onChange={(e) => {
              setManualDevice(e.target.value);
              invalidateManualPreview();
            }}
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          >
            {devices.length === 0 && <option value="">No active devices found</option>}
            {devices.map((d) => (
              <option key={d.device_id} value={d.device_id}>
                {d.device}
              </option>
            ))}
          </select>

          <input
            ref={manualBoxInputRef}
            aria-label="Manual inbound box"
            placeholder="Box number"
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
            value={manualBox}
            onChange={(e) => {
              setManualBox(e.target.value);
              invalidateManualPreview();
            }}
          />

          <select
            ref={manualFloorInputRef}
            aria-label="Manual inbound floor"
            value={manualFloor}
            onChange={(e) => {
              setManualFloor(e.target.value);
              invalidateManualPreview();
            }}
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          >
            <option value="00">Floor 00</option>
            <option value="1">Floor 1</option>
            <option value="6">Floor 6</option>
            <option value="Cabinet">Cabinet</option>
          </select>
        </div>

        <div className="prototype-field-heading"><label htmlFor="manual-imeis">{isMatrixIqBin(binNameOf(manualDevice)) ? "Serial numbers (12 digits) — scan or paste, one per line" : "IMEIs — scan or paste, one per line"}</label><span>{`${extractManualImeis(manualImeis).length} detected`}</span></div>
        <textarea
          ref={manualImeisInputRef}
          id="manual-imeis"
          aria-label="Manual inbound IMEIs"
          placeholder={isMatrixIqBin(binNameOf(manualDevice)) ? "Scan or paste MatrixIQ serial numbers (one per line). 12 digits." : "Scan or paste IMEIs (one per line). 15 digits; 12-digit serial numbers only for MatrixIQ."}
          className="prototype-imei-textarea"
          value={manualImeis}
          onChange={(e) => {
            setManualImeis(e.target.value);
            invalidateManualPreview();
          }}
        />

        <div className="flex flex-wrap gap-2">
  <button
    onClick={previewManualImport}
    disabled={busy}
    className="prototype-button primary grow"
  >
    Preview Inbound
  </button>

</div>
        {manualMsg && (
          <ProcessFeedback
            kind={manualMsgKind}
            title={manualMsgKind === "error" ? "Manual inbound blocked" : "Manual inbound information"}
            message={manualMsg}
            onDismiss={() => setManualMsg("")}
          />
        )}

        {manualPreview?.ok && (
          <div className="hidden">
            <div className="font-semibold">Manual Preview</div>
            <div>
              Scanned: <b>{manualPreview.total_scanned}</b> • New:{" "}
              <b>{manualPreview.valid_new}</b> • Duplicates:{" "}
              <b>{manualPreview.duplicates}</b>
            </div>
          </div>
        )}
      </div>
      )}

      {/* Spreadsheet import */}
      {inputMode === "spreadsheet" && (
      <div className="prototype-input-card">
        <div className="prototype-input-section-title">Spreadsheet Import</div>

        <div className="spreadsheet-import-grid">
          <select
            aria-label="Inbound spreadsheet vendor"
            value={vendor}
            onChange={(e) => setVendor(e.target.value as Vendor)}
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          >
            <option value="teltonika">Teltonika</option>
            <option value="quicklink">Quicklink</option>
            <option value="digitalmatter">Digital Matter</option>
            <option value="truster">Truster</option>
          </select>

          <select
            aria-label="Inbound spreadsheet floor"
            value={floor}
            onChange={(e) => setFloor(e.target.value)}
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          >
            <option value="00">Floor 00</option>
            <option value="1">Floor 1</option>
            <option value="6">Floor 6</option>
            <option value="Cabinet">Cabinet</option>
          </select>

          <input
            type="file"
            aria-label="Inbound spreadsheet file"
            accept=".xlsx,.xls"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="spreadsheet-file-input"
          />

          <button
            onClick={parseExcel}
            disabled={busy}
            className="prototype-button primary"
          >
            {busy ? "Working…" : "Preview Import"}
          </button>
        </div>

        {err && (
          <ProcessFeedback
            kind="error"
            title="Spreadsheet inbound blocked"
            message={err}
            onDismiss={() => setErr("")}
          />
        )}
      </div>
      )}
      </div>

      {result?.ok && (
        <div className="prototype-preview-card">
          <div className="prototype-preview-content">
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <div className="font-semibold">
                  {`Preview: ${excelTotals.boxes} boxes • ${excelTotals.imeis} IMEIs`}
                </div>

                {(result?.unknown_bins_preview?.length ?? 0) > 0 ||
                allExcelImeisAlreadyInStock ||
                blockingRejectedRows.length > 0 ? (
                  <span className="px-2 py-1 text-xs rounded-lg bg-rose-900/60 text-rose-200 border border-rose-800">
                    ERROR
                  </span>
                ) : (
                  <span className="px-2 py-1 text-xs rounded-lg bg-emerald-900/60 text-emerald-200 border border-emerald-800">
                    OK
                  </span>
                )}
              </div>

              {result.devices_found && result.devices_found.length > 0 && (
                <div className="text-xs text-slate-400">
                  <b>Devices detected:</b> {result.devices_found.join(", ")}
                </div>
              )}

              {result.unknown_bins_preview && result.unknown_bins_preview.length > 0 && (
                <div className="rounded-xl border border-rose-900/60 bg-rose-950/40 p-3 text-xs text-rose-200">
                  <div className="font-semibold">Unknown bins detected</div>
                  <div className="mt-1">{result.unknown_bins_preview.join(", ")}</div>
                </div>
              )}

              {blockingRejectedRows.length > 0 && (
                <div className="rounded-xl border border-rose-900/60 bg-rose-950/40 p-3 text-sm text-rose-200">
                  <div className="font-semibold">{rejectedRowsBlockedText(blockingRejectedRows.length)}</div>
                  <div className="mt-1">
                    Fix the supplier file, then run the preview again. Nothing has been imported.
                  </div>
                  <RejectedRowsTable rows={blockingRejectedRows} />
                </div>
              )}

              {duplicateRows.length > 0 && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-950/30 p-3 text-sm text-amber-200">
                  <div className="font-semibold">
                    {`${duplicateRows.length} duplicate ${duplicateRows.length === 1 ? "IMEI" : "IMEIs"} in this file`}
                  </div>
                  <div className="mt-1">Each one is imported only once.</div>
                  <RejectedRowsTable rows={duplicateRows} />
                </div>
              )}

              {allExcelImeisAlreadyInStock && result.stock_check && (
                <div className="rounded-xl border border-rose-900/60 bg-rose-950/40 p-3 text-sm text-rose-200">
                  <div className="font-semibold">Import blocked — already in stock</div>
                  <div className="mt-1">
                    {`All ${result.stock_check.total} ${result.stock_check.total === 1 ? "IMEI" : "IMEIs"} from this spreadsheet already ${result.stock_check.total === 1 ? "exists" : "exist"} in stock. Nothing will be imported and no history entry will be created.`}
                  </div>
                </div>
              )}

              {!allExcelImeisAlreadyInStock && result.stock_check && result.stock_check.existing > 0 && (
                <div className="rounded-xl border border-amber-500/40 bg-amber-950/30 p-3 text-sm text-amber-200">
                  <div className="font-semibold">Existing stock detected</div>
                  <div className="mt-1">
                    {`${result.stock_check.existing} existing IMEIs will be skipped and ${result.stock_check.new} new IMEIs will be imported.`}
                  </div>
                </div>
              )}

              {!allExcelImeisAlreadyInStock && (
                <IncludedAccessoriesPreview
                  lines={includedAccessoryLines(includedRules, result?.new_devices_by_bin || {})}
                  skipped={skippedIncluded}
                  onToggle={toggleIncluded}
                  deviceName={binNameOf}
                />
              )}

              {result.box_breakdown && result.box_breakdown.length > 0 && (
                <div className="text-xs text-slate-400 space-y-1">
                  <b>Boxes detected:</b>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2 mt-2">
                    {result.box_breakdown.map((b) => (
                      <div
                        key={`${b.box_no}-${b.device}`}
                        className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1"
                      >
                        <div className="font-semibold">{b.box_no}</div>
                        <div className="text-[11px] text-slate-400">{b.device || "—"}</div>
                        <div className="text-[11px] text-slate-500">{`${b.imeis} IMEIs`}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {hasUnknownExcelDevices && (
              <div className="rounded-xl border border-amber-500/40 bg-amber-950/30 p-3 text-sm text-amber-200">
                <div className="font-semibold">Import blocked</div>
                <div className="mt-1">
                  Unknown devices found: <b>{result.unknown_devices.join(", ")}</b>
                </div>
              </div>
            )}
          </div>
          <div className="prototype-preview-actions">
            <button
              type="button"
              onClick={confirmExcelInbound}
              disabled={
                busy ||
                (result?.unknown_bins_preview?.length ?? 0) > 0 ||
                allExcelImeisAlreadyInStock ||
                blockingRejectedRows.length > 0
              }
              className="prototype-button confirm"
            >
              {allExcelImeisAlreadyInStock ? "Already in stock" : "Confirm Inbound"}
            </button>
          </div>
        </div>
      )}

      {manualPreview?.ok && !result?.ok && (
        <div className="prototype-preview-card">
          <div className="prototype-success-banner">
            <span>✓</span>
            <div><strong>Preview ready — no blocking problems</strong><p>{`${manualPreview.valid_new} devices will be added to stock.`}</p></div>
          </div>
          <div className="prototype-preview-chips">
            <span className="success">{`${manualPreview.valid_new} valid`}</span>
            <span>{`${manualPreview.duplicates} duplicates`}</span>
            <span>1 box</span>
          </div>
          <div className="prototype-preview-summary">
            <div><span>Device bin</span><strong>{manualPreview.bin_name || "—"}</strong></div>
            <div><span>Box</span><strong>{manualPreview.box_code || "—"}</strong></div>
            <div><span>Floor</span><strong>{`Floor ${manualPreview.floor || "—"}`}</strong></div>
            <div><span>New IMEIs</span><strong>{manualPreview.valid_new}</strong></div>
          </div>
          <IncludedAccessoriesPreview
            lines={includedAccessoryLines(includedRules, { [manualPreview.bin_id]: Number(manualPreview.valid_new || 0) })}
            skipped={skippedIncluded}
            onToggle={toggleIncluded}
            deviceName={binNameOf}
          />
          <div className="prototype-preview-footer">
            <span>No blocking errors. Review the summary before confirmation.</span>
            <button type="button" onClick={confirmManualImport} disabled={busy || !manualReadyToImport} className="prototype-button confirm">Confirm Inbound</button>
          </div>
        </div>
      )}

      {!manualPreview?.ok && !result?.ok && (
        <div className="prototype-empty-preview">
          <div className="prototype-empty-icon"><span /></div>
          <strong>No preview yet</strong>
          <p>Fill in the box, scan or paste IMEIs, then run <b>Preview Inbound</b>. You will see every device and problem before anything is committed.</p>
        </div>
      )}
      </div>

      {lastBatchId && (
        <div className="prototype-completion-card">
          <ProcessFeedback
            kind="success"
            title="Inbound completed"
            message={
              lastBatchSummary
                ? `${lastBatchSummary.imported} IMEIs imported · ${lastBatchSummary.skipped} skipped${lastBatchSummary.boxesCreated !== undefined ? ` · ${lastBatchSummary.boxesCreated} boxes created · ${lastBatchSummary.boxesReused || 0} boxes reused` : ""}${lastBatchSummary.accessories?.length ? ` · ${addedAccessoriesText(lastBatchSummary.accessories)}` : ""} · ${shipmentRef || "Manual inbound"}`
                : `${shipmentRef || "Manual inbound"} · ${actor}`
            }
            onDismiss={() => {
              setLastBatchId("");
              setLastBatchSummary(null);
            }}
          >
              <button type="button" className="prototype-button secondary" onClick={() => downloadApiFile(`/api/inbound/export?batch_id=${encodeURIComponent(lastBatchId)}`, `inbound-${lastBatchId}.xlsx`).catch((error) => setErr(error.message))}>Download batch Excel</button>
              <button type="button" className="prototype-button confirm" onClick={() => downloadApiFile(`/api/inbound/labels?batch_id=${encodeURIComponent(lastBatchId)}&w_mm=${LABEL_W}&h_mm=${LABEL_H}`, `labels-${lastBatchId}.pdf`).catch((error) => setErr(error.message))}>Download ZD220 label PDF</button>
          </ProcessFeedback>
        </div>
      )}

      {/* HISTORY */}
      <div id="inbound-history" className="prototype-card prototype-history-card">
        <div className="inbound-history-toolbar">
          <div>
            <div className="font-semibold">Inbound History</div>
            <div className="text-xs text-slate-500">
            </div>
          </div>

          <div className="inbound-history-filters">

            <input
  placeholder="Search user / vendor / reference"
  value={search}
  onChange={(e) => setSearch(e.target.value)}
  className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm w-56"
/>

            <select
              value={historyFilter}
              onChange={(e) => setHistoryFilter(e.target.value as HistoryFilter)}
              className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
            >
              <option value="all">All</option>
              <option value="excel">Spreadsheet</option>
              <option value="manual">Manual</option>
            </select>

            <button
              onClick={loadHistory}
              className="rounded-xl border border-slate-800 bg-slate-950 px-4 py-2 text-sm font-semibold hover:bg-slate-800"
            >
              {loadingHistory ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>

        <div className="inbound-history-table border border-slate-800 rounded-xl">
          <table className="w-full text-sm border border-slate-800 rounded-xl overflow-hidden">
            <thead className="bg-slate-950/50">
              <tr>
                <th className="p-2 border-b border-slate-800 text-left">Date and Time</th>
                <th className="p-2 border-b border-slate-800 text-left">User</th>
                <th className="p-2 border-b border-slate-800 text-left">Vendor</th>
                <th className="p-2 border-b border-slate-800 text-left">Reference</th>
                <th className="p-2 border-b border-slate-800 text-right">Boxes</th>
                <th className="p-2 border-b border-slate-800 text-right">IMEIs</th>
                <th className="p-2 border-b border-slate-800 text-right">Export</th>
                <th className="p-2 border-b border-slate-800 text-right">Labels</th>
              </tr>
            </thead>
            <tbody>
              {filteredHistory.map((h) => (
                <tr key={h.batch_id} className="hover:bg-slate-950/40">
                  <td className="p-2 border-b border-slate-800">
                    {fmtDateTime(h.created_at)}
                  </td>
                  <td className="p-2 border-b border-slate-800">{h.actor}</td>
                  <td className="p-2 border-b border-slate-800">{h.vendor}</td>
          <td className="p-2 border-b border-slate-800">
  {h.shipment_ref ? (
    <span
      className="px-2 py-1 text-xs rounded-lg bg-slate-800 border border-slate-700 max-w-[220px] truncate inline-block"
      title={h.shipment_ref}
    >
      {h.shipment_ref}
    </span>
  ) : (
    "-"
  )}
</td>     
                  <td className="p-2 border-b border-slate-800 text-right font-semibold">
                    {h.qty_boxes}
                  </td>
                  <td className="p-2 border-b border-slate-800 text-right font-semibold">
                    {h.qty_imeis}
                  </td>
                  <td className="p-2 border-b border-slate-800 text-right">
                    <button
                      onClick={() =>
                        downloadApiFile(
                          `/api/inbound/export?batch_id=${encodeURIComponent(h.batch_id)}`,
                          `inbound-${h.batch_id}.xlsx`
                        ).catch((error) => setErr(error.message))
                      }
                      className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs font-semibold hover:bg-slate-800 inline-block"
                    >
                      Download
                    </button>
                  </td>
                  <td className="p-2 border-b border-slate-800 text-right">
                    <button
                      onClick={() =>
                        downloadApiFile(
                          `/api/inbound/labels?batch_id=${encodeURIComponent(h.batch_id)}&w_mm=105&h_mm=155`,
                          `labels-${h.batch_id}.pdf`
                        ).catch((error) => setErr(error.message))
                      }
                      className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs font-semibold hover:bg-slate-800 inline-block"
                    >
                      ZD220 PDF
                    </button>
                  </td>
                </tr>
              ))}

              {filteredHistory.length === 0 && (
                <tr>
                  <td colSpan={8} className="p-3 text-slate-400">
                    No inbound batches for this filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
<div className="flex justify-between items-center pt-4">

  <button
    onClick={() => setPage((p) => Math.max(1, p - 1))}
    className="rounded-xl border border-slate-800 px-4 py-2 text-sm hover:bg-slate-800"
  >
    Previous
  </button>

  <div className="text-sm text-slate-400">
    {`Page ${page}`}
  </div>

  <button
    onClick={() => setPage((p) => p + 1)}
    className="rounded-xl border border-slate-800 px-4 py-2 text-sm hover:bg-slate-800"
  >
    Next
  </button>

</div>

</div>
    </div>
  );
}
