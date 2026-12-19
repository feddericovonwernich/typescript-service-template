// Mutation testing of the fakes' contracts (test/contracts/, ADR-011): each value there is changed in
// turn, and a container test must fail. A surviving mutant is an assumption of the fakes that no test
// checks against the real PostgreSQL or RabbitMQ. Only the container tests that import a contract
// stay in Stryker's sandbox: the fast tests import the contracts too and would otherwise kill mutants
// without touching a real service.
import { readdirSync, readFileSync } from "node:fs";

const others = readdirSync("test", { recursive: true })
  .map((name) => `test/${name}`.replaceAll("\\", "/"))
  .filter(
    (path) =>
      !path.startsWith("test/contracts") &&
      !(
        /^test\/[^/]+\.test\.[cm]?[jt]s$/.test(path) &&
        /["']\.\/contracts\//.test(readFileSync(path, "utf8"))
      ),
  );

export default {
  testRunner: "vitest",
  plugins: ["@stryker-mutator/vitest-runner"],
  coverageAnalysis: "perTest",
  mutate: ["test/contracts/**/*.mjs", "test/contracts/**/*.ts"],
  ignorePatterns: [".claude", ".agent", ...others],
  reporters: ["clear-text", "progress", "json"],
  jsonReporter: { fileName: "reports/mutation/contracts.json" },
  thresholds: { high: 100, low: 100, break: 100 },
};
