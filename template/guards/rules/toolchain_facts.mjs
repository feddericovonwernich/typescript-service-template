// What the lint and compiler configuration of one tree resolves to, as JSON on stdout, for the
// toolchain-config-not-loosened rule. Usage:
//   node toolchain_facts.mjs <root> <config dir> < file list (one path per line, relative to root)
// ESLint resolves <config dir>/eslint.config.mjs with <root> as its base path, so the base's
// configuration can be read from a copy elsewhere and still match the same files. TypeScript
// resolves each tsconfig in <config dir> (extends included) without needing any input files.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [root, configDir] = process.argv.slice(2);
const require = createRequire(path.join(root, "package.json"));
const files = readFileSync(0, "utf8").split("\n").filter(Boolean);
const out = { eslint: null, tsconfig: {} };

const eslintConfig = path.join(configDir, "eslint.config.mjs");
if (existsSync(eslintConfig)) {
  const { ESLint } = await import(pathToFileURL(require.resolve("eslint")).href);
  const eslint = new ESLint({ cwd: root, overrideConfigFile: eslintConfig });
  out.eslint = {};
  for (const rel of files) {
    const full = path.join(root, rel);
    if (await eslint.isPathIgnored(full)) {
      out.eslint[rel] = { ignored: true };
      continue;
    }
    const config = await eslint.calculateConfigForFile(full);
    if (!config) {
      out.eslint[rel] = { ignored: true };
      continue;
    }
    out.eslint[rel] = {
      ignored: false,
      rules: config.rules ?? {},
      linterOptions: config.linterOptions ?? {},
    };
  }
}

const ts = require("typescript");
for (const name of ["tsconfig.json", "tsconfig.test.json"]) {
  const file = path.join(configDir, name);
  if (!existsSync(file)) continue;
  const read = ts.readConfigFile(file, ts.sys.readFile);
  if (read.error) throw new Error(`${name}: ${ts.flattenDiagnosticMessageText(read.error.messageText, " ")}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, configDir, undefined, file);
  const fatal = parsed.errors.filter((error) => error.code !== 18003); // no inputs: fine for a copy
  if (fatal.length) throw new Error(`${name}: ${fatal.map((e) => ts.flattenDiagnosticMessageText(e.messageText, " ")).join("; ")}`);
  const spec = parsed.raw ?? {};
  out.tsconfig[name] = {
    options: parsed.options,
    include: spec.include ?? null,
    exclude: spec.exclude ?? null,
    files: spec.files ?? null,
  };
}
process.stdout.write(JSON.stringify(out));
