import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // ponytail: serialize broker fixtures on small runners; shard files when capacity allows.
    fileParallelism: false,
    reporters: ["default", "json"],
    outputFile: { json: "target/quality/vitest-results.json" },
    testTimeout: 120_000,
    hookTimeout: 120_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/contracts/generated/**"],
    },
  },
});
