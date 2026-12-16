import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["worker/**", "node_modules/**", ".tools/**"],
  },
});
