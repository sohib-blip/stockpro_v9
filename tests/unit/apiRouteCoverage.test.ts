import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { permissionsForApi } from "../../lib/access-control";
import type { ApiRoute } from "../../lib/api/route";

vi.mock("@/lib/auth", () => ({ supabaseService: vi.fn() }));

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
  it("puts every API route through apiRoute (lib/api/route.ts)", () => {
    expect(files.length).toBeGreaterThan(90);
    expect(files.filter((file) => !migrated.includes(file)).map(routeName)).toEqual([]);
  });

  it.each(migrated.map((file) => [routeName(file), file]))(
    "%s declares the same permissions as the proxy policy",
    async (name, file) => {
      const routeModule = (await import(file)) as Partial<Record<string, ApiRoute>>;
      const handlers = METHODS.filter((method) => routeModule[method]);
      expect(handlers.length).toBeGreaterThan(0);
      for (const method of handlers) {
        const access = routeModule[method]?.access;
        const policy = permissionsForApi(`/api/${name}`, method);
        // Only the routes the proxy lets through on purpose (no policy) may be
        // "public" (own credential check) or "cron" (CRON_SECRET).
        if (access === "public" || access === "cron") {
          expect(policy, `${method} /api/${name}`).toBeNull();
          expect(name.startsWith(access === "cron" ? "cron/" : "auth/"), name).toBe(true);
        } else {
          expect(access, `${method} /api/${name}`).toEqual(policy);
        }
      }
    }
  );
});
