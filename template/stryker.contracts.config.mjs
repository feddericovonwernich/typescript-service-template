// Mutation testing of the fakes' contracts (test/contracts/, ADR-011): each value there is changed in
// turn, and a container test must fail. A surviving mutant is an assumption of the fakes that no test
// checks against the real PostgreSQL or RabbitMQ. Of the test files, only the container tests directly in
// test/ that import a contract stay in Stryker's sandbox: the fast tests import the contracts too and
// would otherwise kill mutants without touching a real service. Helpers stay.
//
// `node stryker.contracts.config.mjs --check` then reads the report and fails unless every mutant was
// killed: Stryker's own score also counts a timed-out mutant as detected and leaves errors out.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const report = "reports/mutation/contracts.json";
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;
const CONTAINER = /^test\/[^/]+\.(test|spec)\.[cm]?[jt]sx?$/;

function contractTests() {
  const candidates = readdirSync(resolve(root, "test"))
    .map((name) => `test/${name}`)
    .filter((path) => CONTAINER.test(path));
  // The guard's TypeScript import reader (fake-contracts-verified), so both agree on what an import is.
  const facts = JSON.parse(
    execFileSync(
      process.execPath,
      [
        resolve(root, "guards/rules/js_facts.mjs"),
        root,
        ...candidates.map((path) => resolve(root, path)),
      ],
      {
        encoding: "utf8",
      },
    ),
  );
  const contracts = resolve(root, "test/contracts");
  return new Set(
    candidates.filter((path) =>
      facts[resolve(root, path)].imports.some(({ spec }) =>
        resolve(root, dirname(path), spec).startsWith(`${contracts}/`),
      ),
    ),
  );
}

function check() {
  const files = JSON.parse(readFileSync(resolve(root, report), "utf8")).files;
  const mutants = Object.entries(files).flatMap(([file, { mutants }]) =>
    mutants.map((mutant) => ({ file, ...mutant })),
  );
  const missed = mutants.filter((mutant) => mutant.status !== "Killed");
  for (const mutant of missed)
    console.error(
      `${mutant.file}:${mutant.location.start.line}: ${mutant.status} ${mutant.mutatorName} (${mutant.replacement})`,
    );
  if (mutants.length === 0) console.error("no contract mutants");
  if (mutants.length === 0 || missed.length > 0) process.exit(1);
  console.log(`all ${mutants.length} contract mutants killed`);
}

let config;
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--check") check();
} else {
  rmSync(resolve(root, report), { force: true });
  const selected = contractTests();
  const walk = (directory) =>
    readdirSync(resolve(root, directory), { withFileTypes: true }).flatMap(
      (entry) =>
        entry.isDirectory()
          ? walk(`${directory}/${entry.name}`)
          : [`${directory}/${entry.name}`],
    );
  config = {
    testRunner: "vitest",
    plugins: ["@stryker-mutator/vitest-runner"],
    coverageAnalysis: "perTest",
    mutate: ["test/contracts/**/*.mjs", "test/contracts/**/*.ts"],
    ignorePatterns: [
      ".claude",
      ".agent",
      ...walk("test").filter((path) => TEST.test(path) && !selected.has(path)),
    ],
    // Container starts vary on CI runners; a timed-out mutant fails the --check anyway.
    timeoutMS: 60_000,
    reporters: ["clear-text", "progress", "json"],
    jsonReporter: { fileName: report },
    thresholds: { high: 100, low: 100, break: 100 },
  };
}
export default config;
