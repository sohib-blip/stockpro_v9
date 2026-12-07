import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { brusselsMonth, nrdMonthRange } from "../../lib/nrd-time";

// True when a task started at this instant is counted in the month's NRD
// stats, history and exports (they filter started_at >= start and < end).
function inMonth(startedAt: string, periodMonth: string) {
  const range = nrdMonthRange(periodMonth);
  return startedAt >= range.start && startedAt < range.end;
}

describe("NRD reporting months in Belgian time", () => {
  it("counts a task started at 00:30 on the 1st in the new month (winter time)", () => {
    // 1 December 2026, 00:30 in Brussels = 30 November, 23:30 UTC.
    const startedAt = "2026-11-30T23:30:00.000Z";
    expect(brusselsMonth(new Date(startedAt))).toBe("2026-12");
    expect(inMonth(startedAt, "2026-12")).toBe(true);
    expect(inMonth(startedAt, "2026-11")).toBe(false);
  });

  it("counts a task started at 00:30 on the 1st in the new month (summer time)", () => {
    // 1 July 2026, 00:30 in Brussels = 30 June, 22:30 UTC.
    const startedAt = "2026-06-30T22:30:00.000Z";
    expect(inMonth(startedAt, "2026-07")).toBe(true);
    expect(inMonth(startedAt, "2026-06")).toBe(false);
  });

  it("keeps a task started at 23:30 on the last day in its month", () => {
    // 30 November 2026, 23:30 in Brussels = 22:30 UTC.
    expect(inMonth("2026-11-30T22:30:00.000Z", "2026-11")).toBe(true);
    expect(inMonth("2026-11-30T22:30:00.000Z", "2026-12")).toBe(false);
    // 31 July 2026, 23:30 in Brussels = 21:30 UTC.
    expect(inMonth("2026-07-31T21:30:00.000Z", "2026-07")).toBe(true);
  });

  it("cuts winter and summer months at midnight in Brussels", () => {
    expect(nrdMonthRange("2026-12")).toEqual({
      period_month: "2026-12",
      start: "2026-11-30T23:00:00.000Z",
      end: "2026-12-31T23:00:00.000Z",
    });
    expect(nrdMonthRange("2026-07")).toEqual({
      period_month: "2026-07",
      start: "2026-06-30T22:00:00.000Z",
      end: "2026-07-31T22:00:00.000Z",
    });
  });

  it("follows the March and October clock changes", () => {
    // March starts in winter time (+1) and ends in summer time (+2).
    expect(nrdMonthRange("2026-03")).toMatchObject({
      start: "2026-02-28T23:00:00.000Z",
      end: "2026-03-31T22:00:00.000Z",
    });
    // October starts in summer time (+2) and ends in winter time (+1).
    expect(nrdMonthRange("2026-10")).toMatchObject({
      start: "2026-09-30T22:00:00.000Z",
      end: "2026-10-31T23:00:00.000Z",
    });
    // Months touch: no task is lost or counted twice around a change.
    expect(nrdMonthRange("2026-02").end).toBe(nrdMonthRange("2026-03").start);
    expect(nrdMonthRange("2026-03").end).toBe(nrdMonthRange("2026-04").start);
    expect(nrdMonthRange("2026-10").end).toBe(nrdMonthRange("2026-11").start);
    // A task on the clock-change night stays in its own month.
    expect(inMonth("2026-03-29T00:30:00.000Z", "2026-03")).toBe(true);
    expect(inMonth("2026-10-25T00:30:00.000Z", "2026-10")).toBe(true);
  });

  it("rolls December over into January", () => {
    expect(nrdMonthRange("2026-12").end).toBe(nrdMonthRange("2027-01").start);
    expect(inMonth("2026-12-31T23:30:00.000Z", "2027-01")).toBe(true);
  });

  it("defaults to the current Belgian month, also just after midnight on the 1st", () => {
    expect(nrdMonthRange(null, new Date("2026-11-30T23:30:00.000Z")).period_month).toBe("2026-12");
    expect(nrdMonthRange(undefined, new Date("2026-06-30T22:30:00.000Z")).period_month).toBe("2026-07");
    expect(nrdMonthRange("", new Date("2026-11-30T22:30:00.000Z")).period_month).toBe("2026-11");
  });

  it("ignores an invalid month", () => {
    const now = new Date("2026-12-07T12:00:00.000Z");
    expect(nrdMonthRange("2026-13", now).period_month).toBe("2026-12");
    expect(nrdMonthRange("2026-00", now).period_month).toBe("2026-12");
    expect(nrdMonthRange("december", now).period_month).toBe("2026-12");
  });

  it("is the only month range used by the NRD routes and screen", () => {
    for (const route of ["stats", "history", "export", "export-global"]) {
      const source = readFileSync(join(process.cwd(), "app/api/nrd", route, "route.ts"), "utf8");
      expect(source, route).toContain("nrdMonthRange(periodMonth)");
      expect(source, route).not.toContain("getMonthRange");
      expect(source, route).not.toContain("Date.UTC");
    }
    const screen = readFileSync(join(process.cwd(), "app/(app)/nrd/page.tsx"), "utf8");
    expect(screen).toContain("brusselsMonth(new Date())");
    expect(screen).not.toContain("now.getMonth()");
  });

  it("labels new tasks with their Belgian month", () => {
    const start = readFileSync(join(process.cwd(), "app/api/nrd/start/route.ts"), "utf8");
    const sync = readFileSync(join(process.cwd(), "lib/nrd-sync.ts"), "utf8");
    expect(start).toContain("period_month: brusselsMonth(startedAt)");
    expect(sync).toContain("period_month: brusselsMonth(start)");
    for (const source of [start, sync]) expect(source).not.toContain("getMonth()");
  });
});
