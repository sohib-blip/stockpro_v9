import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Same "@/..." paths as tsconfig.json, so route modules load in tests.
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  test: {
    exclude: ["tests/e2e/**", "**/node_modules/**", ".next/**"],
  },
});
