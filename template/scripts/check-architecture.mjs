import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const executable = join(root, "node_modules", ".bin", "depcruise");
const config = join(root, ".dependency-cruiser.cjs");

function check(cwd) {
  const result = spawnSync(
    executable,
    ["--config", config, "--output-type", "json", "src"],
    { cwd, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  let summary;
  try {
    summary = JSON.parse(result.stdout).summary;
  } catch {
    throw new Error(
      `Architecture analyzer returned invalid output: ${result.stderr}`,
    );
  }
  if (
    result.status !== 0 ||
    typeof summary?.error !== "number" ||
    !Array.isArray(summary.violations)
  ) {
    throw new Error(`Architecture analyzer failed: ${result.stderr}`);
  }
  return summary;
}

const project = check(root);
if (project.error !== 0) {
  console.error(JSON.stringify(project.violations, null, 2));
  process.exit(1);
}

const fixture = check(join(root, "test", "fixtures", "architecture-invalid"));
if (
  fixture.error < 1 ||
  !fixture.violations.some(
    (violation) => violation.rule?.name === "domain-independent",
  )
) {
  throw new Error(
    "Architecture analyzer failed to reject a forbidden domain dependency",
  );
}
console.log("Architecture boundaries and negative fixture passed");
