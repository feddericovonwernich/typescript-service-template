export default {
  testRunner: "vitest",
  // pnpm keeps the runner out of Stryker's own folder, so its default
  // "@stryker-mutator/*" plugin search finds nothing; name the plugin. This list
  // replaces that search, so any other Stryker plugin (a checker, say) goes here too.
  plugins: ["@stryker-mutator/vitest-runner"],
  coverageAnalysis: "perTest",
  mutate: ["src/**/*.ts", "!src/contracts/generated/**"],
  // Agent skill folders are not test inputs, and .claude/skills is a link to a
  // directory, which Stryker's sandbox copy cannot handle (EISDIR).
  ignorePatterns: [".claude", ".agent"],
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  thresholds: { high: 80, low: 80, break: 80 },
};
