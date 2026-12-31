import { defineConfig } from "vitest/config";

const include = ["packages/*/src/**/*.test.ts", "tests/**/*.test.ts"];
const latencyTests = [
  "packages/core/src/live/perception-model.test.ts",
  "packages/core/src/live/track7-perception-memory.test.ts",
  "tests/arena-live-eval.test.ts",
  "packages/core/src/live/host-executor.test.ts",
];
const macCI =
  process.platform === "darwin" && process.env.GITHUB_ACTIONS === "true";

export default defineConfig({
  test: {
    testTimeout: 10_000,
    // Keep wall-clock assertions out of contention with other Vitest workers
    // on the shared Mac. Run the rest of the suite in parallel as usual.
    ...(macCI
      ? {
          projects: [
            ...latencyTests.map((file, index) => ({
              extends: true as const,
              test: {
                name: file.split("/").pop(),
                include: [file],
                sequence: { groupOrder: index },
              },
            })),
            {
              extends: true,
              test: {
                name: "remaining",
                include,
                exclude: latencyTests,
                sequence: { groupOrder: latencyTests.length },
              },
            },
          ],
        }
      : { include }),
  },
});
