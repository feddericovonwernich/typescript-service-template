// Mutation testing of the fakes' contracts (test/contracts/, ADR-011): each value there is changed in
// turn, and a container test must fail. A surviving mutant is an assumption of the fakes that no test
// checks against the real PostgreSQL or RabbitMQ. Of the test files, only the container tests directly in
// test/ that import a contract stay in Stryker's sandbox: the fast tests import the contracts too and
// would otherwise kill mutants without touching a real service. Helpers stay.
//
// `node stryker.contracts.config.mjs --check` then reads the report and fails unless every mutant was
// killed: Stryker's own score also counts a timed-out mutant as detected and leaves errors out.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const report = "reports/mutation/contracts.json";
const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/;
const CONTAINER = /^test\/[^/]+\.(test|spec)\.[cm]?[jt]sx?$/;

const inside = (directory, path) => {
  const rest = relative(directory, path);
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
};

// An import as Vite resolves it: the exact file, .js written for .ts and the like, an added extension or
// an index file. null when nothing exists.
const SUFFIXES = [".mjs", ".js", ".ts", ".mts", ".cjs", ".cts", ".jsx", ".tsx"];
function existing(path) {
  const stem = path.replace(/\.[cm]?[jt]sx?$/, "");
  const candidates = [
    path,
    ...SUFFIXES.map((suffix) => stem + suffix),
    ...SUFFIXES.map((suffix) => resolve(path, `index${suffix}`)),
  ];
  return (
    candidates.find(
      (candidate) =>
        existsSync(candidate) && !statSync(candidate).isDirectory(),
    ) ?? null
  );
}

// The guard's TypeScript import reader (fake-contracts-verified), so both agree on what an import is:
// each file's runtime imports, resolved to files under test/.
function imports(files) {
  const facts = JSON.parse(
    execFileSync(
      process.execPath,
      [resolve(root, "guards/rules/js_facts.mjs"), root, ...files],
      { encoding: "utf8" },
    ),
  );
  return new Map(
    files.map((file) => [
      file,
      facts[file].imports
        .filter(({ spec }) => spec.startsWith("."))
        .map(({ spec }) => resolve(dirname(file), spec)),
    ]),
  );
}

// The container tests directly in test/ that import a contract. A helper they import must not import a
// contract itself: it would be a fake that could kill a mutant without a real service.
function contractTests() {
  const contracts = resolve(root, "test/contracts");
  const candidates = readdirSync(resolve(root, "test"))
    .filter((name) => CONTAINER.test(`test/${name}`))
    .map((name) => resolve(root, "test", name));
  const direct = imports(candidates);
  const selected = candidates.filter((file) =>
    direct.get(file).some((target) => inside(contracts, target)),
  );
  const seen = new Set(selected);
  let helpers = selected
    .flatMap((file) => direct.get(file))
    .filter((target) => !inside(contracts, target));
  while (helpers.length) {
    const fresh = [];
    for (const target of new Set(helpers)) {
      if (!inside(resolve(root, "test"), target)) continue;
      const file = existing(target);
      if (file === null)
        throw new Error(
          `cannot resolve ${relative(root, target)}, imported by a contract container test or its helpers`,
        );
      if (!seen.has(file) && !fresh.includes(file)) fresh.push(file);
    }
    fresh.forEach((file) => seen.add(file));
    const found = imports(fresh);
    for (const [file, targets] of found)
      if (targets.some((target) => inside(contracts, target)))
        throw new Error(
          `${relative(root, file)} takes values from test/contracts/ and a contract container test imports it: check the real service there instead`,
        );
    helpers = [...found.values()].flat();
  }
  return new Set(
    selected.map((file) => relative(root, file).split("\\").join("/")),
  );
}

// Stryker reads ignorePatterns as globs; a file name may hold glob characters.
const literal = (path) => path.replace(/[\\*?[\]{}()!+@]/g, "\\$&");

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
if (process.argv.includes("--check")) {
  check();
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
      "test/unit",
      ...walk("test")
        .filter(
          (path) =>
            !path.startsWith("test/unit/") &&
            TEST.test(path) &&
            !selected.has(path),
        )
        .map(literal),
    ],
    // Added to Stryker's own allowance (from the initial run); container starts vary on CI runners, and a
    // timed-out mutant fails --check anyway.
    timeoutMS: 60_000,
    reporters: ["clear-text", "progress", "json"],
    jsonReporter: { fileName: report },
    thresholds: { high: 100, low: 100, break: 100 },
  };
}
export default config;
