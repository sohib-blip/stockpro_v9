"use client";

import { useEffect, useState } from "react";
import { useAccess } from "@/components/AccessProvider";
import { apiFetch } from "@/lib/apiFetch";
import ProcessFeedback from "@/components/ProcessFeedback";
import {
  accessoryNameParts,
  spreadsheetSource,
} from "@/lib/accessory-outbound-preview";
import { NO_SERVER_ANSWER, SPREADSHEET_UNREADABLE, snapshotFile } from "@/lib/outbound-feedback";
import type { buildAccessoryHistoryRows } from "@/lib/accessory-history";
import type { AccessoryEndOfDayIssue } from "@/lib/outbound/accessoryEndOfDay";

type Accessory = {
  id: string;
  name: string;
  current_stock?: number;
};

type ManualLine = {
  accessory_id: string;
  qty: number;
};

type PreviewRow = {
  accessory_bin_id: string;
  accessory: string;
  report_qty?: number;
  template_expected_qty?: number;
  template_qty?: number;
  qty: number;
  current_stock: number;
  after_stock: number;
};

// A row of /api/accessories/outbound/history.
type HistoryRow = ReturnType<typeof buildAccessoryHistoryRows>[number];

// Response of /api/accessories/outbound/manual and /excel (preview and confirm).
type AccessoryOutboundResponse = {
  ok?: boolean;
  error?: string;
  rows?: PreviewRow[];
  issues?: AccessoryEndOfDayIssue[];
  operation_id: string;
};

type PreviewCommand = {
  operationId: string;
  shipmentRef: string;
  comment: string;
  manualLines?: ManualLine[];
  file?: File;
};

export default function AccessoriesPage() {
  const { user } = useAccess();

  const [actor, setActor] = useState("unknown");
  const [actorId, setActorId] = useState<string | null>(null);

  const [shipmentRef, setShipmentRef] = useState("");
  const [comment, setComment] = useState("");

  const [accessories, setAccessories] = useState<Accessory[]>([]);
  const [lines, setLines] = useState<ManualLine[]>([
    { accessory_id: "", qty: 1 },
  ]);

  const [file, setFile] = useState<File | null>(null);
  // Bumped after a confirm so the file field shows no file again.
  const [fileInputKey, setFileInputKey] = useState(0);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [search, setSearch] = useState("");

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [successMsg, setSuccessMsg] = useState("");

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewType, setPreviewType] = useState<"manual" | "excel" | null>(
    null
  );
  const [previewRows, setPreviewRows] = useState<PreviewRow[]>([]);
  // Problems that block a spreadsheet preview, listed in red above its rows.
  const [previewIssues, setPreviewIssues] = useState<string[]>([]);
  const [previewCommand, setPreviewCommand] =
    useState<PreviewCommand | null>(null);
  // Why the last confirmation failed, shown next to Confirm & Deduct.
  const [confirmError, setConfirmError] = useState("");
  const [inputMode, setInputMode] = useState<"manual" | "spreadsheet">("manual");

  // The signed-in user is already loaded by AccessProvider.
  useEffect(() => {
    if (user?.email) setActor(user.email);
    if (user?.id) setActorId(user.id);
  }, [user]);

  async function loadAccessories() {
    const res = await apiFetch(`/api/accessory-bins/list?t=${Date.now()}`, {
      cache: "no-store",
    });

    const json = await res.json();
    if (json.ok) setAccessories(json.rows || []);
  }

  async function loadHistory() {
    try {
      const res = await apiFetch(
        `/api/accessories/outbound/history?t=${Date.now()}`,
        { cache: "no-store" }
      );

      const json = await res.json();

      if (!res.ok || !json.ok) {
        setHistory([]);
        setErrorMsg(json.error || "Unable to load accessory outbound history");
        return;
      }

      setHistory(json.rows || []);
    } catch (error) {
      setHistory([]);
      setErrorMsg(
        error instanceof Error ? error.message : "Unable to load accessory outbound history"
      );
    }
  }

  useEffect(() => {
    loadAccessories();
    loadHistory();
  }, []);

  function updateLine(index: number, patch: Partial<ManualLine>) {
    setLines((prev) =>
      prev.map((line, i) => (i === index ? { ...line, ...patch } : line))
    );
  }

  function addLine() {
    setLines((prev) => [...prev, { accessory_id: "", qty: 1 }]);
  }

  function removeLine(index: number) {
    setLines((prev) => prev.filter((_, i) => i !== index));
  }

  function closePreview() {
    setPreviewOpen(false);
    setPreviewType(null);
    setPreviewRows([]);
    setPreviewIssues([]);
    setPreviewCommand(null);
    setConfirmError("");
  }

  async function previewManualOutbound() {
    setBusy(true);
    setErrorMsg("");
    setSuccessMsg("");

    const cleanLines = lines.filter(
      (l) => l.accessory_id && Number(l.qty) > 0
    );

    if (cleanLines.length === 0) {
      setBusy(false);
      setErrorMsg("Add at least one accessory line.");
      return;
    }

    let json: AccessoryOutboundResponse;
    try {
      const res = await apiFetch("/api/accessories/outbound/manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          shipment_ref: shipmentRef || null,
          comment: comment || null,
          actor,
          actor_id: actorId,
          lines: cleanLines,
          preview: "1",
        }),
      });
      json = await res.json();
    } catch {
      setErrorMsg(NO_SERVER_ANSWER);
      return;
    } finally {
      setBusy(false);
    }

    if (!json.ok) {
      setErrorMsg(json.error || "Manual preview failed");
      return;
    }

    setPreviewRows(json.rows || []);
    setPreviewIssues([]);
    setPreviewType("manual");
    setConfirmError("");
    setPreviewCommand({
      operationId: crypto.randomUUID(),
      shipmentRef,
      comment,
      manualLines: cleanLines,
    });
    setPreviewOpen(true);
  }

  async function confirmManualOutbound() {
    setErrorMsg("");
    setSuccessMsg("");
    setConfirmError("");

    if (!previewCommand?.manualLines) {
      setConfirmError("Preview the accessory outbound again before confirming.");
      return;
    }

    let json: AccessoryOutboundResponse;
    try {
      const res = await apiFetch("/api/accessories/outbound/manual", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation_id: previewCommand.operationId,
          shipment_ref: previewCommand.shipmentRef || null,
          comment: previewCommand.comment || null,
          actor,
          actor_id: actorId,
          lines: previewCommand.manualLines,
          preview: "0",
        }),
      });
      json = await res.json();
    } catch {
      setConfirmError(NO_SERVER_ANSWER);
      return;
    }

    if (!json.ok) {
      setConfirmError(json.error || "Manual outbound failed");
      return;
    }

    const removedUnits = previewRows.reduce((sum, row) => sum + Number(row.qty || 0), 0);
    const reference = previewCommand.shipmentRef.trim();
    closePreview();
    setSuccessMsg(
      `Accessory outbound completed — ${removedUnits} unit${removedUnits === 1 ? "" : "s"} removed${reference ? ` · ${reference}` : ""}`
    );
    setLines([{ accessory_id: "", qty: 1 }]);
    setShipmentRef("");
    setComment("");

    await loadAccessories();
    await loadHistory();
  }

  async function previewExcelOutbound() {
    if (!file) return;

    setBusy(true);
    setErrorMsg("");
    setSuccessMsg("");

    // Read the report once: Confirm sends these same bytes, even if the file
    // is opened in Excel afterwards.
    const upload = await snapshotFile(file);
    if (!upload) {
      setBusy(false);
      setErrorMsg(SPREADSHEET_UNREADABLE);
      return;
    }

    const form = new FormData();
    form.append("file", upload);
    form.append("shipment_ref", shipmentRef || "");
    form.append("comment", comment || "");
    form.append("actor", actor);
    form.append("actor_id", actorId || "");
    form.append("preview", "1");

    let json: AccessoryOutboundResponse;
    try {
      const res = await apiFetch("/api/accessories/outbound/excel", {
        method: "POST",
        body: form,
      });
      json = await res.json();
    } catch {
      setErrorMsg(NO_SERVER_ANSWER);
      return;
    } finally {
      setBusy(false);
    }

    if (!json.ok) {
      const issueDetails = Array.isArray(json.issues)
        ? json.issues
            .slice(0, 5)
            .map((issue) =>
              issue.sheet && issue.row
                ? `${issue.sheet}, row ${issue.row}: ${issue.message}`
                : issue.message
            )
            .filter(Boolean)
        : [];
      setErrorMsg(
        issueDetails.length > 0
          ? issueDetails.join(" ")
          : json.error || "Spreadsheet preview failed"
      );
      if (Array.isArray(json.rows) && json.rows.length > 0) {
        setPreviewRows(json.rows);
        setPreviewIssues(
          issueDetails.length > 0
            ? issueDetails
            : [json.error || "Spreadsheet preview failed"]
        );
        setPreviewType("excel");
        setPreviewCommand(null);
        setPreviewOpen(true);
      }
      return;
    }

    setPreviewRows(json.rows || []);
    setPreviewIssues([]);
    setPreviewType("excel");
    setConfirmError("");
    setPreviewCommand({
      operationId: json.operation_id,
      shipmentRef,
      comment,
      file: upload,
    });
    setPreviewOpen(true);
  }

  async function confirmExcelOutbound() {
    setErrorMsg("");
    setSuccessMsg("");
    setConfirmError("");

    if (!previewCommand?.file) {
      setConfirmError("Preview the spreadsheet again before confirming.");
      return;
    }

    const form = new FormData();
    form.append("file", previewCommand.file);
    form.append("operation_id", previewCommand.operationId);
    form.append("shipment_ref", previewCommand.shipmentRef || "");
    form.append("comment", previewCommand.comment || "");
    form.append("actor", actor);
    form.append("actor_id", actorId || "");
    form.append("preview", "0");

    let json: AccessoryOutboundResponse;
    try {
      const res = await apiFetch("/api/accessories/outbound/excel", {
        method: "POST",
        body: form,
      });
      json = await res.json();
    } catch {
      setConfirmError(NO_SERVER_ANSWER);
      return;
    }

    if (!json.ok) {
      setConfirmError(json.error || "Spreadsheet outbound failed");
      return;
    }

    const removedUnits = previewRows.reduce((sum, row) => sum + Number(row.qty || 0), 0);
    const reference =
      previewCommand.shipmentRef.trim() || previewCommand.file.name;
    closePreview();
    setSuccessMsg(
      `Spreadsheet outbound completed — ${removedUnits} unit${removedUnits === 1 ? "" : "s"} removed${reference ? ` · ${reference}` : ""}`
    );
    setFile(null);
    setFileInputKey((key) => key + 1);
    setShipmentRef("");
    setComment("");

    await loadAccessories();
    await loadHistory();
  }

  async function confirmPreview() {
  if (busy) return;

  setBusy(true);

  try {
    if (previewType === "manual") {
      await confirmManualOutbound();
    } else if (previewType === "excel") {
      await confirmExcelOutbound();
    }
  } finally {
    setBusy(false);
  }
}

  const filteredHistory = history.filter((h) => {
    const q = search.toLowerCase();

    return (
      h.shipment_ref?.toLowerCase().includes(q) ||
      h.accessory_name?.toLowerCase().includes(q) ||
      h.actor?.toLowerCase().includes(q) ||
      h.comment?.toLowerCase().includes(q) ||
      h.note?.toLowerCase().includes(q)
    );
  });

  const previewUnits = previewRows.reduce((sum, row) => sum + Number(row.qty || 0), 0);

  return (
        <div className="prototype-page prototype-module-page accessories-prototype-page">
      <div className="prototype-page-header">
        <div>
        <h1>Accessory Outbound</h1>
        <p>
          Remove accessories manually or from a spreadsheet. Automatic rules apply to IMEI rows.
        </p>
        </div>
        <button type="button" className="prototype-button secondary" onClick={() => document.getElementById("accessory-history")?.scrollIntoView({ behavior: "smooth" })}>History</button>
      </div>

      {busy && (
        <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center">
          <div className="bg-slate-950 border border-slate-800 px-6 py-4 rounded-2xl flex items-center gap-3 shadow-xl">
            <div className="h-5 w-5 border-2 border-indigo-400 border-t-transparent rounded-full animate-spin" />
            <div className="font-semibold text-sm">Processing…</div>
          </div>
        </div>
      )}

      {errorMsg && (
        <ProcessFeedback
          kind="error"
          title="Accessory outbound blocked"
          message={errorMsg}
          onDismiss={() => setErrorMsg("")}
        />
      )}

      {successMsg && (
        <ProcessFeedback
          kind="success"
          title="Accessory outbound completed"
          message={successMsg.replace(/^.*?completed — /, "")}
          onDismiss={() => setSuccessMsg("")}
        />
      )}

      <div className="prototype-process-grid accessories-process-grid">
      <div className="prototype-process-input-column">
        <div className="prototype-segmented-control">
          <button type="button" className={inputMode === "manual" ? "is-active" : ""} onClick={() => setInputMode("manual")}>Manual</button>
          <button type="button" className={inputMode === "spreadsheet" ? "is-active" : ""} onClick={() => setInputMode("spreadsheet")}>Spreadsheet</button>
        </div>

      <div className="prototype-input-card">
        <div className="prototype-input-section-title">Shipment details</div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <input
            aria-label="Accessory shipment reference"
            value={shipmentRef}
            onChange={(e) => setShipmentRef(e.target.value)}
            placeholder="Shipment reference"
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          />

          <input
            aria-label="Accessory shipment comment"
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="Optional comment"
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          />
        </div>
      </div>

      {inputMode === "manual" && (
      <div className="prototype-input-card accessory-lines-card accessory-mode-card">
        <div className="prototype-input-section-title">Accessory lines</div>

        <div className="space-y-3">
          {lines.map((line, index) => (
            <div
              key={index}
              className="grid grid-cols-1 md:grid-cols-[1fr_160px_100px] gap-3"
            >
              <select
                aria-label={`Accessory line ${index + 1}`}
                value={line.accessory_id}
                onChange={(e) =>
                  updateLine(index, { accessory_id: e.target.value })
                }
                className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
              >
                <option value="">Select accessory</option>
                {accessories.map((a) => (
                  <option key={a.id} value={a.id}>
                    {`${a.name} — stock ${a.current_stock ?? 0}`}
                  </option>
                ))}
              </select>

              <input
                type="number"
                aria-label={`Accessory quantity ${index + 1}`}
                min={1}
                value={line.qty}
                onChange={(e) =>
                  updateLine(index, { qty: Number(e.target.value) })
                }
                className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
              />

              <button
                onClick={() => removeLine(index)}
                disabled={lines.length === 1}
                className="rounded-xl border border-slate-800 px-3 py-2 text-sm hover:bg-slate-800 disabled:opacity-40"
              >
                Remove
              </button>
            </div>
          ))}
        </div>

        <div className="flex gap-3 accessory-outbound-actions">
          <button
            onClick={addLine}
            className="prototype-button secondary"
          >
            + Add accessory line
          </button>

          <button
            onClick={previewManualOutbound}
            className="prototype-button primary grow"
          >
            Preview Outbound
          </button>
        </div>
      </div>
      )}

      {inputMode === "spreadsheet" && (
      <div className="prototype-input-card accessory-mode-card">
        <div className="prototype-input-section-title">Spreadsheet Outbound</div>

        <div className="flex flex-wrap gap-3 items-center">
          <input
            key={fileInputKey}
            type="file"
            aria-label="Accessory spreadsheet file"
            accept=".xlsx,.xls"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />

          <button
            onClick={previewExcelOutbound}
            disabled={!file}
            className="prototype-button primary"
          >
            Preview Spreadsheet
          </button>
        </div>

        <div className="text-xs text-slate-500">
          Reads IMEI and Item Type, then calculates accessories automatically.
        </div>
      </div>
      )}
      </div>

      {previewOpen ? (
        <div className="prototype-preview-card accessory-inline-preview">
          <div className="outbound-preview">
            {previewIssues.length > 0 ? (
              <ul className="outbound-preview-blockers">
                {previewIssues.map((issue) => <li key={issue}>{issue}</li>)}
              </ul>
            ) : null}
            <table>
              <thead>
                <tr><th>Accessory</th><th>Quantity</th><th>Source</th><th>Stock</th></tr>
              </thead>
              <tbody>
                {previewRows.map((row) => {
                  const [name, code] = accessoryNameParts(row.accessory);
                  return (
                    <tr key={row.accessory_bin_id}>
                      <td><strong>{name}</strong>{code ? <small>{code}</small> : null}</td>
                      <td>{row.qty}</td>
                      <td>{previewType === "excel" ? spreadsheetSource(row) : "Selected"}</td>
                      <td className={row.after_stock < 0 ? "is-danger" : ""}>
                        {row.current_stock} → {row.after_stock}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {confirmError ? (
              <p className="preview-confirm-error" role="alert">{confirmError}</p>
            ) : null}
            <div className="outbound-preview-actions">
              <span>{`${previewUnits} units`}</span>
              <div>
                <button
                  type="button"
                  onClick={closePreview}
                  disabled={busy}
                  className="prototype-button secondary"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={confirmPreview}
                  disabled={busy || previewRows.length === 0 || !previewCommand}
                  className="prototype-button primary"
                >
                  {busy ? "Processing…" : "Confirm & Deduct"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="prototype-empty-preview">
          <div className="prototype-empty-icon">
            <span />
          </div>
          <strong>No preview yet</strong>
          <p>
            Add accessory lines or select a spreadsheet, then preview every
            stock change before confirmation.
          </p>
        </div>
      )}
      </div>

      <div id="accessory-history" className="prototype-card prototype-history-card space-y-4">
        <div className="flex justify-between items-center">
          <div className="font-semibold">Accessory Outbound History</div>

          <input
            placeholder="Search outbound history"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          />
        </div>

        <div className="border border-slate-800 rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-950/50">
              <tr>
                <th className="p-2 text-left">Date</th>
                <th className="p-2 text-left">Shipment</th>
                <th className="p-2 text-left">Accessory</th>
                <th className="p-2 text-right">Quantity</th>
                <th className="p-2 text-left">User</th>
                <th className="p-2 text-left">Comment</th>
              </tr>
            </thead>

            <tbody>
              {filteredHistory.map((h) => (
                <tr key={h.id} className="border-t border-slate-800">
                  <td className="p-2">
                    {new Date(h.created_at).toLocaleString("en-GB")}
                  </td>
                  <td className="p-2">{h.shipment_ref || "-"}</td>
                  <td className="p-2">{h.accessory_name || "-"}</td>
                  <td className="p-2 text-right">{h.qty}</td>
                  <td className="p-2">{h.actor || "-"}</td>
                  <td className="p-2">{h.comment || h.note || "-"}</td>
                </tr>
              ))}

              {filteredHistory.length === 0 && (
                <tr>
                  <td colSpan={6} className="p-4 text-center text-slate-500">
                    No history yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
