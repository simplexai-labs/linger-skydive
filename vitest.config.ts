import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    testTimeout: 10_000,
    include: ["packages/*/src/**/*.test.ts", "tests/**/*.test.ts"],
  },
});
