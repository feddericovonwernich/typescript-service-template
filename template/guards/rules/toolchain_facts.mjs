// What the lint and compiler configuration of one tree resolves to, as JSON on stdout, for the
// toolchain-config-not-loosened rule. Usage:
//   node toolchain_facts.mjs <tree> < file list (one path per line, relative to the tree)
// ESLint resolves each file as `eslint .` would in <tree>, nested config files included. The
// facts are data: rules, linter options, settings, plugin names, the processor and language
// options, with the tree's own path written as <root> so two trees compare equal. TypeScript
// resolves tsconfig.json and tsconfig.test.json, extends included.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [tree] = process.argv.slice(2);
const require = createRequire(path.join(tree, "package.json"));
const files = readFileSync(0, "utf8").split("\n").filter(Boolean);
const out = { eslint: null, globalIgnores: [], tsconfig: {} };

// Plain data for a config value: named objects (parsers, plugins, processors) by name and version,
// functions by name, the tree's path as <root>.
function data(value, seen = new Set()) {
  if (typeof value === "string") return value.split(tree).join("<root>");
  if (typeof value === "function") return `[function ${value.name}]`;
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (value.meta && typeof value.meta.name === "string")
    return `[${value.meta.name}@${value.meta.version ?? "?"}]`;
  if (Array.isArray(value)) return value.map((item) => data(item, seen));
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, data(value[key], seen)]),
  );
}

const configFile = ["eslint.config.js", "eslint.config.mjs", "eslint.config.cjs", "eslint.config.ts", "eslint.config.mts", "eslint.config.cts"]
  .map((name) => path.join(tree, name)).find((file) => existsSync(file));
if (configFile) {
  const { ESLint } = await import(pathToFileURL(require.resolve("eslint")).href);
  const eslint = new ESLint({ cwd: tree });
  out.eslint = {};
  for (const rel of files) {
    const full = path.join(tree, rel);
    const config = (await eslint.isPathIgnored(full)) ? undefined : await eslint.calculateConfigForFile(full);
    if (!config) {
      out.eslint[rel] = { ignored: true };
      continue;
    }
    out.eslint[rel] = {
      ignored: false,
      rules: config.rules ?? {},
      linterOptions: config.linterOptions ?? {},
      other: data({
        languageOptions: config.languageOptions ?? {},
        settings: config.settings ?? {},
        processor: config.processor ?? null,
        plugins: Object.keys(config.plugins ?? {}).sort(),
      }),
    };
  }
  // Global ignores in the root configuration, as written, so an ignore that matches no file yet
  // still counts. ESLint treats a block as global ignores when it has ignores and nothing but a name
  // or a basePath (what globalIgnores() from eslint/config returns); a basePath prefixes them.
  const loaded = await (await import(pathToFileURL(configFile).href)).default; // may be a promise
  for (const block of [loaded].flat(Infinity)) {
    if (!block || typeof block !== "object" || !Array.isArray(block.ignores)) continue;
    if (!Object.keys(block).every((key) => ["ignores", "name", "basePath"].includes(key))) continue;
    const base = typeof block.basePath === "string" ? block.basePath.replace(/\/+$/, "") + "/" : "";
    // A negated pattern re-includes files, which only widens linting.
    out.globalIgnores.push(...block.ignores.map(String).filter((text) => !text.startsWith("!")).map((text) => base + text));
  }
}

const ts = require("typescript");
for (const name of ["tsconfig.json", "tsconfig.test.json"]) {
  const file = path.join(tree, name);
  if (!existsSync(file)) continue;
  const read = ts.readConfigFile(file, ts.sys.readFile);
  if (read.error) throw new Error(`${name}: ${ts.flattenDiagnosticMessageText(read.error.messageText, " ")}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, tree, undefined, file);
  const fatal = parsed.errors.filter((error) => error.code !== 18003);
  if (fatal.length) throw new Error(`${name}: ${fatal.map((e) => ts.flattenDiagnosticMessageText(e.messageText, " ")).join("; ")}`);
  const specs = parsed.configFileSpecs ?? parsed.raw ?? {};
  const { configFilePath: _path, ...options } = parsed.options;
  let include = specs.validatedIncludeSpecs ?? specs.includeSpecs ?? parsed.raw?.include ?? null;
  const files = specs.validatedFilesSpec ?? specs.filesSpecs ?? parsed.raw?.files ?? null;
  if (include === null && files === null) include = ["**/*"]; // TypeScript's default
  out.tsconfig[name] = {
    options: data(options),
    include,
    exclude: specs.validatedExcludeSpecs ?? specs.excludeSpecs ?? parsed.raw?.exclude ?? null,
    files,
  };
}
process.stdout.write(JSON.stringify(out));
