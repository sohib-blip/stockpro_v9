"use client";

import { useEffect, useRef, useState } from "react";
import { useAccess } from "@/components/AccessProvider";
import { apiFetch, downloadApiFile } from "@/lib/apiFetch";
import ProcessFeedback from "@/components/ProcessFeedback";
import { deviceIdsInText } from "@/lib/device-serials";
import { NO_SERVER_ANSWER, SPREADSHEET_UNREADABLE, snapshotFile } from "@/lib/outbound-feedback";

type HistoryRow = {
  operation_id: string;
  created_at: string;
  actor: string;
  shipment_ref: string;
  source: string;
  qty: number;
  devices?: string[];
  imeis_count?: number;
  history_key?: string;
};

// Response of /api/outbound/eod-preview. The page fills in any missing list
// right after reading it, so the stored preview always has them.
type OutboundPreview = {
  ok?: boolean;
  error?: string | null;
  imeis?: string[];
  unknown_imeis: string[];
  already_out: Array<{
    imei: string;
    device: string | null;
    box: string | null;
    floor: string | null;
    status: string | null;
  }>;
  duplicates: Array<{ imei: string; count: number }>;
  parse_errors: Array<{ sheet: string; row: number; message: string }>;
  summary: Array<{
    device: string;
    box_no: string;
    floor: string | null;
    detected: number;
    remaining: number;
    percent_after: number | null;
  }>;
  ignored_rows?: number;
  totalDetected?: number;
};

// Response of /api/outbound/eod-confirm.
type OutboundConfirmResponse = {
  ok?: boolean;
  error?: string;
};

export default function OutboundPage() {
  const { user: accessUser } = useAccess();

  const [actor, setActor] = useState("unknown");
  const [actorId, setActorId] = useState<string | null>(null);

  const [shipmentRef, setShipmentRef] = useState("");
  const [imeiInput, setImeiInput] = useState("");
  const [file, setFile] = useState<File | null>(null);
  // Bumped after a confirm so the file field shows no file again.
  const [fileInputKey, setFileInputKey] = useState(0);
  // Name of the previewed report: the history reference when none is typed.
  const [previewFileName, setPreviewFileName] = useState("");

  const [preview, setPreview] = useState<OutboundPreview | null>(null);
  const [previewSource, setPreviewSource] =
    useState<"manual" | "excel" | null>(null);

  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
const [page, setPage] = useState(1);

  const [filter, setFilter] = useState("all");

  const [busy, setBusy] = useState(false);
  const [successMsg, setSuccessMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");
  const [inputMode, setInputMode] = useState<"manual" | "spreadsheet">("manual");
  const operationIdRef = useRef<string | null>(null);

  const filteredHistory =
    filter === "all"
      ? history
      : history.filter((h) => h.source === filter);

  // ================= USER =================
  // The signed-in user is already loaded by AccessProvider.
  useEffect(() => {
    if (accessUser?.email) setActor(accessUser.email);
    if (accessUser?.id) setActorId(accessUser.id);
  }, [accessUser]);

  // ================= HISTORY =================
  async function loadHistory() {
  setLoadingHistory(true);
  try {
    const res = await apiFetch(
      `/api/outbound/history?page=${page}&t=${Date.now()}`,
      {
        method: "GET",
        cache: "no-store",
        headers: {
          "Cache-Control": "no-cache",
        },
      }
    );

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

  // ================= PREVIEW MANUAL =================
  async function previewManual() {
    setBusy(true);
setErrorMsg("");
setPreview(null);

    const imeis = deviceIdsInText(imeiInput);

    let json: OutboundPreview;
    try {
      const res = await apiFetch("/api/outbound/eod-preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ imeisText: imeiInput, imeis }),
      });
      json = await res.json();
    } catch {
      setErrorMsg(NO_SERVER_ANSWER);
      setBusy(false);
      return;
    }
    if (!json.unknown_imeis) json.unknown_imeis = [];
if (!json.already_out) json.already_out = [];
if (!json.duplicates) json.duplicates = [];
if (!json.parse_errors) json.parse_errors = [];
if (!json.summary) json.summary = [];

if (!json.ok) {
  setPreview(json);
  setPreviewSource("manual");
  setErrorMsg(json.error || "Confirmation blocked. Resolve the reported errors.");
  setBusy(false);
  return;
}

setPreview(json);
setPreviewSource("manual");
operationIdRef.current = crypto.randomUUID();
setBusy(false);
  }

  // ================= PREVIEW EXCEL =================
  async function previewExcel() {
    if (!file) return;

    setBusy(true);
    setErrorMsg("");
    setPreview(null);

    const upload = await snapshotFile(file);
    if (!upload) {
      setErrorMsg(SPREADSHEET_UNREADABLE);
      setBusy(false);
      return;
    }

    const form = new FormData();
    form.append("file", upload);

    let json: OutboundPreview;
    try {
      const res = await apiFetch("/api/outbound/eod-preview", {
        method: "POST",
        body: form,
      });
      json = await res.json();
    } catch {
      setErrorMsg(NO_SERVER_ANSWER);
      setBusy(false);
      return;
    }
    if (!json.unknown_imeis) json.unknown_imeis = [];
if (!json.already_out) json.already_out = [];
if (!json.duplicates) json.duplicates = [];
if (!json.parse_errors) json.parse_errors = [];
if (!json.summary) json.summary = [];

if (!json.ok) {
  setPreview(json);
  setPreviewSource("excel");
  setErrorMsg(json.error || "Confirmation blocked. Resolve the reported errors.");
  setBusy(false);
  return;
}

setPreview(json);
setPreviewSource("excel");
setPreviewFileName(file.name.trim().slice(0, 200));
operationIdRef.current = crypto.randomUUID();
setBusy(false);
  }

  // ================= CONFIRM =================
  async function confirmOut() {
    if (!preview?.ok || !previewSource) {
  setErrorMsg("Preview the outbound before confirming it.");
  return;
}

if (!actorId) {
  setErrorMsg("Your session could not be verified. Please sign in again.");
  return;
}

    setBusy(true);
    setErrorMsg("");

    // Without a typed reference, the report's file name keeps the history traceable.
    const reference =
      shipmentRef.trim() || (previewSource === "excel" ? previewFileName : "");

    let json: OutboundConfirmResponse;
    try {
      const res = await apiFetch("/api/outbound/eod-confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation_id:
            operationIdRef.current ||
            (operationIdRef.current = crypto.randomUUID()),
          imeis: preview.imeis,
          shipment_ref: reference || null,
          actor,
          actor_id: actorId,
          source: previewSource,
        }),
      });
      json = await res.json();
    } catch {
      setErrorMsg(NO_SERVER_ANSWER);
      return;
    } finally {
      setBusy(false);
    }

    if (json.ok) {
      const imeiCount = Array.isArray(preview.imeis) ? preview.imeis.length : 0;
      setSuccessMsg(
        `${imeiCount} device${imeiCount === 1 ? "" : "s"} shipped${reference ? ` · ${reference}` : ""}. Stock and history are up to date.`
      );
      setPreview(null);
      setShipmentRef("");
      setImeiInput("");
      setFile(null);
      setFileInputKey((key) => key + 1);
      setPreviewFileName("");
      operationIdRef.current = null;
      await loadHistory();
    } else {
      setErrorMsg(json.error || "Confirm failed");
    }
  }

  function fmtDateTime(iso: string) {
    try {
      return new Date(iso).toLocaleString("en-GB");
    } catch {
      return iso;
    }
  }

  const hasPreviewErrors =
  (preview?.duplicates?.length ?? 0) > 0 ||
  (preview?.parse_errors?.length ?? 0) > 0 ||
  (preview?.already_out?.length ?? 0) > 0 ||
  (preview?.unknown_imeis?.length ?? 0) > 0;

  return (
    <div className="prototype-page prototype-module-page outbound-prototype-page">

      {/* LOADER */}
      {busy && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center">
          <div className="bg-slate-950 border border-slate-800 px-6 py-4 rounded-2xl flex items-center gap-3 shadow-xl">
            <div className="h-5 w-5 border-2 border-indigo-400 border-t-transparent rounded-full animate-spin" />
            <div className="font-semibold text-sm">Processing…</div>
          </div>
        </div>
      )}

      {/* HEADER */}
      <div className="prototype-page-header">
        <div>
        <h1>Device Outbound</h1>
        <p>
          Remove IMEI-tracked devices from stock. Devices become OUT on confirmation.
        </p>
        </div>
        <button type="button" className="prototype-button secondary" onClick={() => document.getElementById("outbound-history")?.scrollIntoView({ behavior: "smooth" })}>History &amp; exports</button>
      </div>

      {successMsg && (
        <ProcessFeedback
          kind="success"
          title="Device outbound completed"
          message={successMsg}
          onDismiss={() => setSuccessMsg("")}
        />
      )}

      {errorMsg && !preview && (
        <ProcessFeedback
          kind="error"
          title="Device outbound blocked"
          message={errorMsg}
          onDismiss={() => setErrorMsg("")}
        />
      )}

      <div className="prototype-process-grid">
      <div className="prototype-process-input-column">
        <div className="prototype-segmented-control">
          <button type="button" className={inputMode === "manual" ? "is-active" : ""} onClick={() => setInputMode("manual")}>Manual IMEIs</button>
          <button type="button" className={inputMode === "spreadsheet" ? "is-active" : ""} onClick={() => setInputMode("spreadsheet")}>End-of-Day Report</button>
        </div>

      {/* SHIPMENT */}
      <div className="prototype-shared-reference">
        <label htmlFor="outbound-reference">Shipment reference</label>
        <input
          id="outbound-reference"
          aria-label="Outbound shipment reference"
          value={shipmentRef}
          onChange={(e) => setShipmentRef(e.target.value)}
        />
      </div>

      {/* MANUAL */}
      {inputMode === "manual" && (
      <div className="prototype-input-card">
        <div className="prototype-field-heading"><label htmlFor="outbound-imeis">IMEIs — scan or paste, one per line</label><span>{`${deviceIdsInText(imeiInput).length} detected`}</span></div>
        <textarea
          id="outbound-imeis"
          aria-label="Outbound IMEIs"
          value={imeiInput}
          onChange={(e) => setImeiInput(e.target.value)}
          className="prototype-imei-textarea"
        />
        <button
          onClick={previewManual}
          className="prototype-button primary grow mt-4"
        >
          Preview Outbound
        </button>
      </div>
      )}

      {/* EXCEL */}
      {inputMode === "spreadsheet" && (
      <div className="prototype-input-card">
        <div className="prototype-input-section-title">End-of-Day Report Import</div>
        <input
          key={fileInputKey}
          type="file"
          aria-label="Outbound spreadsheet file"
          accept=".xlsx,.xls"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
        <button
          onClick={previewExcel}
          className="prototype-button primary mt-4"
        >
          Preview Spreadsheet
        </button>
      </div>
      )}
      </div>

{/* ERROR MESSAGE */}
      {/* PREVIEW */}
{preview && (
  <div className="prototype-preview-card relative overflow-hidden">
    <div className="prototype-preview-content">
    <div className="prototype-preview-heading">
      <div className="font-semibold">
        {`Preview (${previewSource})`}
      </div>
      <div>
        {`${preview.totalDetected ?? 0} device IMEIs`}
        {(preview.ignored_rows ?? 0) > 0 && (
          <span>{` · ${preview.ignored_rows} accessory/service rows ignored`}</span>
        )}
      </div>
    </div>

    {preview.parse_errors?.length > 0 && (
      <div>
        <div className="font-semibold text-red-300 mb-2">
          Spreadsheet parsing errors
        </div>
        <table className="w-full text-sm border border-slate-800 rounded-xl overflow-hidden">
          <thead className="bg-slate-950/50">
            <tr>
              <th className="p-2 text-left">Worksheet</th>
              <th className="p-2 text-right">Row</th>
              <th className="p-2 text-left">Problem</th>
            </tr>
          </thead>
          <tbody>
            {preview.parse_errors.map((issue, index) => (
              <tr key={`${issue.sheet}-${issue.row}-${index}`}>
                <td className="p-2">{issue.sheet}</td>
                <td className="p-2 text-right">{issue.row}</td>
                <td className="p-2">{issue.message}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}

    {preview.duplicates?.length > 0 && (
      <div>
        <div className="font-semibold text-red-300 mb-2">
          Duplicate IMEIs
        </div>

        <table className="w-full text-sm border border-slate-800 rounded-xl overflow-hidden">
          <thead className="bg-slate-950/50">
            <tr>
              <th className="p-2 text-left">IMEI</th>
              <th className="p-2 text-right">Occurrences</th>
            </tr>
          </thead>
          <tbody>
            {preview.duplicates.map((d) => (
              <tr key={d.imei}>
                <td className="p-2">{d.imei}</td>
                <td className="p-2 text-right font-semibold">{d.count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}

    {preview.unknown_imeis?.length > 0 && (
      <div>
        <div className="font-semibold text-amber-300 mb-2">
          Unknown IMEIs
        </div>

        <table className="w-full text-sm border border-slate-800 rounded-xl overflow-hidden">
          <thead className="bg-slate-950/50">
            <tr>
              <th className="p-2 text-left">IMEI</th>
            </tr>
          </thead>
          <tbody>
            {preview.unknown_imeis.map((imei: string) => (
              <tr key={imei}>
                <td className="p-2">{imei}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}

    {preview.already_out?.length > 0 && (
      <div>
        <div className="font-semibold text-amber-300 mb-2">
          Already Outbound IMEIs
        </div>

        <table className="w-full text-sm border border-slate-800 rounded-xl overflow-hidden">
          <thead className="bg-slate-950/50">
            <tr>
              <th className="p-2 text-left">IMEI</th>
              <th className="p-2 text-left">Device</th>
              <th className="p-2 text-left">Box</th>
              <th className="p-2 text-left">Floor</th>
              <th className="p-2 text-left">Status</th>
            </tr>
          </thead>
          <tbody>
            {preview.already_out.map((row) => (
              <tr key={row.imei}>
                <td className="p-2">{row.imei}</td>
                <td className="p-2">{row.device || "-"}</td>
                <td className="p-2">{row.box || "-"}</td>
                <td className="p-2">{row.floor || "-"}</td>
                <td className="p-2">{row.status || "OUT"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )}

    {preview.summary?.length > 0 && (
      <div className="prototype-preview-table-scroll">
      <table className="w-full text-sm">
        <thead className="bg-slate-950/50">
          <tr>
            <th className="p-2 text-left">Device</th>
            <th className="p-2 text-left">Box</th>
            <th className="p-2 text-left">Floor</th>
            <th className="p-2 text-right">Detected</th>
            <th className="p-2 text-right">Remaining</th>
            <th className="p-2 text-right">Remaining %</th>
          </tr>
        </thead>
        <tbody>
          {preview.summary.map((row, idx) => (
            <tr key={idx}>
              <td className="p-2">{row.device}</td>
              <td className="p-2">{row.box_no}</td>
              <td className="p-2">{row.floor || "-"}</td>
              <td className="p-2 text-right">{row.detected}</td>
              <td className="p-2 text-right">{row.remaining}</td>
              <td className="p-2 text-right">{row.percent_after ?? "-"}%</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    )}
    </div>
    <div className="prototype-preview-actions">
    {errorMsg ? (
      <p className="preview-confirm-error" role="alert">{errorMsg}</p>
    ) : null}
    <button
      type="button"
      onClick={confirmOut}
      disabled={!preview?.ok || hasPreviewErrors}
      className="prototype-button confirm disabled:opacity-40 disabled:cursor-not-allowed"
    >
      Confirm Outbound
    </button>
    </div>
  </div>
)}

      {!preview && !errorMsg && (
        <div className="prototype-empty-preview">
          <div className="prototype-empty-icon"><span /></div>
          <strong>No preview yet</strong>
          <p>Enter a shipment reference and IMEIs, then run <b>Preview Outbound</b>. Stock changes only after confirmation.</p>
        </div>
      )}
      </div>

      {/* HISTORY */}
      <div id="outbound-history" className="prototype-card prototype-history-card space-y-4 relative overflow-hidden">

        <div className="flex items-center justify-between">
          <div className="font-semibold">Outbound History</div>

          <div className="flex gap-3">
            <select
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
            >
              <option value="all">All</option>
              <option value="manual">Manual</option>
              <option value="excel">Spreadsheet</option>
            </select>

            <button
              onClick={loadHistory}
              className="rounded-xl border border-slate-800 bg-slate-950 px-4 py-2 text-sm font-semibold hover:bg-slate-800"
            >
              {loadingHistory ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>

        <div className="max-h-[400px] overflow-y-auto border border-slate-800 rounded-xl">
  <table className="w-full text-sm">
    <thead className="bg-slate-950/50">
      <tr>
        <th className="p-2 text-left">Date and Time</th>
        <th className="p-2 text-left">User</th>
        <th className="p-2 text-left">Source</th>
        <th className="p-2 text-left">Shipment Reference</th>
<th className="p-2 text-left">Devices</th>
<th className="p-2 text-right">Quantity</th>
        <th className="p-2 text-right">Export</th>
      </tr>
    </thead>

    <tbody>
      {filteredHistory.map((h) => (
        <tr key={h.history_key || h.operation_id}>
          <td className="p-2">{fmtDateTime(h.created_at)}</td>
          <td className="p-2">{h.actor}</td>
          <td className="p-2 capitalize">{h.source}</td>
          <td className="p-2">{h.shipment_ref || "-"}</td>
<td className="p-2">{h.devices?.join(", ") || "-"}</td>
<td className="p-2 text-right font-semibold">{h.qty}</td>
          <td className="p-2 text-right">
            <button
              onClick={() =>
                downloadApiFile(
                  `/api/outbound/export?operation_id=${encodeURIComponent(h.operation_id)}`,
                  `outbound-${h.operation_id}.xlsx`
                ).catch((error) => setErrorMsg(error.message))
              }
              className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-xs font-semibold hover:bg-slate-800 inline-block"
            >
              Download
            </button>
          </td>
        </tr>
      ))}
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
