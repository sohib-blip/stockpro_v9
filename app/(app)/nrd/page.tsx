"use client";

import { useEffect, useMemo, useState } from "react";
import { apiFetch, downloadApiFile } from "@/lib/apiFetch";
import { useAccess } from "@/components/AccessProvider";
import { usePreferences } from "@/components/PreferencesProvider";
import ProcessFeedback from "@/components/ProcessFeedback";
import NrdSchedulesPanel from "@/components/NrdSchedulesPanel";
import { brusselsMonth } from "@/lib/nrd-time";

const NRD_TASKS = [
  "Prepare FMC234",
  "Clean Shelves",
  "Stock Take",
  "Restock Inventory",
  "Receive Incoming Shipments",
  "Returns",
  "Consumables: Stock Count and Orders",
  "Prepare DVRs and Install SIMs",
  "Order Checks",
  "Order Preparation",
  "Mail and Case Handling",
  "Organize the Workspace",

  // New tasks
  "Overtime",
  "Container",
  "Team Meeting",
  "Inventory Review",
  "Training",
  "StockPro Administration",
];

function formatTimer(seconds: number) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;

  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(
    s
  ).padStart(2, "0")}`;
}

function toLocalDateTimeValue(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 23);
}

function formatTime(date: string) {
  return new Date(date).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDate(date: string) {
  return new Date(date).toLocaleDateString("en-GB");
}

function formatHours(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;

  return `${h}h ${String(m).padStart(2, "0")}m`;
}

// Months follow Belgian time, like the NRD routes that cut them.
function getCurrentPeriodMonth() {
  return brusselsMonth(new Date());
}

function getReportingMonths(locale: "en" | "fr" | "nl") {
  const localeName = locale === "fr" ? "fr-BE" : locale === "nl" ? "nl-BE" : "en-GB";
  const formatter = new Intl.DateTimeFormat(localeName, {
    month: "long",
    year: "numeric",
  });
  const [year, month] = getCurrentPeriodMonth().split("-").map(Number);

  return Array.from({ length: 60 }, (_, offset) => {
    const date = new Date(year, month - 1 - offset, 1);
    return {
      value: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`,
      label: formatter.format(date),
    };
  });
}

// An nrd_time_logs row (/api/nrd/history, /api/nrd/start).
type NrdTimeLog = {
  id: string;
  user_id: string | null;
  user_email: string;
  task: string;
  started_at: string;
  ended_at: string | null;
  duration_minutes: number | null;
  period_month: string;
  created_at: string | null;
  schedule_id: string | null;
  schedule_date: string | null;
  auto_stopped: boolean;
};

// The running task; /api/nrd/current adds the end of its scheduled slot.
type ActiveNrdTask = NrdTimeLog & { scheduled_end?: string | null };

// Response of /api/nrd/stats.
type NrdStats = {
  ok: boolean;
  period_month: string;
  total_minutes: number;
  total_hours: number;
  tasks_count: number;
  by_task: Array<{ task: string; minutes: number }>;
};

function notifyNrdChanged(active: unknown) {
  window.dispatchEvent(
    new CustomEvent("stockpro:nrd-changed", { detail: { active } })
  );
}

export default function NRDPage() {
  const { hasPermission, user: accessUser } = useAccess();
  const { locale } = usePreferences();
  const reportingMonths = useMemo(() => getReportingMonths(locale), [locale]);

  const [userEmail, setUserEmail] = useState("");
  const [userId, setUserId] = useState<string | null>(null);

  const [task, setTask] = useState(NRD_TASKS[0]);
  const [active, setActive] = useState<ActiveNrdTask | null>(null);
  const [seconds, setSeconds] = useState(0);
  const [history, setHistory] = useState<NrdTimeLog[]>([]);
  const [stats, setStats] = useState<NrdStats | null>(null);
  const [periodMonth, setPeriodMonth] = useState(getCurrentPeriodMonth());

  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [successMsg, setSuccessMsg] = useState("");
  const [showForgottenModal, setShowForgottenModal] = useState(false);
  const [forgottenModalDismissed, setForgottenModalDismissed] = useState(false);

  const [correctEndTime, setCorrectEndTime] = useState("");
  // Every NRD task stops at this time today (17:00 Belgian time).
  const [dayEnd, setDayEnd] = useState<string | null>(null);
  const afterDayEnd = Boolean(dayEnd && Date.now() >= new Date(dayEnd).getTime());


  // The signed-in user is already loaded by AccessProvider.
  useEffect(() => {
    if (accessUser?.email) setUserEmail(accessUser.email);
    if (accessUser?.id) setUserId(accessUser.id);
  }, [accessUser]);

  async function loadCurrent(email = userEmail) {
  if (!email) return;

  const res = await apiFetch(
    `/api/nrd/current?user_email=${encodeURIComponent(
      email
    )}&t=${Date.now()}`,
    { cache: "no-store" }
  );

  const json = await res.json();

  if (json.ok) {
    setActive(json.active || null);
    setDayEnd(json.day_end || null);

    if (json.active) {
      setForgottenModalDismissed(false);
    }
  }
}
  async function loadHistory(email = userEmail, month = periodMonth) {
  if (!email) return;

  const res = await apiFetch(
    `/api/nrd/history?user_email=${encodeURIComponent(
      email
    )}&period_month=${encodeURIComponent(month)}&t=${Date.now()}`,
    { cache: "no-store" }
  );

  const json = await res.json();

  if (json.ok) {
    setHistory(json.rows || []);
  }
}

  async function loadStats(email = userEmail, month = periodMonth) {
    if (!email) return;

    const res = await apiFetch(
      `/api/nrd/stats?user_email=${encodeURIComponent(
        email
      )}&period_month=${encodeURIComponent(month)}&t=${Date.now()}`,
      { cache: "no-store" }
    );

    const json = await res.json();

    if (json.ok) {
      setStats(json);
    }
  }

  useEffect(() => {
    if (userEmail) {
      loadCurrent(userEmail);
      loadHistory(userEmail);
      loadStats(userEmail, periodMonth);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- reload when the user or the month changes
  }, [userEmail, periodMonth]);

  // Scheduled tasks start and stop by themselves, and every task stops at 17:00.
  useEffect(() => {
    if (!userEmail) return;
    const interval = setInterval(() => {
      void loadCurrent(userEmail);
    }, 30_000);
    return () => clearInterval(interval);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- loadCurrent only uses its email argument and state setters
  }, [userEmail]);

  useEffect(() => {
    if (!active?.started_at) {
      setSeconds(0);
      return;
    }

    const tick = () => {
      const started = new Date(active.started_at).getTime();
      const now = Date.now();
      setSeconds(Math.max(0, Math.floor((now - started) / 1000)));

      if (
  now - started >= 8 * 60 * 60 * 1000 &&
  !showForgottenModal &&
  !forgottenModalDismissed
) {
  setCorrectEndTime(toLocalDateTimeValue(new Date()));

  setShowForgottenModal(true);
}
    };

    tick();

    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [active, showForgottenModal, forgottenModalDismissed]);

  async function startTask() {
    setBusy(true);
    setErrorMsg("");
    setSuccessMsg("");

    const res = await apiFetch("/api/nrd/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_id: userId,
        user_email: userEmail,
        task,
      }),
    });

    const json = await res.json();
    setBusy(false);

    if (!json.ok) {
      setErrorMsg(json.error || "Start failed");
      if (json.active) setActive(json.active);
      return;
    }

    setActive(json.row);
setShowForgottenModal(false);
setForgottenModalDismissed(false);
setCorrectEndTime("");

setSuccessMsg("Task started");
notifyNrdChanged(json.row);
  }

  async function stopTask() {
  setBusy(true);
  setErrorMsg("");
  setSuccessMsg("");

  const res = await apiFetch("/api/nrd/stop", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      user_email: userEmail,
    }),
  });

  const json = await res.json();
  setBusy(false);

  if (!json.ok) {
    setErrorMsg(json.error || "Stop failed");
    return;
  }

  setActive(null);
  setShowForgottenModal(false);
setForgottenModalDismissed(false);
setCorrectEndTime("");
  setSuccessMsg("Task stopped");
  notifyNrdChanged(null);

  await loadHistory(userEmail, periodMonth);
  await loadStats(userEmail, periodMonth);
  await loadCurrent(userEmail);
}

async function stopTaskWithCorrection() {
  if (!correctEndTime) {
    setErrorMsg("Please select the real end time.");
    return;
  }

  setBusy(true);
  setErrorMsg("");
  setSuccessMsg("");

  try {
    const res = await apiFetch("/api/nrd/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        user_email: userEmail,
        ended_at: new Date(correctEndTime).toISOString(),
      }),
    });

    const json = await res.json();

    if (!json.ok) {
      setErrorMsg(json.error || "Corrected stop failed");
      return;
    }

    setShowForgottenModal(false);
    setForgottenModalDismissed(false);
    setCorrectEndTime("");
    setActive(null);
    setSuccessMsg("NRD corrected and stopped");
    notifyNrdChanged(null);

    await loadCurrent(userEmail);
    await loadHistory(userEmail, periodMonth);
    await loadStats(userEmail, periodMonth);
  } catch {
    setErrorMsg("Corrected stop failed");
  } finally {
    setBusy(false);
  }
}

  return (
    <div className="prototype-page prototype-module-page nrd-prototype-page">
      {showForgottenModal && active && (
  <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-4">
    <div className="w-full max-w-lg rounded-2xl border border-amber-500/40 bg-slate-950 shadow-2xl">
      <div className="border-b border-slate-800 p-5">
        <div className="text-xs font-semibold uppercase tracking-wider text-amber-300">
          NRD Review
        </div>

        <h2 className="mt-1 text-xl font-semibold">
           Confirm NRD End Time
        </h2>
      </div>

      <div className="space-y-5 p-5">
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm">
          <div className="font-semibold text-amber-300">
            {`This NRD has been active for ${formatTimer(seconds)}.`}
          </div>

          <div className="mt-2 text-slate-300">
            Confirm that the task ended now, or choose the actual end time below.
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <div className="text-xs text-slate-500">Task</div>
            <div className="mt-1 font-semibold">{active.task}</div>
          </div>

          <div>
            <div className="text-xs text-slate-500">Started</div>
            <div className="mt-1">
              {new Date(active.started_at).toLocaleString("en-GB")}
            </div>
          </div>
        </div>

        <div>
          <label className="text-sm font-semibold text-slate-300">
            Actual End Date and Time
          </label>

          <input
            type="datetime-local"
            step={0.001}
            value={correctEndTime}
            min={toLocalDateTimeValue(new Date(active.started_at))}
            max={toLocalDateTimeValue(new Date())}
            onChange={(e) => setCorrectEndTime(e.target.value)}
            className="mt-2 w-full rounded-xl border border-slate-800 bg-slate-900 px-3 py-2 text-sm outline-none focus:border-amber-500"
          />

          <div className="mt-2 text-xs text-slate-500">
            The NRD duration will be recalculated using this end time.
          </div>
        </div>

        <div className="flex flex-col-reverse gap-3 border-t border-slate-800 pt-4 sm:flex-row sm:justify-end">
          <button
            type="button"
            onClick={() => {
  setShowForgottenModal(false);
  setForgottenModalDismissed(true);
  setCorrectEndTime("");
}}
            disabled={busy}
            className="rounded-xl border border-slate-800 px-4 py-2 text-sm font-semibold hover:bg-slate-900 disabled:opacity-40"
          >
            Keep Running
          </button>

          <button
            type="button"
            onClick={stopTask}
            disabled={busy}
            className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-sm font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-40"
          >
            {busy ? "Stopping…" : "End Now"}
          </button>

          <button
            type="button"
            onClick={stopTaskWithCorrection}
            disabled={busy || !correctEndTime}
            className="rounded-xl bg-amber-600 px-4 py-2 text-sm font-semibold hover:bg-amber-700 disabled:opacity-40"
          >
            {busy ? "Saving…" : "Save Corrected End Time"}
          </button>
        </div>
      </div>
    </div>
  </div>
)}
      <div className="prototype-page-header">
        <div>
        <h1>NRD Tracking</h1>
        <p>
          Track time spent on non-routine duties. One task can run at a time.
        </p>
        </div>
        <div className="prototype-page-actions">
          <button type="button" className="prototype-button secondary" disabled={!userEmail} onClick={() => downloadApiFile(`/api/nrd/export?user_email=${encodeURIComponent(userEmail)}&period_month=${encodeURIComponent(periodMonth)}`, `nrd-${periodMonth}.xlsx`).catch((error) => setErrorMsg(error.message))}>My Excel export</button>
          {hasPermission("can_admin") && <button type="button" className="prototype-button secondary" onClick={() => downloadApiFile(`/api/nrd/export-global?period_month=${encodeURIComponent(periodMonth)}`, `nrd-global-${periodMonth}.xlsx`).catch((error) => setErrorMsg(error.message))}>All users (admin)</button>}
        </div>
      </div>

      {errorMsg && (
        <ProcessFeedback
          kind="error"
          title="NRD action failed"
          message={errorMsg}
          onDismiss={() => setErrorMsg("")}
        />
      )}

      {successMsg && (
        <ProcessFeedback
          kind="success"
          title={successMsg}
          message="The NRD history and monthly summary are up to date."
          onDismiss={() => setSuccessMsg("")}
        />
      )}

      <div className="nrd-overview-grid">
        <section className={`nrd-overview-card active ${active ? "is-running" : ""}`}>
          <div className="prototype-eyebrow">Active task</div>
          <strong>{active?.task || "No active task"}</strong>
          <div className="nrd-timer">{formatTimer(seconds)}</div>
          <p>{active ? `Started ${new Date(active.started_at).toLocaleString("en-GB")}` : "Start a duty from the next card"}</p>
          {active?.scheduled_end ? (
            <p className="nrd-auto-stop-note">{`Scheduled · stops at ${formatTime(active.scheduled_end)}`}</p>
          ) : active ? (
            <p className="nrd-auto-stop-note">Stops automatically at 17:00</p>
          ) : null}
          {active && <div className="prototype-page-actions"><button type="button" className="prototype-button danger" onClick={stopTask} disabled={busy}>Stop now</button><button type="button" className="prototype-button secondary" onClick={() => { setCorrectEndTime(toLocalDateTimeValue(new Date())); setShowForgottenModal(true); }} disabled={busy}>Stop with corrected end time…</button></div>}
        </section>

        <section className="nrd-overview-card start">
          <div className="prototype-eyebrow">Start a task</div>
          <select aria-label="NRD task" value={task} onChange={(e) => setTask(e.target.value)} disabled={!!active}>{NRD_TASKS.map((item) => <option key={item} value={item}>{item}</option>)}</select>
          <p>Stock take · Cleaning shelves · Training · Meetings · Container work · Order checks…</p>
          <button type="button" className="prototype-button primary" onClick={startTask} disabled={busy || !userEmail || !!active || afterDayEnd}>{active ? "Start (stop the active task first)" : afterDayEnd ? "Tasks stop at 17:00" : busy ? "Starting…" : "Start Task"}</button>
          <p className="nrd-auto-stop-note">NRD tasks stop automatically at 17:00 (Belgian time).</p>
        </section>

        <section className="nrd-overview-card summary">
          <div className="nrd-month-row">
            <label htmlFor="nrd-reporting-month">Reporting month</label>
            <select
              id="nrd-reporting-month"
              aria-label="NRD reporting month"
              value={periodMonth}
              onChange={(event) => setPeriodMonth(event.target.value)}
            >
              {reportingMonths.map((month) => (
                <option key={month.value} value={month.value}>
                  {month.label}
                </option>
              ))}
            </select>
            <span>Month summary</span>
          </div>
          <div className="nrd-summary-values"><div><strong>{formatHours(Number(stats?.total_minutes || 0))}</strong><span>total time</span></div><div><strong>{stats?.tasks_count || 0}</strong><span>completed tasks</span></div></div>
          <div className="nrd-mini-breakdown">{stats?.by_task?.slice(0, 3).map((row) => { const width = stats.total_minutes ? Math.round((Number(row.minutes || 0) / Number(stats.total_minutes || 1)) * 100) : 0; return <div key={row.task}><div><span>{row.task}</span><small>{formatHours(Number(row.minutes || 0))}</small></div><i><span style={{ width: `${width}%` }} /></i></div>; })}</div>
        </section>
      </div>

      <NrdSchedulesPanel
        tasks={NRD_TASKS}
        onChanged={() => {
          void loadCurrent(userEmail);
          void loadHistory(userEmail, periodMonth);
        }}
        onError={setErrorMsg}
      />

      <div className="hidden">
        <div className="font-semibold">Current NRD Task</div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <div className="text-xs text-slate-400 mb-2">Task</div>
            <select
              aria-label="Legacy NRD task"
              value={task}
              onChange={(e) => setTask(e.target.value)}
              disabled={!!active}
              className="w-full rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
            >
              {NRD_TASKS.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </div>

          <div>
            <div className="text-xs text-slate-400 mb-2">Timer</div>
            <div className="rounded-xl border border-slate-800 bg-slate-950 px-4 py-3 text-2xl font-semibold tracking-widest">
              {formatTimer(seconds)}
            </div>
          </div>
        </div>

        {active && (
          <div className="rounded-xl border border-slate-800 bg-slate-950 px-4 py-3 text-sm">
            <div className="text-slate-400">Active task</div>
            <div className="font-semibold mt-1">{active.task}</div>
            <div className="text-xs text-slate-500 mt-1">
              {`Started at: ${new Date(active.started_at).toLocaleString("en-GB")}`}
            </div>
          </div>
        )}

        <div className="flex flex-wrap gap-3">
          {!active ? (
            <button
              onClick={startTask}
              disabled={busy || !userEmail}
              className="rounded-xl bg-indigo-600 hover:bg-indigo-700 px-4 py-2 font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {busy ? "Starting…" : "Start Task"}
            </button>
          ) : (
            <button
	  onClick={() => {
	    setCorrectEndTime(toLocalDateTimeValue(new Date()));
	    setShowForgottenModal(true);
	  }}
  disabled={busy}
  className="rounded-xl bg-emerald-600 hover:bg-emerald-700 px-4 py-2 font-semibold disabled:opacity-40 disabled:cursor-not-allowed"
>
  {busy ? "Stopping…" : "Stop Task"}
</button>
          )}

          <button
            onClick={() => {
              loadHistory(userEmail, periodMonth);
              loadStats(userEmail, periodMonth);
            }}
            disabled={busy || !userEmail}
            className="rounded-xl border border-slate-800 bg-slate-950 hover:bg-slate-800 px-4 py-2 font-semibold disabled:opacity-40"
          >
            Refresh
          </button>

<button
  onClick={() =>
    downloadApiFile(
      `/api/nrd/export?user_email=${encodeURIComponent(userEmail)}&period_month=${encodeURIComponent(periodMonth)}`,
      `nrd-${periodMonth}.xlsx`
    ).catch((error) => setErrorMsg(error.message))
  }
  disabled={!userEmail}
  className={`rounded-xl border border-slate-800 bg-slate-950 hover:bg-slate-800 px-4 py-2 font-semibold ${
    !userEmail ? "opacity-40" : ""
  }`}
>
  Export Spreadsheet
</button>

{hasPermission("can_admin") && (
  <button
    onClick={() =>
      downloadApiFile(
        `/api/nrd/export-global?period_month=${encodeURIComponent(periodMonth)}`,
        `nrd-global-${periodMonth}.xlsx`
      ).catch((error) => setErrorMsg(error.message))
    }
    className="rounded-xl border border-indigo-500/50 bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-200 px-4 py-2 font-semibold"
  >
    Export All Users
  </button>
)}

        </div>
      </div>

      <div className="hidden">
        <div className="card-glow p-5 rounded-xl">
          <div className="text-xs text-slate-400 mb-1">Selected month</div>
          <input
            type="month"
            value={periodMonth}
            onChange={(e) => setPeriodMonth(e.target.value)}
            className="w-full rounded-xl border border-slate-800 bg-slate-950 px-3 py-2 text-sm"
          />
        </div>

        <div className="card-glow p-5 rounded-xl">
          <div className="text-xs text-slate-400 mb-1">Total time</div>
          <div className="text-3xl font-bold text-cyan-400">
            {formatHours(Number(stats?.total_minutes || 0))}
          </div>
        </div>

        <div className="card-glow p-5 rounded-xl">
          <div className="text-xs text-slate-400 mb-1">Completed tasks</div>
          <div className="text-3xl font-bold text-indigo-300">
            {stats?.tasks_count || 0}
          </div>
        </div>
      </div>

      <div className="hidden">
        <div className="font-semibold">Task Breakdown</div>

        <div className="space-y-3">
          {stats?.by_task?.length ? (
            stats.by_task.map((row) => (
              <div key={row.task}>
                <div className="flex justify-between text-sm mb-1">
                  <span className="text-cyan-400 font-semibold">
                    {row.task}
                  </span>
                  <span className="text-slate-400">
                    {formatHours(Number(row.minutes || 0))}
                  </span>
                </div>

                <div className="w-full bg-white/10 h-2 rounded">
                  <div
                    className="bg-indigo-500 h-2 rounded"
                    style={{
                      width: `${
                        stats.total_minutes
                          ? Math.round(
                              (Number(row.minutes || 0) /
                                Number(stats.total_minutes || 1)) *
                                100
                            )
                          : 0
                      }%`,
                    }}
                  />
                </div>
              </div>
            ))
          ) : (
            <div className="text-sm text-slate-500">
              No completed NRD tasks for this month.
            </div>
          )}
        </div>
      </div>

      <div className="prototype-card prototype-history-card nrd-history-card space-y-4 relative overflow-hidden">
        <div className="flex justify-between items-center">
          <div className="font-semibold">My NRD History</div>
          <div className="text-xs text-slate-400">
            {`Last ${history.length} activities`}
          </div>
        </div>

        <div
          className="nrd-history-table-scroll border border-slate-800 rounded-xl"
          aria-label="NRD history"
        >
          <table className="w-full text-sm">
            <thead className="bg-slate-950/50">
              <tr>
                <th className="p-2 text-left">Date</th>
                <th className="p-2 text-left">Start</th>
                <th className="p-2 text-left">End</th>
                <th className="p-2 text-left">Task</th>
                <th className="p-2 text-right">Minutes</th>
              </tr>
            </thead>

            <tbody>
              {history.length === 0 && (
                <tr>
                  <td colSpan={5} className="p-4 text-center text-slate-500">
                    No NRD history yet.
                  </td>
                </tr>
              )}

              {history.map((row) => (
                <tr key={row.id} className="border-t border-slate-800">
                  <td className="p-2">{formatDate(row.started_at)}</td>
                  <td className="p-2">{formatTime(row.started_at)}</td>
                  <td className="p-2">
                    {row.ended_at ? formatTime(row.ended_at) : "-"}
                  </td>
                  <td className="p-2">
                    {row.task}
                    {row.schedule_id ? <span className="nrd-history-tag">Scheduled</span> : null}
                    {row.auto_stopped ? <span className="nrd-history-tag is-auto">Auto-stopped 17:00</span> : null}
                  </td>
                  <td className="p-2 text-right font-semibold">
                    {row.duration_minutes ?? "-"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
