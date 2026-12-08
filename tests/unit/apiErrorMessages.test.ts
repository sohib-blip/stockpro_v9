import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hiddenErrorMessage } from "../../lib/api-error";

const root = join(__dirname, "../..");

function apiFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return apiFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

// Messages read from a thrown value on purpose: each one is checked to be a
// business error (file too large, invalid workbook, refreshed preview) or is
// only parsed, never returned. Routes on apiRoute declare such errors with
// `inputErrors` instead (lib/api/route.ts answers their message).
const ALLOWED_MESSAGE_READS: Record<string, number> = {
  "app/api/dispatch-planning/confirm/route.ts": 1,
  "app/api/dispatch-planning/preview/route.ts": 1,
  "app/api/dispatch-planning/vehicle-labels/route.ts": 1,
  "app/api/inbound/confirm/route.ts": 1,
};

describe("hiddenErrorMessage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs the raw error and returns only the fallback", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = {
      message: 'column items.secret_column does not exist',
      code: "42703",
    };

    expect(hiddenErrorMessage("API /api/test failed:", raw, "Export failed")).toBe(
      "Export failed"
    );
    expect(log).toHaveBeenCalledWith("API /api/test failed:", raw);
  });

  it("hides Error instances too", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      hiddenErrorMessage("ctx", new Error("relation \"bins\" does not exist"), "Load failed")
    ).toBe("Load failed");
  });
});

describe("API routes", () => {
  it("never send a raw database message to the browser", () => {
    const leaks: string[] = [];
    for (const file of apiFiles(join(root, "app/api"))) {
      const path = relative(root, file).split("\\").join("/");
      const source = readFileSync(file, "utf8");
      if (/\berrorMessage\(/.test(source)) {
        leaks.push(`${path}: errorMessage() returns the raw message, use hiddenErrorMessage()`);
      }
      const reads = source.match(/\b\w*[eE]rror\??\.message\b/g)?.length ?? 0;
      if (reads !== (ALLOWED_MESSAGE_READS[path] ?? 0)) {
        leaks.push(`${path}: ${reads} read(s) of an error message`);
      }
    }
    expect(leaks).toEqual([]);
  });
});
