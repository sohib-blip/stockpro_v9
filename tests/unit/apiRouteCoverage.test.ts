import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { permissionsForApi } from "../../lib/access-control";
import type { ApiRoute } from "../../lib/api/route";

vi.mock("@/lib/auth", () => ({ supabaseService: vi.fn() }));

// Routes that do not go through apiRoute yet (lib/api/route.ts). Each
// migration PR removes its routes from this list; it may only shrink.
const NOT_YET_MIGRATED = [
  "accessories/export",
  "accessories/list",
  "accessories/outbound/excel",
  "accessories/outbound/history",
  "accessories/outbound/manual",
  "accessory-bins/create",
  "accessory-bins/export",
  "accessory-bins/update",
  "admin/connections",
  "admin/security-updates",
  "admin/users",
  "auth/connection-event",
  "auth/login",
  "auth/session",
  "bins/create",
  "bins/delete",
  "bins/dispatch-details",
  "bins/inbound-accessories",
  "bins/templates/delete",
  "bins/templates/list",
  "bins/templates/save",
  "bins/update-min-stock",
  "cron/low-stock",
  "cron/nrd",
  "dashboard/accessories",
  "dashboard/activity",
  "dashboard/bins",
  "dashboard/box-search",
  "dashboard/device-flow",
  "dashboard/drilldown",
  "dashboard/export-count-sheet",
  "dashboard/export",
  "dashboard/floors",
  "dashboard/imei-search",
  "dashboard/sales",
  "dashboard/summary",
  "dispatch-planning/confirm",
  "dispatch-planning/export",
  "dispatch-planning/history",
  "dispatch-planning/items",
  "dispatch-planning/manual",
  "dispatch-planning/plan/assign",
  "dispatch-planning/plan/labels",
  "dispatch-planning/plan/lock",
  "dispatch-planning/plan",
  "dispatch-planning/preview",
  "dispatch-planning/undo",
  "dispatch-planning/vehicle-labels",
  "inbound/confirm",
  "inbound/export",
  "inbound/history",
  "inbound/included-accessories",
  "inbound/labels/from-batch",
  "inbound/labels",
  "inbound/manual-confirm",
  "inbound/manual-preview",
  "labels/generate",
  "nrd/current",
  "nrd/export-global",
  "nrd/export",
  "nrd/history",
  "nrd/schedules",
  "nrd/start",
  "nrd/stats",
  "nrd/stop",
  "outbound/eod-confirm",
  "outbound/eod-preview",
  "outbound/export",
  "outbound/history",
  "packaging/adjust",
  "packaging/create",
  "packaging/history",
  "packaging/list",
  "packaging/rules",
  "packaging/toggle-active",
  "packaging/update",
  "returns/confirm",
  "returns/devices",
  "returns/export",
  "returns/history",
  "returns/preview",
  "returns/template-export",
  "returns/template-export/status",
  "supply/create",
  "supply/delete",
  "supply/export",
  "supply/history",
  "supply/list",
  "supply/update",
  "transfer/confirm",
  "transfer/history",
  "transfer/preview",
];

const API_ROOT = join(process.cwd(), "app", "api");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function routeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return routeFiles(path);
    return name === "route.ts" ? [path] : [];
  });
}

function routeName(file: string) {
  return relative(API_ROOT, file).split(sep).slice(0, -1).join("/");
}

const files = routeFiles(API_ROOT);
const migrated = files.filter((file) => readFileSync(file, "utf8").includes("apiRoute("));

describe("API route envelope", () => {
  it("lists exactly the routes that do not use apiRoute yet", () => {
    const pending = files
      .filter((file) => !migrated.includes(file))
      .map(routeName)
      .sort();
    expect(pending).toEqual([...NOT_YET_MIGRATED].sort());
  });

  it.each(migrated.map((file) => [routeName(file), file]))(
    "%s declares the same permissions as the proxy policy",
    async (name, file) => {
      const routeModule = (await import(file)) as Partial<Record<string, ApiRoute>>;
      const handlers = METHODS.filter((method) => routeModule[method]);
      expect(handlers.length).toBeGreaterThan(0);
      for (const method of handlers) {
        expect(routeModule[method]?.access, `${method} /api/${name}`).toEqual(
          permissionsForApi(`/api/${name}`, method)
        );
      }
    }
  );
});
