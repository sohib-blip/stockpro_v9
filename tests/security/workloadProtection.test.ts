import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");
const migrationPath = join(
  root,
  "supabase/migrations/20260723190000_enforce_workload_budgets.sql"
);
const migration = existsSync(migrationPath)
  ? readFileSync(migrationPath, "utf8").toLowerCase()
  : "";

describe("workload protection boundaries", () => {
  it("uses private atomic shared budget state with expiring leases", () => {
    expect(migration).toContain("create table public.workload_budget_buckets");
    expect(migration).toContain("create table public.workload_leases");
    expect(migration).toContain(
      "function public.acquire_workload_lease("
    );
    expect(migration).toContain(
      "function public.release_workload_lease("
    );
    expect(migration).toContain("pg_advisory_xact_lock");
    expect(migration).toContain("from public, anon, authenticated");
    expect(migration).toContain("to service_role");
  });

  it.each([
    ["app/api/auth/login/route.ts", "supabase.auth.signInWithPassword"],
    ["app/api/dashboard/export/route.ts", 'from("stock_export_view")'],
    [
      "app/api/dashboard/export-count-sheet/route.ts",
      'from("stock_export_view")',
    ],
    ["app/api/outbound/eod-preview/route.ts", "await extractWorkbookValues(req)"],
    [
      "app/api/dispatch-planning/preview/route.ts",
      "inspectXlsxZipEnvelope(buffer",
    ],
    [
      "app/api/dispatch-planning/vehicle-labels/route.ts",
      "const docx = await createDispatchVehicleLabelsDocx",
    ],
    ["app/api/returns/history/route.ts", ".rpc("],
    ["app/api/dashboard/imei-search/route.ts", '.from("items")'],
    ["app/api/dashboard/box-search/route.ts", '.from("boxes")'],
    ["app/api/transfer/preview/route.ts", ".rpc("],
  ])(
    "admits %s before its expensive transition",
    (routePath, expensiveTransition) => {
      const source = read(routePath);
      // Sign-in counts attempts per email + address itself (lease in the handler).
      if (source.includes("apiRoute(") && !source.includes("await acquireWorkloadLease")) {
        // The envelope takes the lease before it runs the handler and always
        // releases it (tests/unit/apiRoute.test.ts); the route only names it.
        expect(source).toMatch(/workload: "\w+"/);
        expect(source.indexOf("workload:")).toBeLessThan(source.indexOf(expensiveTransition));
        return;
      }
      const admission = source.indexOf(
        "const admission = await acquireWorkloadLease"
      );
      const expensive = source.indexOf(expensiveTransition);

      expect(admission).toBeGreaterThanOrEqual(0);
      expect(expensive).toBeGreaterThan(admission);
      expect(source).toContain("releaseWorkloadLease");
    }
  );

  it("bounds outbound parsing, semantic IMEIs and exports", () => {
    const outbound = read("app/api/outbound/eod-preview/route.ts");
    const stockExport = read("app/api/dashboard/export/route.ts");
    const countSheet = read(
      "app/api/dashboard/export-count-sheet/route.ts"
    );
    const dispatchPlanning = read(
      "app/api/dispatch-planning/preview/route.ts"
    );

    expect(outbound).toContain("inspectXlsxZipEnvelope");
    expect(outbound).toContain("measureWorkbookShape");
    expect(outbound).toContain("MAX_PREVIEW_IMEIS");
    expect(outbound).toContain('"get_outbound_box_stock_counts"');
    expect(outbound).not.toMatch(
      /for \(const row of Object\.values\(summaryMap\)[\s\S]*?\.from\("stock_export_view"\)/
    );

    expect(stockExport).toContain("MAX_EXPORT_ROWS");
    expect(stockExport).toContain("MAX_EXPORT_ROWS + 1");
    expect(countSheet).toContain("MAX_COUNT_SHEET_ROWS");
    expect(countSheet).toContain("MAX_FORMULA_CELLS");
    expect(dispatchPlanning).toContain("MAX_FILE_BYTES");
    expect(dispatchPlanning).toContain("MAX_ORDERS");
    expect(dispatchPlanning).toContain("MAX_LINES");
    expect(dispatchPlanning).toContain("inspectXlsxZipEnvelope");
    expect(dispatchPlanning).toContain("measureWorkbookShape");

    const imeiSearch = read("app/api/dashboard/imei-search/route.ts");
    expect(imeiSearch).toContain("MAX_SEARCH_IMEIS");
    expect(imeiSearch).toContain("maxBytes: MAX_SEARCH_BYTES");
    expect(imeiSearch).toContain('.in("imei", imeis)');
    expect(imeiSearch).not.toContain(".ilike(");

    const boxSearch = read("app/api/dashboard/box-search/route.ts");
    expect(boxSearch).toContain("MAX_SEARCH_BOXES");
    expect(boxSearch).toContain("maxBytes: MAX_SEARCH_BYTES");
    expect(boxSearch).toContain('.in("box_code", lookupCodes)');
    expect(boxSearch).not.toContain(".ilike(");
  });

  it("moves grouped returns and transfer counts into bounded database queries", () => {
    const history = read("app/api/returns/history/route.ts");
    const transfer = read("app/api/transfer/preview/route.ts");

    expect(migration).toContain("create table public.return_history_entries");
    expect(migration).toContain(
      "function public.get_return_history_page("
    );
    expect(migration).toContain(
      "function public.preview_box_transfer("
    );
    expect(history).toContain('"get_return_operation_history_page"');
    expect(history).not.toContain("while (true)");
    expect(history).not.toContain('.from("movements")');
    expect(transfer).toContain('"preview_box_transfer"');
    expect(transfer).not.toContain('.from("items")');
  });

  it("moves retention out of each login event and into scheduled maintenance", () => {
    const recorder = read("lib/security/connection-events.ts");
    const cron = read("app/api/cron/low-stock/route.ts");

    expect(recorder).not.toContain('.from("connection_events")\n    .delete()');
    expect(migration).toContain(
      "function public.run_workload_maintenance("
    );
    expect(cron).toContain('"run_workload_maintenance"');
  });
});
