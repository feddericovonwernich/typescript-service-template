import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const template = fileURLToPath(new URL('./template/', import.meta.url));
const [name, owner, destination, ...extra] = process.argv.slice(2);
// Local build and tool output in the template root, never part of a generated service.
// Installed dependencies and Python caches, wherever they are.
const ANY_DEPTH = new Set(['node_modules', '__pycache__']);
const LOCAL_OUTPUT = new Set(['node_modules', 'dist', 'coverage', 'target', 'reports', 'src/contracts/generated']);

async function main() {
  if (extra.length || !name || !owner || !destination) {
    throw new Error('Usage: node generate.mjs <service-name> <github-owner> <destination>');
  }
  if (name.length > 214 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error('Service name must be 1-214 lowercase letters or digits separated by single hyphens');
  }
  if (owner.length > 39 || !/^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/.test(owner)) {
    throw new Error('GitHub owner must be 1-39 letters or digits separated by single hyphens');
  }
  const target = resolve(destination);
  const parent = await realpath(dirname(target));
  const actualTarget = join(parent, basename(target));
  const fromTemplate = relative(await realpath(template), actualTarget);
  if (!fromTemplate || (!fromTemplate.startsWith(`..${sep}`) && fromTemplate !== '..')) {
    throw new Error('Destination must be outside the template');
  }
  await mkdir(actualTarget);
  try {
    await cp(template, actualTarget, {
      recursive: true,
      verbatimSymlinks: true, // keep relative links (skills) relative in the generated service
      filter: (source) => {
        const path = relative(template, source).split(sep).join('/');
        return !LOCAL_OUTPUT.has(path) && !ANY_DEPTH.has(basename(source));
      },
    });
    const path = join(actualTarget, 'package.json');
    const data = JSON.parse(await readFile(path, 'utf8'));
    data.name = name;
    data.author = owner;
    await writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
    console.log(`Generated ${name} in ${actualTarget}`);
  } catch (error) {
    await rm(actualTarget, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Generation failed');
  process.exitCode = 1;
});
